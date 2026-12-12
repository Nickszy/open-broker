// Plugin index: schema validation, source precedence, and the "untrusted data"
// rules (length caps, spec must parse, nothing fetched by default).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeIndex, loadPluginIndex, BUNDLED_INDEX_PATH, INDEX_SCHEMA_VERSION } from './plugin-index.mjs'
import { tryParsePluginSpec } from './plugin-spec.mjs'

const goodEntry = (overrides = {}) => ({
  id: 'acme-bank',
  name: 'Acme Bank',
  kind: 'native',
  spec: 'acme-bank@1.2.3',
  description: 'Reads balances from Acme.',
  author: 'acme',
  homepage: 'https://example.com/acme',
  brokers: ['Acme'],
  builtin: false,
  ...overrides,
})

test('索引：仓库内置副本合法，8 个内置连接器都在且不可安装', async () => {
  const raw = JSON.parse(readFileSync(BUNDLED_INDEX_PATH, 'utf8'))
  assert.equal(raw.schemaVersion, INDEX_SCHEMA_VERSION)
  const index = normalizeIndex(raw)
  assert.deepEqual(index.problems, [], '内置索引不应有校验问题')
  const builtins = index.entries.filter((entry) => entry.builtin)
  assert.deepEqual(
    builtins.map((entry) => entry.id).sort(),
    ['fosun', 'futu', 'ib', 'longbridge', 'qieman', 'schwab', 'ths', 'tiger'],
  )
  for (const entry of builtins) {
    assert.equal(entry.installable, false, `${entry.id} 是内置条目，不应可安装`)
    assert.match(entry.spec, /^builtin:/)
  }
  // 仓库里已有的示例插件也在索引里，且是可安装的 spec
  const examples = index.entries.filter((entry) => entry.id.startsWith('example-'))
  assert.ok(examples.length >= 2, '示例插件应进索引')
  for (const entry of examples) {
    assert.equal(entry.builtin, false)
    assert.equal(entry.installable, true, `${entry.id} 的 spec 应可安装：${entry.spec}`)
    assert.equal(tryParsePluginSpec(entry.spec).ok, true)
  }
})

test('索引：schema 版本不对就整份拒绝，而不是半信半疑地渲染', () => {
  const wrong = normalizeIndex({ schemaVersion: 99, entries: [goodEntry()] })
  assert.deepEqual(wrong.entries, [])
  assert.match(wrong.problems[0], /schemaVersion/)
  const missing = normalizeIndex({ entries: [goodEntry()] })
  assert.deepEqual(missing.entries, [])
})

test('索引：字段校验 —— id 规则、kind 白名单、spec 必须能被解析、homepage 只收 http(s)', () => {
  const index = normalizeIndex({
    schemaVersion: INDEX_SCHEMA_VERSION,
    entries: [
      goodEntry(),
      goodEntry({ id: 'Bad Id' }),
      goodEntry({ id: 'bad-kind', kind: 'shell' }),
      goodEntry({ id: 'no-spec', spec: '' }),
      goodEntry({ id: 'bad-spec', spec: 'name with spaces' }),
      goodEntry({ id: 'script-url', homepage: 'javascript:alert(1)' }),
      goodEntry({ id: 'builtin-lie', spec: 'acme-bank', builtin: true }),
      goodEntry({ id: 'acme-bank' }), // 重复
    ],
  })
  assert.deepEqual(index.entries.map((entry) => entry.id), ['acme-bank', 'bad-spec', 'script-url'])
  assert.equal(index.entries[1].installable, false, 'spec 解析不了就没有安装按钮，但条目仍可展示')
  assert.equal(index.entries[1].specType, undefined)
  assert.equal(index.entries[2].homepage, '', 'javascript: 地址必须被清空')
  const joined = index.problems.join('\n')
  assert.match(joined, /id "Bad Id" 无效/)
  assert.match(joined, /kind 必须是 native 或 mcp/)
  assert.match(joined, /缺少 spec/)
  assert.match(joined, /无法解析/)
  assert.match(joined, /spec 必须是 builtin/)
  assert.match(joined, /重复/)
})

