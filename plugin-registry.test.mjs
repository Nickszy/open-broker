// Plugin system: discovery, namespacing, forwarding, enable/disable, isolation.
//
// Every case builds its plugin directories in a temp dir and points the registry
// at them with OPENBROKER_PLUGINS_DIR; the MCP passthrough talks to
// fixtures/fake-upstream-mcp.mjs over stdio. No network, no real broker, no
// credentials anywhere in this file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { PluginRegistry } from './plugin-registry.mjs'
import { loadConfig, saveConfig } from './plugin-config.mjs'
import {
  makeTempRoot, writeNativePlugin, writeMcpPlugin, writeBrokenPlugin, writeInvalidManifest,
} from './fixtures/plugin-fixtures.mjs'

async function withRegistry({ plugins = [], config = null, dirSetup = null }, fn) {
  const dataDir = makeTempRoot('open-broker-data-')
  const pluginsDir = makeTempRoot('open-broker-plugins-')
  const baseConfig = config || { version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] }
  saveConfig(baseConfig, dataDir)
  if (dirSetup) dirSetup({ dataDir, pluginsDir })
  const registry = new PluginRegistry({
    dataDir,
    pluginsDir,
    env: { ...process.env, OPENBROKER_PLUGINS_DIR: pluginsDir },
    config: loadConfig(dataDir),
  })
  try {
    await registry.load()
    return await fn({ registry, dataDir, pluginsDir })
  } finally {
    await registry.closeUpstreams()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
  }
}

test('插件发现：内置 8 个连接器走同一个插件加载器', async () => {
  const registry = await new PluginRegistry({ dataDir: makeTempRoot(), pluginsDir: null, env: {} }).load()
  const list = registry.list()
  const builtins = list.filter((p) => p.origin === 'built-in')
  assert.deepEqual(builtins.map((p) => p.id).sort(), ['fosun', 'futu', 'ib', 'longbridge', 'qieman', 'schwab', 'ths', 'tiger'])
  for (const plugin of builtins) {
    assert.equal(plugin.type, 'native')
    assert.equal(plugin.enabled, true)
    assert.equal(plugin.health.status, 'ok')
  }
  assert.deepEqual(registry.connectorIds().sort(), ['fosun', 'futu', 'ib', 'longbridge', 'qieman', 'schwab', 'ths', 'tiger'])
  await registry.closeUpstreams()
})

test('原生插件：目录发现 + 定义校验 + 账户与快照可调用', async () => {
  await withRegistry({
    dirSetup: ({ pluginsDir }) => writeNativePlugin(pluginsDir),
  }, async ({ registry }) => {
    const plugin = registry.get('demo-bank')
    assert.ok(plugin, '应发现 demo-bank')
    assert.equal(plugin.type, 'native')
    assert.equal(plugin.origin, 'directory')
    assert.equal(plugin.health.status, 'ok')

    const connector = registry.getConnector('demo-bank')
    assert.equal(connector.label, 'Demo Bank')
    assert.deepEqual(Object.keys(connector.transports), ['native'])
    const accounts = await connector.transports.native.listAccounts({}, {})
    assert.equal(accounts.accounts.length, 1)
    const snapshot = await connector.transports.native.fetchSnapshot({}, {})
    assert.equal(snapshot.holdings.length, 3)
  })
})

test('原生插件：坏 manifest 与加载抛错都只影响自己', async () => {
  await withRegistry({
    dirSetup: ({ pluginsDir }) => {
      writeNativePlugin(pluginsDir, { id: 'good-bank', name: 'Good Bank' })
      writeBrokenPlugin(pluginsDir, { id: 'broken-plugin' })
      writeInvalidManifest(pluginsDir, { id: 'invalid-manifest' })
      writeNativePlugin(pluginsDir, { id: 'throws-bank', broken: true })
    },
  }, async ({ registry }) => {
    const list = registry.list()
    assert.equal(registry.get('good-bank').health.status, 'ok')
    assert.equal(registry.getConnector('good-bank').id, 'good-bank')

    const broken = list.find((p) => p.origin === 'directory' && p.health.status === 'error' && /JSON/i.test(p.health.lastError || ''))
    assert.ok(broken, '坏 manifest 应标记为 error 并记录原因：' + JSON.stringify(list.map((p) => [p.id, p.health])))

    const invalid = list.find((p) => p.id === 'invalid-manifest')
    assert.equal(invalid.health.status, 'error')
    assert.match(invalid.health.lastError, /entry/)

    const throwing = registry.get('throws-bank')
    assert.equal(throwing.health.status, 'error')
    assert.match(throwing.health.lastError, /fixture exploded on purpose/)
    assert.equal(throwing.enabled, false)

    // 其余插件照常可用：坏插件绝不拖垮注册表
    assert.deepEqual(registry.connectorIds().sort(), ['fosun', 'futu', 'good-bank', 'ib', 'longbridge', 'qieman', 'schwab', 'ths', 'tiger'])
  })
})

