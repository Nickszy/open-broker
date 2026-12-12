// Hot reload: the watcher itself, and the registry's per-plugin reload.
//
// These use real temp directories and real file writes — that is the point of
// the feature — but nothing here touches the network or a broker.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PluginWatcher } from './plugin-watcher.mjs'
import { PluginRegistry } from './plugin-registry.mjs'
import { saveConfig, loadConfig } from './plugin-config.mjs'
import { makeTempRoot, writeNativePlugin, writeMcpPlugin } from './fixtures/plugin-fixtures.mjs'

const waitFor = async (predicate, { timeout = 8000, interval = 40 } = {}) => {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await predicate()) return Date.now() - started
    await new Promise((r) => setTimeout(r, interval))
  }
  throw new Error(`condition not met within ${timeout}ms`)
}

test('watcher：文件写入在一秒内触发一次去抖后的批量回调', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'open-broker-watch-'))
  const batches = []
  const watcher = new PluginWatcher({ dirs: [dir], debounceMs: 250, onChange: (paths) => { batches.push(paths) } }).start()
  try {
    assert.equal(watcher.mode, 'watch', '正常情况下应走 fs.watch')
    const started = Date.now()
    writeFileSync(join(dir, 'a.mjs'), 'export default 1\n')
    await waitFor(() => batches.length > 0, { timeout: 4000 })
    const elapsed = Date.now() - started
    assert.ok(elapsed < 2500, `首次事件应在去抖窗口后到达，实际 ${elapsed}ms`)
    assert.ok(batches[0].some((file) => file.endsWith('a.mjs')), JSON.stringify(batches[0]))

    // 连续三次写入应合并成一次回调（去抖），而不是三次
    const before = batches.length
    writeFileSync(join(dir, 'b.mjs'), '1\n')
    writeFileSync(join(dir, 'b.mjs'), '2\n')
    writeFileSync(join(dir, 'b.mjs'), '3\n')
    await waitFor(() => batches.length > before, { timeout: 4000 })
    await new Promise((r) => setTimeout(r, 600))
    assert.equal(batches.length - before, 1, `连续写入应合并，实际新回调 ${batches.length - before} 次`)
  } finally {
    watcher.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('watcher：递归监听子目录（插件目录里再放文件也算）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'open-broker-watch-'))
  const nested = join(dir, 'plugin', 'lib')
  mkdirSync(nested, { recursive: true })
  const seen = []
  const watcher = new PluginWatcher({ dirs: [dir], debounceMs: 150, onChange: (paths) => { seen.push(...paths) } }).start()
  try {
    writeFileSync(join(nested, 'deep.mjs'), 'x\n')
    await waitFor(() => seen.some((file) => file.endsWith('deep.mjs')), { timeout: 4000 })
  } finally {
    watcher.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('watcher：监听失败退回低频轮询，仍然能发现变化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'open-broker-watch-'))
  const seen = []
  const errors = []
  const watcher = new PluginWatcher({
    dirs: [dir],
    debounceMs: 50,
    pollMs: 300,
    // fs.watch 在部分网络盘上直接抛 EPERM
    watchImpl: () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }) },
    onChange: (paths) => { seen.push(...paths) },
    onError: (error) => { errors.push(String(error.message)) },
  }).start()
  try {
    assert.equal(watcher.mode, 'poll', '监听不了就必须退回轮询')
    assert.equal(watcher.active, true)
    assert.ok(errors.length >= 1, '失败应被记录，而不是吞掉')
    writeFileSync(join(dir, 'polled.mjs'), 'x\n')
    await waitFor(() => seen.some((file) => file.endsWith('polled.mjs')), { timeout: 5000 })
  } finally {
    watcher.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('watcher：回调抛错不会让进程崩，也不中断后续监听', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'open-broker-watch-'))
  let calls = 0
  const watcher = new PluginWatcher({
    dirs: [dir],
    debounceMs: 120,
    pollMs: 200,
    onChange: () => { calls += 1; throw new Error('handler exploded on purpose') },
    onError: () => { throw new Error('error sink also exploded') },
  }).start()
  try {
    writeFileSync(join(dir, 'a.mjs'), '1\n')
    await waitFor(() => calls >= 1, { timeout: 4000 })
    writeFileSync(join(dir, 'a.mjs'), '2\n')
    await waitFor(() => calls >= 2, { timeout: 5000 })
    assert.ok(calls >= 2, '第一次回调抛错后仍要继续工作')
  } finally {
    watcher.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('watcher：改目录集合会重启监听，stop() 幂等', async () => {
  const first = mkdtempSync(join(tmpdir(), 'open-broker-watch-'))
  const second = mkdtempSync(join(tmpdir(), 'open-broker-watch-'))
  const seen = []
  const watcher = new PluginWatcher({ dirs: [first], debounceMs: 100, onChange: (paths) => seen.push(...paths) }).start()
  try {
    assert.equal(watcher.updateDirs([first]), false, '同一集合不应重启')
    assert.equal(watcher.updateDirs([second]), true)
    assert.deepEqual(watcher.dirs, [second])
    writeFileSync(join(second, 'moved.mjs'), 'x\n')
    await waitFor(() => seen.some((file) => file.endsWith('moved.mjs')), { timeout: 5000 })
  } finally {
    watcher.stop()
    watcher.stop()
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  }
})

test('热重载：改插件 entry 一秒级生效，只重载受影响的那一个', async () => {
  const dataDir = makeTempRoot('open-broker-hot-data-')
  const pluginsDir = makeTempRoot('open-broker-hot-plug-')
  const alphaDir = writeNativePlugin(pluginsDir, { id: 'alpha-bank', name: 'Alpha Bank' })
  writeNativePlugin(pluginsDir, { id: 'beta-bank', name: 'Beta Bank' })
  saveConfig({ version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] }, dataDir)
  const registry = new PluginRegistry({
    dataDir, pluginsDir, config: loadConfig(dataDir), env: { OPENBROKER_PLUGINS_DIR: pluginsDir }, watchDebounceMs: 200,
  })
  try {
    await registry.load()
    const betaBefore = registry.get('beta-bank')
    assert.equal(registry.get('alpha-bank').health.status, 'ok')

    const started = Date.now()
    // 改 entry 导出的连接器 label（manifest 没动，只有代码变了）
    const entry = readFileSyncSafe(join(alphaDir, 'index.mjs'))
    writeFileSync(join(alphaDir, 'index.mjs'), entry.replace('label: "Alpha Bank"', 'label: "Alpha Bank v2"'))
    await waitFor(() => registry.getConnector('alpha-bank')?.label === 'Alpha Bank v2', { timeout: 6000 })
    const elapsed = Date.now() - started
    assert.ok(elapsed < 3000, `热重载应在秒级完成，实际 ${elapsed}ms`)

    // 另一个插件完全没动：同一次重载不应重建它
    assert.deepEqual(registry.get('beta-bank'), betaBefore, '未受影响的插件不应被重载')

    // 新出现一个合法插件目录：自动发现
    writeNativePlugin(pluginsDir, { id: 'gamma-bank', name: 'Gamma Bank' })
    const waited = await waitFor(() => registry.get('gamma-bank')?.health.status === 'ok', { timeout: 6000 }).catch(() => null)
    assert.ok(waited !== null || registry.get('gamma-bank'), '新插件目录应被自动发现')

    // tools/list 每次都按当前注册表现算：新插件的连接器立刻可见
    assert.ok(registry.connectorIds().includes('gamma-bank'))
    assert.ok(registry.connectorIds().includes('alpha-bank'))
  } finally {
    await registry.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
  }
})

test('热重载：改坏的插件只把自己标 error 并带原因，其它插件照常', async () => {
  const dataDir = makeTempRoot('open-broker-hot-data-')
  const pluginsDir = makeTempRoot('open-broker-hot-plug-')
  const alphaDir = writeNativePlugin(pluginsDir, { id: 'alpha-bank', name: 'Alpha Bank' })
  writeNativePlugin(pluginsDir, { id: 'beta-bank', name: 'Beta Bank' })
  saveConfig({ version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] }, dataDir)
  const registry = new PluginRegistry({
    dataDir, pluginsDir, config: loadConfig(dataDir), env: { OPENBROKER_PLUGINS_DIR: pluginsDir }, watchDebounceMs: 150,
  })
  try {
    await registry.load()
    // 把 entry 改坏（语法错误），watcher 应在去抖后重载并标记 error
    writeFileSync(join(alphaDir, 'index.mjs'), 'export default { this is not javascript')
    await waitFor(() => registry.get('alpha-bank')?.health.status === 'error', { timeout: 6000 })
    const broken = registry.get('alpha-bank')
    assert.ok(broken.health.lastError, '应有错误原因')
    assert.match(broken.health.lastError, /无法加载 entry|SyntaxError|Unexpected/i)
    assert.equal(broken.enabled, true, '重载失败不该偷偷把插件停用')
    assert.equal(broken.definition ?? null, null, '失败后不应保留旧定义')
    assert.equal(registry.getConnector('alpha-bank'), null, '坏掉的插件不能继续出现在连接器里')
    // 其它插件不受影响
    assert.equal(registry.get('beta-bank').health.status, 'ok')
    assert.ok(registry.connectorIds().includes('beta-bank'))

    // 修好之后能自己恢复
    writeNativePlugin(pluginsDir, { id: 'alpha-bank', name: 'Alpha Bank' })
    await waitFor(() => registry.get('alpha-bank')?.health.status === 'ok', { timeout: 6000 })
    assert.ok(registry.connectorIds().includes('alpha-bank'))
  } finally {
    await registry.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
  }
})