test('索引：字符串长度上限，超长截断而不是照单全收', () => {
  const index = normalizeIndex({
    schemaVersion: INDEX_SCHEMA_VERSION,
    entries: [goodEntry({
      name: 'x'.repeat(500),
      description: 'y'.repeat(5000),
      author: 'z'.repeat(500),
    })],
  })
  const [entry] = index.entries
  assert.equal(entry.name.length, 80)
  assert.equal(entry.description.length, 400)
  assert.equal(entry.author.length, 80)
})

test('索引：默认只用仓库内置副本，不联网', async () => {
  let fetched = 0
  const index = await loadPluginIndex({ env: {}, fetchImpl: async () => { fetched += 1; throw new Error('should not fetch') } })
  assert.equal(fetched, 0)
  assert.equal(index.source, 'bundled')
  assert.ok(index.entries.length >= 10)
})

test('索引：OPENBROKER_PLUGIN_INDEX 指向本地文件时只用它', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'open-broker-index-'))
  try {
    const file = join(dir, 'index.json')
    writeFileSync(file, JSON.stringify({
      schemaVersion: INDEX_SCHEMA_VERSION,
      entries: [goodEntry({ id: 'only-entry' })],
    }))
    const index = await loadPluginIndex({ env: { OPENBROKER_PLUGIN_INDEX: file } })
    assert.equal(index.source, 'file')
    assert.deepEqual(index.entries.map((entry) => entry.id), ['only-entry'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('索引：环境变量指向坏文件时退回内置副本并说明原因，页面不空', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'open-broker-index-'))
  try {
    const broken = join(dir, 'broken.json')
    writeFileSync(broken, '{ not json')
    const index = await loadPluginIndex({ env: { OPENBROKER_PLUGIN_INDEX: broken } })
    assert.equal(index.source, 'bundled')
    assert.ok(index.entries.length >= 10, '坏索引不应让发现页变空')
    assert.match(index.warnings.join('\n'), /不是合法索引/)

    const missing = await loadPluginIndex({ env: { OPENBROKER_PLUGIN_INDEX: join(dir, 'nope.json') } })
    assert.equal(missing.source, 'bundled')
    assert.match(missing.warnings.join('\n'), /不存在/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('索引：URL 源后台拉取、失败退回内置、成功后短缓存', async () => {
  const payload = { schemaVersion: INDEX_SCHEMA_VERSION, entries: [goodEntry({ id: 'remote-bank' })] }
  let calls = 0
  const fetchImpl = async (url) => {
    calls += 1
    return { ok: true, status: 200, async json() { return payload } }
  }
  const cache = { url: null, at: 0, value: null }
  const first = await loadPluginIndex({ env: { OPENBROKER_PLUGIN_INDEX: 'https://example.com/index.json' }, fetchImpl, cache })
  assert.equal(first.source, 'remote')
  assert.deepEqual(first.entries.map((entry) => entry.id), ['remote-bank'])
  assert.equal(calls, 1)

  const second = await loadPluginIndex({ env: { OPENBROKER_PLUGIN_INDEX: 'https://example.com/index.json' }, fetchImpl, cache })
  assert.equal(second.cached, true)
  assert.equal(calls, 1, '一小时内不应重复请求')

  const failing = await loadPluginIndex({
    env: { OPENBROKER_PLUGIN_INDEX: 'https://example.com/down.json' },
    fetchImpl: async () => { throw new Error('ECONNREFUSED') },
  })
  assert.equal(failing.source, 'bundled')
  assert.ok(failing.entries.length >= 10)
  assert.match(failing.warnings.join('\n'), /ECONNREFUSED/)
})

test('索引：demo 模式永远只用内置副本，即使配了 URL', async () => {
  let fetched = 0
  const index = await loadPluginIndex({
    env: { OPENBROKER_PLUGIN_INDEX: 'https://example.com/index.json' },
    demo: true,
    fetchImpl: async () => { fetched += 1; throw new Error('no') },
  })
  assert.equal(fetched, 0, '演示模式不联网')
  assert.equal(index.source, 'bundled')
})