test('MCP 透传：命名空间 tools/list、调用转发、结果透传', async () => {
  await withRegistry({
    dirSetup: ({ pluginsDir }) => writeMcpPlugin(pluginsDir, { id: 'fixture-mcp', deny: ['dangerous_write'] }),
  }, async ({ registry }) => {
    const tools = await registry.listUpstreamTools()
    const names = tools.map((t) => t.name).sort()
    assert.deepEqual(names, ['fixture-mcp__get_balances', 'fixture-mcp__get_holdings'], 'deny 的工具不得出现')
    const balances = tools.find((t) => t.name === 'fixture-mcp__get_balances')
    assert.match(balances.description, /Fixture Broker MCP/, '描述应带插件名前缀便于识别')

    const result = await registry.callUpstreamTool('fixture-mcp__get_balances', { currency: 'usd' })
    assert.equal(result.isError, false)
    assert.deepEqual(result.structuredContent.balances, [{ currency: 'USD', cash: 1250.5 }])

    const holdings = await registry.callUpstreamTool('fixture-mcp__get_holdings', {})
    assert.equal(holdings.structuredContent.holdings.length, 2)
    assert.equal(registry.get('fixture-mcp').health.status, 'ok')
  })
})

test('MCP 透传：未声明的工具与 deny 的工具都拒绝转发', async () => {
  await withRegistry({
    dirSetup: ({ pluginsDir }) => writeMcpPlugin(pluginsDir, { id: 'fixture-mcp', deny: ['dangerous_write'] }),
  }, async ({ registry }) => {
    await assert.rejects(() => registry.callUpstreamTool('fixture-mcp__dangerous_write', {}), /没有工具 dangerous_write/)
    await assert.rejects(() => registry.callUpstreamTool('fixture-mcp__nope', {}), /没有工具 nope/)
    await assert.rejects(() => registry.callUpstreamTool('nosuch__get_balances', {}), /未知透传插件/)
    await assert.rejects(() => registry.callUpstreamTool('plain-name', {}), /不是透传工具名/)
  })
})

test('MCP 透传：上游起不来只标 error，不影响其它插件与内置连接器', async () => {
  await withRegistry({
    dirSetup: ({ pluginsDir }) => {
      writeMcpPlugin(pluginsDir, { id: 'dead-mcp', brokenEntry: true })
      writeNativePlugin(pluginsDir, { id: 'good-bank' })
    },
  }, async ({ registry }) => {
    const ok = await registry.probe('dead-mcp')
    assert.equal(ok, false)
    const dead = registry.get('dead-mcp')
    assert.equal(dead.health.status, 'error')
    assert.ok(dead.health.lastError, '应保留最近错误信息')

    const tools = await registry.listUpstreamTools()
    assert.deepEqual(tools, [], '死掉的上游不贡献工具，也不抛错')
    assert.equal(registry.getConnector('good-bank').id, 'good-bank')
    assert.ok(registry.getConnector('futu'), '内置连接器仍在')
  })
})

