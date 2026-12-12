// Unified MCP surface: existing tool names/params unchanged, new aggregation
// tools, namespaced passthrough, request logging, and no trading tool anywhere.
//
// Every case runs against temp plugin dirs; the passthrough upstream is the
// local fixture server. No network, no credentials.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { BrokerGateway } from './gateway-tools.mjs'
import { PluginRegistry } from './plugin-registry.mjs'
import { saveConfig, loadConfig } from './plugin-config.mjs'
import {
  makeTempRoot, writeNativePlugin, writeMcpPlugin,
} from './fixtures/plugin-fixtures.mjs'

async function withGateway({ plugins = {}, accounts = [], fx = {} } = {}, fn) {
  const dataDir = makeTempRoot('open-broker-gw-data-')
  const pluginsDir = makeTempRoot('open-broker-gw-plug-')
  for (const [kind, options] of Object.entries(plugins)) {
    if (kind === 'native') for (const opt of options) writeNativePlugin(pluginsDir, opt)
    if (kind === 'mcp') for (const opt of options) writeMcpPlugin(pluginsDir, opt)
  }
  saveConfig({ version: 1, baseCurrency: 'CNY', fx, plugins: [], accounts }, dataDir)
  const config = loadConfig(dataDir)
  const registry = await new PluginRegistry({ dataDir, pluginsDir, env: { ...process.env, OPENBROKER_PLUGINS_DIR: pluginsDir }, config }).load()
  const gateway = new BrokerGateway({ registry, config, dataDir, env: process.env })
  gateway.version = 'test'
  try {
    return await fn({ gateway, registry, dataDir })
  } finally {
    await registry.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
  }
}

const demoAccount = (id = 'demo-1') => ({
  id, connector: 'demo-bank', label: 'Demo 账户', transport: 'native', source: { brokerAccountId: 'fixture-account' },
})

test('tools/list：既有七工具名与参数不变，新增聚合三工具，且没有任何交易工具', async () => {
  await withGateway({}, async ({ gateway }) => {
    const tools = await gateway.tools()
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    for (const name of ['state', 'summary', 'analysis', 'digest', 'list_connectors', 'list_accounts', 'fetch_snapshot']) {
      assert.ok(byName.has(name), `缺少既有工具 ${name}`)
    }
    for (const name of ['list_plugins', 'get_accounts_overview', 'get_positions']) {
      assert.ok(byName.has(name), `缺少新增工具 ${name}`)
    }
    // 既有参数契约不变
    assert.deepEqual(byName.get('list_accounts').inputSchema.required, ['connector'])
    assert.deepEqual(byName.get('fetch_snapshot').inputSchema.required, ['connector', 'source'])
    assert.ok(byName.get('list_accounts').inputSchema.properties.connector.enum.includes('futu'))
    // 交易：任何名字带下单语义的工具都不得出现
    const tradingLike = tools.filter((tool) => /\b(order|trade|buy|sell|place|submit|cancel)\b/i.test(tool.name))
    assert.deepEqual(tradingLike.map((tool) => tool.name), [])
  })
})

test('list_connectors：内置八家仍在，并附带插件状态摘要', async () => {
  await withGateway({}, async ({ gateway }) => {
    const result = await gateway.dispatch('list_connectors', {})
    assert.deepEqual(result.connectors.map((c) => c.id).sort(), ['fosun', 'futu', 'ib', 'longbridge', 'qieman', 'schwab', 'ths', 'tiger'])
    assert.ok(Array.isArray(result.plugins))
    assert.ok(result.plugins.every((p) => p.id && p.type && p.health))
  })
})

test('list_plugins：类型、来源、启停、健康齐全', async () => {
  await withGateway({
    plugins: { native: [{ id: 'demo-bank' }], mcp: [{ id: 'fixture-mcp' }] },
  }, async ({ gateway, registry }) => {
    await registry.probe('fixture-mcp')
    const { plugins } = await gateway.dispatch('list_plugins', {})
    const demo = plugins.find((p) => p.id === 'demo-bank')
    assert.equal(demo.type, 'native')
    assert.equal(demo.origin, 'directory')
    assert.equal(demo.enabled, true)
    assert.equal(demo.health.status, 'ok')
    const mcp = plugins.find((p) => p.id === 'fixture-mcp')
    assert.equal(mcp.type, 'mcp')
    assert.equal(mcp.toolCount, 3)
    assert.equal(mcp.trading, false)
  })
})