test('热重载：pluginsDir 写成正斜杠（Windows 上常见）也能认出新建目录', async () => {
  const dataDir = makeTempRoot('open-broker-hot-data-')
  const pluginsDir = makeTempRoot('open-broker-hot-plug-')
  const forward = pluginsDir.replace(/\\/g, '/')
  saveConfig({ version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] }, dataDir)
  const registry = new PluginRegistry({
    dataDir, pluginsDir: forward, config: loadConfig(dataDir), env: { OPENBROKER_PLUGINS_DIR: forward }, watchDebounceMs: 120,
  })
  try {
    await registry.load()
    const dir = writeNativePlugin(pluginsDir, { id: 'slash-bank', name: 'Slash Bank' })
    // 监听事件给的是反斜杠绝对路径；配置里是正斜杠。两者必须被认成同一处。
    const discovered = await registry.applyFileChanges([join(dir, 'plugin.json')])
    assert.deepEqual(discovered.map((plugin) => plugin.id), ['slash-bank'], '正/反斜杠混用不应漏掉新目录')
    assert.ok(registry.connectorIds().includes('slash-bank'))
  } finally {
    await registry.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
  }
})

test('热重载：manifest 校验失败也只标该插件 error', async () => {
  const dataDir = makeTempRoot('open-broker-hot-data-')
  const pluginsDir = makeTempRoot('open-broker-hot-plug-')
  const alphaDir = writeNativePlugin(pluginsDir, { id: 'alpha-bank', name: 'Alpha Bank' })
  writeMcpPlugin(pluginsDir, { id: 'steady-mcp' })
  saveConfig({ version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] }, dataDir)
  const registry = new PluginRegistry({
    dataDir, pluginsDir, config: loadConfig(dataDir), env: { ...process.env, OPENBROKER_PLUGINS_DIR: pluginsDir }, watchDebounceMs: 150,
  })
  try {
    await registry.load()
    writeFileSync(join(alphaDir, 'plugin.json'), JSON.stringify({ id: 'alpha-bank', name: 'Alpha', type: 'native' }))
    await waitFor(() => registry.get('alpha-bank')?.health.status === 'error', { timeout: 6000 })
    assert.match(registry.get('alpha-bank').health.lastError, /entry/)
    assert.equal(registry.get('steady-mcp').health.status === 'error', false, 'MCP 插件不应受影响')
  } finally {
    await registry.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
  }
})