test('启停：持久化到 openbroker.config.json，停用后连接器不可见，重启后仍停用', async () => {
  await withRegistry({
    dirSetup: ({ pluginsDir }) => writeNativePlugin(pluginsDir, { id: 'demo-bank' }),
  }, async ({ registry, dataDir, pluginsDir }) => {
    assert.ok(registry.getConnector('demo-bank'))
    await registry.setEnabled('demo-bank', false)

    const saved = JSON.parse(readFileSync(join(dataDir, 'openbroker.config.json'), 'utf8'))
    const entry = saved.plugins.find((p) => p.id === 'demo-bank')
    assert.ok(entry, '配置里应有该插件')
    assert.equal(entry.enabled, false)

    assert.equal(registry.getConnector('demo-bank'), null, '停用后连接器不可见')
    assert.equal(registry.get('demo-bank').health.status, 'disabled')

    // 重新加载（模拟进程重启）：停用状态应保持
    const again = new PluginRegistry({ dataDir, pluginsDir, env: { OPENBROKER_PLUGINS_DIR: pluginsDir }, config: loadConfig(dataDir) })
    await again.load()
    assert.equal(again.get('demo-bank').enabled, false)
    assert.equal(again.getConnector('demo-bank'), null)
    await again.setEnabled('demo-bank', true)
    assert.ok(again.getConnector('demo-bank'))
    await again.closeUpstreams()
  })
})

test('启停：停用的 MCP 插件不出现在 tools/list，重新启用后回来', async () => {
  await withRegistry({
    dirSetup: ({ pluginsDir }) => writeMcpPlugin(pluginsDir, { id: 'fixture-mcp' }),
  }, async ({ registry }) => {
    assert.ok((await registry.listUpstreamTools()).length > 0)
    await registry.setEnabled('fixture-mcp', false)
    assert.deepEqual(await registry.listUpstreamTools(), [])
    await assert.rejects(() => registry.callUpstreamTool('fixture-mcp__get_balances', {}), /已停用/)
    await registry.setEnabled('fixture-mcp', true)
    assert.ok((await registry.listUpstreamTools()).length > 0)
  })
})

test('配置来源：npm 包风格（package.json openbroker 字段或默认入口）与绝对路径', async () => {
  const externalRoot = makeTempRoot('open-broker-external-')
  // "npm 包"：只有 package.json，main 指向入口，没有 plugin.json
  const pkgDir = join(externalRoot, 'node_modules', 'pk-bank')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: 'pk-bank', version: '2.1.0', description: 'Package-style plugin', main: './index.mjs',
  }))
  writeFileSync(join(pkgDir, 'index.mjs'), `
export default {
  id: 'pk-bank',
  label: 'PK Bank',
  description: 'Package-style fixture plugin.',
  defaultTransport: 'native',
  transports: { native: { async listAccounts() { return { accounts: [], warnings: [] } }, async fetchSnapshot() { return { complete: true, queriedAt: '2026-01-01', warnings: [], holdings: [] } } } },
}
`)
  // "npm 包"带 openbroker 字段
  const declaredDir = join(externalRoot, 'node_modules', 'declared-bank')
  mkdirSync(declaredDir, { recursive: true })
  writeFileSync(join(declaredDir, 'package.json'), JSON.stringify({
    name: 'declared-bank', version: '1.0.0', openbroker: { type: 'native', entry: './custom.mjs' },
  }))
  writeFileSync(join(declaredDir, 'custom.mjs'), `
export default {
  id: 'declared-bank',
  label: 'Declared Bank',
  defaultTransport: 'native',
  transports: { native: { async fetchSnapshot() { return { complete: true, queriedAt: '2026-01-01', warnings: [], holdings: [] } } } },
}
`)

  const dataDir = makeTempRoot('open-broker-data-')
  saveConfig({
    version: 1,
    baseCurrency: 'CNY',
    fx: {},
    plugins: [
      { source: 'pk-bank', enabled: true },      // 包名，只有默认入口
      { source: 'declared-bank', enabled: true }, // 包名，声明 openbroker 字段
      { source: pkgDir, enabled: true },          // 绝对路径
    ],
    accounts: [],
  }, dataDir)
  // 让包名能从数据目录解析：模拟 npm install 到数据目录
  mkdirSync(join(dataDir, 'node_modules'), { recursive: true })
  const { cpSync } = await import('node:fs')
  cpSync(join(externalRoot, 'node_modules', 'pk-bank'), join(dataDir, 'node_modules', 'pk-bank'), { recursive: true })
  cpSync(join(externalRoot, 'node_modules', 'declared-bank'), join(dataDir, 'node_modules', 'declared-bank'), { recursive: true })

  const registry = new PluginRegistry({ dataDir, pluginsDir: join(dataDir, 'no-plugins'), env: {}, config: loadConfig(dataDir) })
  try {
    await registry.load()
    assert.ok(registry.get('pk-bank'), '包名来源应被发现：' + JSON.stringify(registry.warnings))
    assert.equal(registry.get('pk-bank').version, '2.1.0', '应读取 package.json 版本')
    assert.ok(registry.get('declared-bank'), 'openbroker 字段声明的包应被发现')
    assert.equal(registry.get('declared-bank').origin, 'config')
  } finally {
    await registry.closeUpstreams()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(externalRoot, { recursive: true, force: true })
  }
})