test('get_accounts_overview：按币种汇总现金与市值，错误账户单列', async () => {
  await withGateway({
    plugins: { native: [{ id: 'demo-bank' }] },
    accounts: [demoAccount(), { id: 'missing', connector: 'no-such-broker', label: 'X', transport: 'native', source: {} }],
    fx: { CNY: 1 },
  }, async ({ gateway }) => {
    const overview = await gateway.dispatch('get_accounts_overview', {})
    assert.equal(overview.baseCurrency, 'CNY')
    // demo-bank: 10×1600 + 200×11 = 18200 持仓，现金 25000
    assert.deepEqual(overview.cashByCurrency, { CNY: 25000 })
    assert.equal(overview.valueByCurrency.CNY.amount, 43200)
    assert.equal(overview.totalValue, 43200)
    assert.equal(overview.errors.length, 1)
    assert.equal(overview.errors[0].code, 'unknown-connector')
    assert.equal(overview.accounts.length, 2)
  })
})

test('get_positions：跨账户合并 + connector/currency 过滤', async () => {
  await withGateway({
    plugins: { native: [{ id: 'demo-bank' }] },
    accounts: [
      demoAccount('demo-1'),
      { id: 'demo-2', connector: 'demo-bank', label: 'Demo 账户 2', transport: 'native', source: { brokerAccountId: 'fixture-2' } },
    ],
    fx: { CNY: 1 },
  }, async ({ gateway }) => {
    const result = await gateway.dispatch('get_positions', {})
    const moutai = result.positions.find((row) => row.symbol === '600519')
    assert.equal(moutai.qty, 20, '两个账户合并成一行')
    assert.equal(moutai.accounts.length, 2)
    assert.equal(moutai.marketValue, 32000)
    assert.equal(result.positions.some((row) => row.assetClass === 'cash'), false, '默认不含现金')

    const filtered = await gateway.dispatch('get_positions', { connector: 'demo-bank', currency: 'CNY', includeCash: true })
    assert.equal(filtered.positions.some((row) => row.assetClass === 'cash'), true)

    const none = await gateway.dispatch('get_positions', { currency: 'USD' })
    assert.deepEqual(none.positions, [])
  })
})

test('透传：<plugin>__<tool> 出现在 tools/list 并可调用，结果原样返回', async () => {
  await withGateway({
    plugins: { mcp: [{ id: 'fixture-mcp' }] },
  }, async ({ gateway }) => {
    const tools = await gateway.tools()
    const names = tools.map((tool) => tool.name)
    assert.ok(names.includes('fixture-mcp__get_balances'))
    assert.ok(names.includes('fixture-mcp__get_holdings'))

    const result = await gateway.dispatch('fixture-mcp__get_balances', { currency: 'HKD' })
    assert.equal(result.upstream, true)
    assert.equal(result.isError, false)
    assert.deepEqual(result.structuredContent.balances, [{ currency: 'HKD', cash: 8000 }])
  })
})

test('透传：停用的插件工具消失；调死掉的插件返回错误而不是崩溃', async () => {
  await withGateway({
    plugins: { mcp: [{ id: 'fixture-mcp' }] },
  }, async ({ gateway, registry }) => {
    await registry.setEnabled('fixture-mcp', false)
    const names = (await gateway.tools()).map((tool) => tool.name)
    assert.equal(names.some((name) => name.startsWith('fixture-mcp__')), false)
    await assert.rejects(() => gateway.dispatch('fixture-mcp__get_balances', {}), /已停用/)
    await registry.setEnabled('fixture-mcp', true)
    assert.ok((await gateway.tools()).map((t) => t.name).includes('fixture-mcp__get_balances'))
  })
})