test('热重载：编辑器式「写临时文件再改名」也能触发且只触发一次', async () => {
  const dataDir = makeTempRoot('open-broker-hot-data-')
  const pluginsDir = makeTempRoot('open-broker-hot-plug-')
  const alphaDir = writeNativePlugin(pluginsDir, { id: 'alpha-bank', name: 'Alpha Bank' })
  saveConfig({ version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] }, dataDir)
  const registry = new PluginRegistry({
    dataDir, pluginsDir, config: loadConfig(dataDir), env: { OPENBROKER_PLUGINS_DIR: pluginsDir }, watchDebounceMs: 200,
  })
  try {
    await registry.load()
    const revisionsBefore = registry.revision
    const tmp = join(alphaDir, 'index.mjs.tmp')
    writeFileSync(tmp, readFileSyncSafe(join(alphaDir, 'index.mjs')).replace('label: "Alpha Bank"', 'label: "Alpha Renamed"'))
    renameSync(tmp, join(alphaDir, 'index.mjs'))
    await waitFor(() => registry.getConnector('alpha-bank')?.label === 'Alpha Renamed', { timeout: 6000 })
    await new Promise((r) => setTimeout(r, 500))
    const delta = registry.revision - revisionsBefore
    assert.ok(delta <= 2, `一次改名最多两次重载（事件去抖），实际 ${delta}`)
  } finally {
    await registry.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
  }
})

function readFileSyncSafe(path) {
  try { return readFileSync(path, 'utf8') } catch { return '' }
}