test('id 冲突：插件不能覆盖内置连接器', async () => {
  await withRegistry({
    dirSetup: ({ pluginsDir }) => writeNativePlugin(pluginsDir, { id: 'futu', name: 'Fake Futu' }),
  }, async ({ registry }) => {
    const futu = registry.get('futu')
    assert.equal(futu.origin, 'built-in', '内置连接器必须保留')
    assert.equal(registry.getConnector('futu').name, '富途')
    assert.ok(registry.warnings.some((w) => w.includes('id 冲突')))
  })
})

test('addPlugin：添加本地路径插件并立即生效；removePlugin 移除后消失', async () => {
  const externalRoot = makeTempRoot('open-broker-add-')
  const dir = writeNativePlugin(externalRoot, { id: 'added-bank', name: 'Added Bank' })
  await withRegistry({}, async ({ registry, dataDir }) => {
    const added = await registry.addPlugin(dir)
    assert.equal(added.id, 'added-bank')
    assert.ok(registry.getConnector('added-bank'))
    const saved = JSON.parse(readFileSync(join(dataDir, 'openbroker.config.json'), 'utf8'))
    assert.ok(saved.plugins.some((p) => p.id === 'added-bank'))

    await registry.removePlugin('added-bank')
    assert.equal(registry.get('added-bank'), null)
    assert.ok(!existsSync(join(dataDir, 'openbroker.config.json')) === false)
    const after = JSON.parse(readFileSync(join(dataDir, 'openbroker.config.json'), 'utf8'))
    assert.ok(!after.plugins.some((p) => p.id === 'added-bank'))
  })
  rmSync(externalRoot, { recursive: true, force: true })
})

test('manifest 校验：id 规则、类型、url 内嵌凭据、entry 越界', async () => {
  const { normalizeManifest } = await import('./plugin-manifest.mjs')
  const root = makeTempRoot()
  try {
    assert.throws(() => normalizeManifest({ id: 'Bad Id', type: 'native', entry: './a.mjs' }, { dir: root }), /id .* 无效/)
    assert.throws(() => normalizeManifest({ id: 'x', type: 'nope', entry: './a.mjs' }, { dir: root }), /type 必须是 native 或 mcp/)
    assert.throws(() => normalizeManifest({ id: 'x', type: 'native' }, { dir: root }), /缺少 entry/)
    assert.throws(() => normalizeManifest({ id: 'x', type: 'native', entry: '../../escape.mjs' }, { dir: root }), /不能指向插件目录之外/)
    assert.throws(() => normalizeManifest({ id: 'x', type: 'mcp', url: 'https://user:pass@example.com/mcp' }, { dir: root }), /不能内嵌凭据/)
    assert.throws(() => normalizeManifest({ id: 'x', type: 'mcp' }, { dir: root }), /需要 command（stdio）或 url（远程）/)
    // secrets 只接受环境变量名，不接受字面量
    assert.throws(() => normalizeManifest({ id: 'x', type: 'native', entry: './a.mjs', secrets: { token: 'not-an-env-var-name' } }, { dir: root }), /必须是一个环境变量名/)
    const ok = normalizeManifest({ id: 'x', type: 'mcp', command: 'node', args: ['a.mjs'], secrets: { token: 'X_TOKEN' } }, { dir: root })
    assert.deepEqual(ok.secrets, { token: 'X_TOKEN' })
    assert.equal(ok.trading, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