test('请求记录：每次 tools/call 一行，透传调用也记录，凭据类参数被打码', async () => {
  await withGateway({
    plugins: { mcp: [{ id: 'fixture-mcp' }] },
  }, async ({ gateway, dataDir }) => {
    const logFile = join(dataDir, 'mcp-requests.jsonl')
    await gateway.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_plugins', arguments: {} } })
    await gateway.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fixture-mcp__get_balances', arguments: { currency: 'USD', apiKey: 'super-secret-value' } } })
    await gateway.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_positions', arguments: {} } })
    await gateway.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'no-such-tool', arguments: {} } })

    assert.ok(existsSync(logFile), '应写请求记录')
    const rows = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(rows.length, 4)
    assert.deepEqual(rows.map((row) => row.tool), ['list_plugins', 'fixture-mcp__get_balances', 'get_positions', 'no-such-tool'])
    assert.equal(rows[1].ok, true)
    assert.equal(rows[1].params.apiKey, '***', '凭据类参数必须打码')
    assert.ok(!JSON.stringify(rows).includes('super-secret-value'))
    assert.equal(rows[3].ok, false)
    assert.equal(typeof rows[0].durationMs, 'number')
  })
})

test('jsonrpc 形状：initialize / tools/list / tools/call 仍是标准响应', async () => {
  await withGateway({}, async ({ gateway }) => {
    const init = await gateway.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    assert.equal(init.result.serverInfo.name, 'open-broker')
    const list = await gateway.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.ok(Array.isArray(list.result.tools))
    const call = await gateway.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_connectors', arguments: {} } })
    assert.equal(call.result.isError, false)
    assert.ok(call.result.structuredContent.connectors.length >= 8)
    // 通知不回包
    assert.equal(await gateway.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
  })
})

test('参数边界：source 里的凭据类字段被拒绝；未知工具报错', async () => {
  await withGateway({}, async ({ gateway }) => {
    const rejected = await gateway.handleMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'fetch_snapshot', arguments: { connector: 'futu', source: { brokerAccountId: '123', accessToken: 'nope' } } },
    })
    assert.equal(rejected.result.isError, true)
    assert.match(rejected.result.content[0].text, /环境变量/)
    assert.ok(!JSON.stringify(rejected).includes('nope'))

    const unknown = await gateway.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope', arguments: {} } })
    assert.equal(unknown.result.isError, true)
    assert.match(unknown.result.content[0].text, /未知工具/)
  })
})

test('每一家内置连接器仍能通过网关解析到 transport 与函数', async () => {
  await withGateway({}, async ({ gateway }) => {
    for (const id of gateway.connectorIds()) {
      const connector = gateway.getConnector(id)
      assert.ok(connector, `缺少连接器 ${id}`)
      assert.ok(connector.transports[connector.defaultTransport], `${id} 的默认 transport 未声明`)
    }
  })
})

test('list_plugins 带 pin：内置是 builtin、目录插件是就地加载', async () => {
  await withGateway({ plugins: { native: [{ id: 'demo-bank' }] } }, async ({ gateway }) => {
    const { plugins } = await gateway.dispatch('list_plugins', {})
    const futu = plugins.find((plugin) => plugin.id === 'futu')
    assert.equal(futu.pin.type, 'builtin')
    assert.equal(futu.pin.updateable, false)
    const demo = plugins.find((plugin) => plugin.id === 'demo-bank')
    assert.equal(demo.pin.text, '就地加载')
    assert.equal(demo.pin.updateable, false)
  })
})

test('tools/list 反映当前注册表：热重载后新插件的连接器与工具立刻出现', async () => {
  await withGateway({}, async ({ gateway, registry, dataDir }) => {
    const before = (await gateway.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools.map((tool) => tool.name)
    assert.equal(before.includes('fetch_snapshot'), true)

    // 模拟插件目录里出现一个新原生插件（与 watcher 走同一个入口）
    const pluginsDir = registry.pluginsDir
    writeNativePlugin(pluginsDir, { id: 'late-bank', name: 'Late Bank' })
    await registry.applyFileChanges([join(pluginsDir, 'late-bank', 'plugin.json')])

    const after = (await gateway.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools
    const ids = after.find((tool) => tool.name === 'list_accounts').inputSchema.properties.connector.enum
    assert.ok(ids.includes('late-bank'), 'tools/list 必须按当前注册表生成：' + ids.join(','))
    const call = await gateway.handleMessage({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'list_accounts', arguments: { connector: 'late-bank' } },
    })
    assert.equal(call.result.isError, false, JSON.stringify(call.result))
    assert.equal(call.result.structuredContent.accounts[0].id, 'fixture-account')
  })
})
