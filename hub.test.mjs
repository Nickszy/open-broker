// Hub HTTP surface: the six reads the UI needs, the two writes that persist
// plugin state, the static files, and the demo mode contract (no writes).
//
// Each case boots the real server on an ephemeral port against temp dirs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createHubServer, toolLabel } from './hub.mjs'
import { PluginRegistry } from './plugin-registry.mjs'
import { BrokerGateway } from './gateway-tools.mjs'
import { saveConfig, loadConfig } from './plugin-config.mjs'
import { makeTempRoot, writeNativePlugin, writeMcpPlugin } from './fixtures/plugin-fixtures.mjs'

async function withServer({ plugins = {}, accounts = [], demo = false } = {}, fn) {
  const dataDir = makeTempRoot('open-broker-hub-data-')
  const pluginsDir = makeTempRoot('open-broker-hub-plug-')
  for (const [kind, options] of Object.entries(plugins)) {
    for (const option of options) {
      if (kind === 'native') writeNativePlugin(pluginsDir, option)
      if (kind === 'mcp') writeMcpPlugin(pluginsDir, option)
    }
  }
  saveConfig({ version: 1, baseCurrency: 'CNY', fx: { CNY: 1 }, plugins: [], accounts }, dataDir)
  const config = loadConfig(dataDir)
  const registry = await new PluginRegistry({ dataDir, pluginsDir, env: { ...process.env, OPENBROKER_PLUGINS_DIR: pluginsDir }, config }).load()
  const gateway = new BrokerGateway({ registry, config, dataDir, env: process.env })
  gateway.version = 'test'
  const data = { gateway, registry, dataDir, demo }
  const server = createHubServer({ data, demo })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  try {
    return await fn({ base, dataDir, registry, gateway })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    await registry.closeUpstreams()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
  }
}

const demoAccount = (id = 'demo-1') => ({
  id, connector: 'demo-bank', label: 'Demo 账户', transport: 'native', source: { brokerAccountId: 'fixture-account' },
})

test('GET /api/health 返回 ok 与模式标记', async () => {
  await withServer({}, async ({ base }) => {
    const res = await fetch(`${base}/api/health`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.demo, false)
    assert.equal(typeof body.version, 'string')
  })
})

test('GET /api/overview 给出总市值、券商账户、合并持仓', async () => {
  await withServer({
    plugins: { native: [{ id: 'demo-bank' }] },
    accounts: [demoAccount()],
  }, async ({ base }) => {
    const body = await (await fetch(`${base}/api/overview`)).json()
    assert.equal(body.baseCurrency, 'CNY')
    assert.equal(body.totalValue, 43200)
    assert.equal(body.accountCount, 1)
    assert.equal(body.connectedCount, 1)
    assert.equal(body.accounts[0].connector, 'demo-bank')
    assert.equal(body.positions.length, 2)
    assert.ok(Array.isArray(body.plugins))
  })
})

test('GET /api/overview 无账户时返回空结构而不是报错', async () => {
  await withServer({}, async ({ base }) => {
    const res = await fetch(`${base}/api/overview`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.accounts, [])
    assert.equal(body.totalValue, 0)
    assert.deepEqual(body.positions, [])
  })
})

test('GET /api/positions 支持币种与含现金过滤', async () => {
  await withServer({
    plugins: { native: [{ id: 'demo-bank' }] },
    accounts: [demoAccount()],
  }, async ({ base }) => {
    const plain = await (await fetch(`${base}/api/positions`)).json()
    assert.equal(plain.positions.some((row) => row.assetClass === 'cash'), false)
    const withCash = await (await fetch(`${base}/api/positions?includeCash=1`)).json()
    assert.equal(withCash.positions.some((row) => row.assetClass === 'cash'), true)
    const usd = await (await fetch(`${base}/api/positions?currency=USD`)).json()
    assert.deepEqual(usd.positions, [])
  })
})

test('GET /api/plugins 列插件；POST toggle 持久化；再次读取状态一致', async () => {
  await withServer({
    plugins: { native: [{ id: 'demo-bank' }] },
  }, async ({ base, dataDir }) => {
    const before = await (await fetch(`${base}/api/plugins`)).json()
    assert.ok(before.plugins.some((plugin) => plugin.id === 'demo-bank'))
    assert.ok(before.plugins.some((plugin) => plugin.id === 'futu' && plugin.origin === 'built-in'))

    const toggled = await (await fetch(`${base}/api/plugins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'toggle', id: 'demo-bank', enabled: false }),
    })).json()
    assert.equal(toggled.plugin.enabled, false)

    const saved = JSON.parse(readFileSync(join(dataDir, 'openbroker.config.json'), 'utf8'))
    assert.equal(saved.plugins.find((row) => row.id === 'demo-bank').enabled, false)

    const after = await (await fetch(`${base}/api/plugins`)).json()
    assert.equal(after.plugins.find((plugin) => plugin.id === 'demo-bank').enabled, false)
  })
})

test('POST add 接受本地路径；未知来源返回 404', async () => {
  const externalRoot = makeTempRoot('open-broker-hub-add-')
  const dir = writeNativePlugin(externalRoot, { id: 'added-bank', name: 'Added Bank' })
  await withServer({}, async ({ base }) => {
    const added = await fetch(`${base}/api/plugins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add', source: dir }),
    })
    assert.equal(added.status, 200)
    const body = await added.json()
    assert.equal(body.plugin.id, 'added-bank')

    const missing = await fetch(`${base}/api/plugins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add', source: './does/not/exist' }),
    })
    assert.equal(missing.status, 404)
    assert.match((await missing.json()).error.message, /找不到插件来源/)
  })
  rmSync(externalRoot, { recursive: true, force: true })
})

test('POST /api/plugins 未知 action 返回 400，GET 之外的方法被拒绝', async () => {
  await withServer({}, async ({ base }) => {
    const bad = await fetch(`${base}/api/plugins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'launch-missiles' }),
    })
    assert.equal(bad.status, 400)
    const put = await fetch(`${base}/api/plugins`, { method: 'PUT' })
    assert.equal(put.status, 405)
  })
})

test('GET /api/requests 分页与状态过滤；行带人类可读标签', async () => {
  await withServer({
    plugins: { mcp: [{ id: 'fixture-mcp' }] },
  }, async ({ base, gateway }) => {
    await gateway.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_plugins', arguments: {} } })
    await gateway.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fixture-mcp__get_balances', arguments: {} } })
    await gateway.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nope', arguments: {} } })

    const all = await (await fetch(`${base}/api/requests?limit=2`)).json()
    assert.equal(all.total, 3)
    assert.equal(all.entries.length, 2)
    assert.ok(all.entries.every((row) => typeof row.label === 'string' && row.label.length))

    const errors = await (await fetch(`${base}/api/requests?status=error`)).json()
    assert.equal(errors.total, 1)
    assert.equal(errors.entries[0].ok, false)

    const filtered = await (await fetch(`${base}/api/requests?tool=list_plugins`)).json()
    assert.equal(filtered.total, 1)
    assert.equal(filtered.entries[0].tool, 'list_plugins')

    const page2 = await (await fetch(`${base}/api/requests?limit=2&offset=2`)).json()
    assert.equal(page2.entries.length, 1)
  })
})

test('GET /api/tools 返回工具清单，含透传工具名', async () => {
  await withServer({
    plugins: { mcp: [{ id: 'fixture-mcp' }] },
  }, async ({ base }) => {
    const body = await (await fetch(`${base}/api/tools`)).json()
    const names = body.tools.map((tool) => tool.name)
    assert.ok(names.includes('get_positions'))
    assert.ok(names.includes('fixture-mcp__get_balances'))
    assert.ok(!names.some((name) => /order|place|trade/i.test(name)))
  })
})

test('静态页：/ 返回 index.html，越界路径被拒绝，未知 /api 返回 404 JSON', async () => {
  await withServer({}, async ({ base }) => {
    const index = await fetch(`${base}/`)
    assert.equal(index.status, 200)
    assert.match(index.headers.get('content-type'), /text\/html/)
    assert.match(await index.text(), /Open Broker/)

    const css = await fetch(`${base}/styles.css`)
    assert.equal(css.status, 200)
    assert.match(css.headers.get('content-type'), /text\/css/)

    const traversal = await fetch(`${base}/../package.json`)
    assert.ok([403, 404].includes(traversal.status), `越界访问应被拒绝，实际 ${traversal.status}`)

    const api404 = await fetch(`${base}/api/nope`)
    assert.equal(api404.status, 404)
    assert.equal((await api404.json()).error.code, 'not-found')
  })
})

test('demo 模式：写入被拒绝，读取返回完整演示数据', async () => {
  const { createDemoData } = await import('./fixtures/demo-data.mjs')
  const data = createDemoData()
  const server = createHubServer({ data, demo: true })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address()).port}`
  try {
    const health = await (await fetch(`${base}/api/health`)).json()
    assert.equal(health.demo, true)

    const overview = await (await fetch(`${base}/api/overview`)).json()
    assert.equal(overview.accounts.length, 2)
    assert.ok(overview.positions.length >= 6)
    assert.ok(overview.totalValue > 0)
    assert.deepEqual(overview.errors, [])

    const write = await fetch(`${base}/api/plugins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'toggle', id: 'futu', enabled: false }),
    })
    assert.equal(write.status, 403)
    assert.equal((await write.json()).error.code, 'demo-mode')

    const requests = await (await fetch(`${base}/api/requests`)).json()
    assert.ok(requests.total >= 5)
    assert.ok(requests.entries.some((row) => row.ok === false), '演示数据里应有一条失败记录')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('demo 数据的金额关系自洽：各币种市值 = 非现金市值 + 现金', async () => {
  const { createDemoData } = await import('./fixtures/demo-data.mjs')
  const { gateway, overview } = createDemoData()
  const accounts = await gateway.accounts()
  const positions = (await gateway.dispatch('get_positions', {})).positions
  for (const [currency, row] of Object.entries(overview.valueByCurrency)) {
    const nonCash = positions.filter((p) => p.currency === currency).reduce((sum, p) => sum + (p.marketValue || 0), 0)
    const cash = overview.cashByCurrency[currency] || 0
    assert.equal(Math.round((nonCash + cash) * 100) / 100, Math.round(row.amount * 100) / 100, `${currency} 合计对不上`)
  }
  // 折合总额 = Σ 各币种 amount × 汇率
  const expected = Object.entries(overview.valueByCurrency).reduce((sum, [, row]) => sum + row.amount * row.rate, 0)
  assert.equal(Math.round(expected * 100) / 100, Math.round(overview.totalValue * 100) / 100)
  assert.equal(accounts.length, 2)
})

test('toolLabel：已知工具与透传工具都有可读标签', () => {
  assert.equal(toolLabel('get_positions'), '合并持仓')
  assert.equal(toolLabel('acme__get_quote'), 'acme · get_quote')
  assert.equal(toolLabel('something_new'), 'something_new')
})
