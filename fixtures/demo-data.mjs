// Demo data for `npm run hub:demo` / OPENBROKER_DEMO=1.
//
// Everything here is fabricated: two brokers, eight positions, a few request
// log rows. The amounts are internally consistent — cash + market value per
// currency equals the currency subtotal, and the FX-converted total matches the
// configured rates — so the console can be inspected (and screenshotted)
// without a single real account.
import { join } from 'node:path'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { buildOverview } from '../portfolio.mjs'
import { NAMESPACE_SEPARATOR } from '../plugin-registry.mjs'

const FX = { USD: 7.1, HKD: 0.91, CNY: 1 }

// Two accounts, both CNY-based, holding USD and HKD legs. Value per currency is
// computed from these rows by buildOverview, so the totals always add up.
const ACCOUNTS = [
  {
    id: 'futu:demo-main',
    connector: 'futu',
    connectorName: '富途',
    label: '富途 · 港股与美股',
    transport: 'native',
    currency: 'HKD',
    ok: true,
    queriedAt: '2026-02-11T08:12:44.000Z',
    complete: true,
    warnings: [],
    sourceTotals: { currency: 'HKD', grossValue: 240880, netLiquidation: 306980 },
    holdings: [
      { symbol: '00700', name: '腾讯控股', market: 'HK', assetClass: 'stock', currency: 'HKD', qty: 200, avgCost: 322.4, manualPrice: 380.6 },
      { symbol: '09988', name: '阿里巴巴-W', market: 'HK', assetClass: 'stock', currency: 'HKD', qty: 400, avgCost: 92.1, manualPrice: 118.3 },
      { symbol: 'AAPL', name: 'Apple Inc.', market: 'US', assetClass: 'stock', currency: 'USD', qty: 30, avgCost: 168.2, manualPrice: 191.4 },
      { symbol: 'CASH:HKD', name: '港币现金', market: 'CASH', assetClass: 'cash', currency: 'HKD', qty: 66100, avgCost: 1, manualPrice: 1 },
      { symbol: 'CASH:USD', name: '美元现金', market: 'CASH', assetClass: 'cash', currency: 'USD', qty: 3820.5, avgCost: 1, manualPrice: 1 },
    ],
  },
  {
    id: 'longbridge:demo-lb',
    connector: 'longbridge',
    connectorName: '长桥',
    label: '长桥 · 美股',
    transport: 'native',
    currency: 'USD',
    ok: true,
    queriedAt: '2026-02-11T08:13:02.000Z',
    complete: true,
    warnings: [],
    sourceTotals: { currency: 'USD', grossValue: 41610, netLiquidation: 53880 },
    holdings: [
      { symbol: 'NVDA', name: 'NVIDIA Corp.', market: 'US', assetClass: 'stock', currency: 'USD', qty: 40, avgCost: 610.5, manualPrice: 742.8 },
      { symbol: 'MSFT', name: 'Microsoft Corp.', market: 'US', assetClass: 'stock', currency: 'USD', qty: 25, avgCost: 372.9, manualPrice: 418.6 },
      { symbol: 'VOO', name: 'Vanguard S&P 500 ETF', market: 'US', assetClass: 'etf', currency: 'USD', qty: 18, avgCost: 402.3, manualPrice: 471.5 },
      { symbol: 'CASH:USD', name: '美元现金', market: 'CASH', assetClass: 'cash', currency: 'USD', qty: 12270, avgCost: 1, manualPrice: 1 },
    ],
  },
]

const PLUGINS = [
  { id: 'futu', name: '富途', version: '1.0.0', description: '富途官方 OpenD 只读连接（本机运行并登录 OpenD），或富途官方 MCP 令牌通道。', type: 'native', origin: 'built-in', source: 'builtin:futu', enabled: true, health: { status: 'ok', lastError: null, lastErrorAt: null, checkedAt: '2026-02-11T08:13:02.000Z' }, trading: false, connectorCount: 2 },
  { id: 'longbridge', name: '长桥', version: '1.0.0', description: '长桥官方 Longport SDK（App Key / Secret / Access Token），或官方 MCP 单账户通道。', type: 'native', origin: 'built-in', source: 'builtin:longbridge', enabled: true, health: { status: 'ok', lastError: null, lastErrorAt: null, checkedAt: '2026-02-11T08:13:02.000Z' }, trading: false, connectorCount: 2 },
  { id: 'ib', name: 'Interactive Brokers', version: '1.0.0', description: 'IB 官方 Client Portal Gateway 会话，或 Flex Web Service 报表通道。', type: 'native', origin: 'built-in', source: 'builtin:ib', enabled: true, health: { status: 'error', lastError: 'Flex Token 已过期，请在 IBKR Portal 重新生成后填入 IB_FLEX_TOKEN', lastErrorAt: '2026-02-11T07:58:10.000Z', checkedAt: '2026-02-11T08:13:02.000Z' }, trading: false, connectorCount: 2 },
  { id: 'qieman', name: '且慢', version: '1.0.0', description: '盈米 / 且慢官方 MCP，用长期 API Key 读取基金持仓与收益。', type: 'native', origin: 'built-in', source: 'builtin:qieman', enabled: false, health: { status: 'disabled', lastError: null, lastErrorAt: null, checkedAt: '2026-02-10T21:04:00.000Z' }, trading: false, connectorCount: 1 },
  { id: 'demo-passthrough', name: 'Sample Broker MCP', version: '0.2.1', description: '示例 MCP 透传插件：把上游 MCP 的工具以 demo-passthrough__ 前缀并入统一工具表。', type: 'mcp', origin: 'config', source: './plugins/sample-broker', enabled: true, health: { status: 'ok', lastError: null, lastErrorAt: null, checkedAt: '2026-02-11T08:12:50.000Z' }, trading: false, toolCount: 3 },
  { id: 'shard-bank', name: 'Shard Bank', version: '0.0.9', description: '示例原生插件：第三方连接器，entry 导出与内置连接器一致的定义。', type: 'native', origin: 'directory', source: './plugins/shard-bank', enabled: true, health: { status: 'ok', lastError: null, lastErrorAt: null, checkedAt: '2026-02-11T08:12:51.000Z' }, trading: false, connectorCount: 1 },
  { id: 'legacy-tape', name: 'Legacy Tape', version: '0.0.3', description: '示例坏插件：manifest 校验失败时只把自己标为 error，不影响其它插件。', type: 'native', origin: 'directory', source: './plugins/legacy-tape', enabled: false, health: { status: 'error', lastError: 'native 插件 legacy-tape 缺少 entry', lastErrorAt: '2026-02-11T08:12:52.000Z', checkedAt: '2026-02-11T08:12:52.000Z' }, trading: false, loadError: 'native 插件 legacy-tape 缺少 entry' },
]

const TOOLS = [
  { name: 'state', description: '紧凑账本摘要：summary + holdings + accountsBrief + metrics。', label: '账本状态' },
  { name: 'summary', description: '按基准币种的持仓/资产汇总。', label: '资产汇总' },
  { name: 'analysis', description: '组合分析（TWR / XIRR / 回撤 / 资金流）。', label: '组合分析' },
  { name: 'digest', description: '每日摘要：净资产、近期账单、数据提醒。', label: '每日摘要' },
  { name: 'list_connectors', description: '列出已启用的券商连接器及接入方式。', label: '列连接器' },
  { name: 'list_accounts', description: '列出该券商账户（不返回任何凭据）。', label: '列账户' },
  { name: 'fetch_snapshot', description: '取账户持仓快照。', label: '取快照' },
  { name: 'list_plugins', description: '插件清单：类型、来源、启停、健康。', label: '列插件' },
  { name: 'get_accounts_overview', description: '所有启用连接器 × 账户的余额概览。', label: '账户概览' },
  { name: 'get_positions', description: '跨账户合并持仓，带所属账户标记。', label: '合并持仓' },
  { name: `${'demo-passthrough'}${NAMESPACE_SEPARATOR}get_balances`, description: '[Sample Broker MCP] 示例透传工具：账户余额。', label: 'Sample Broker MCP · get_balances' },
  { name: `${'demo-passthrough'}${NAMESPACE_SEPARATOR}get_holdings`, description: '[Sample Broker MCP] 示例透传工具：持仓。', label: 'Sample Broker MCP · get_holdings' },
]

const REQUESTS = [
  { at: '2026-02-11T08:13:02.412Z', tool: 'get_accounts_overview', params: {}, ok: true, errorCode: null, error: null, durationMs: 1842, result: { accounts: 2, bytes: 2140 } },
  { at: '2026-02-11T08:12:58.031Z', tool: 'get_positions', params: { currency: 'USD' }, ok: true, errorCode: null, error: null, durationMs: 1503, result: { holdings: 4, bytes: 1780 } },
  { at: '2026-02-11T08:12:44.190Z', tool: 'fetch_snapshot', params: { connector: 'futu', transport: 'native', source: { brokerAccountId: '***', tradeEnvironment: 'REAL', tradeMarket: 'HK', currency: 'HKD' } }, ok: true, errorCode: null, error: null, durationMs: 964, result: { holdings: 5, bytes: 1502 } },
  { at: '2026-02-11T08:12:20.882Z', tool: 'demo-passthrough__get_balances', params: { currency: 'USD' }, ok: true, errorCode: null, error: null, durationMs: 212, result: { bytes: 186 } },
  { at: '2026-02-11T07:58:10.554Z', tool: 'fetch_snapshot', params: { connector: 'ib', transport: 'flex', source: { queryId: 123456 } }, ok: false, errorCode: 'auth-failure', error: 'Flex Token 已过期，请在 IBKR Portal 重新生成后填入 IB_FLEX_TOKEN', durationMs: 1210, result: null },
  { at: '2026-02-11T07:41:33.077Z', tool: 'summary', params: {}, ok: true, errorCode: null, error: null, durationMs: 38, result: { summaryAccounts: 2, bytes: 544 } },
  { at: '2026-02-11T07:41:02.913Z', tool: 'state', params: { full: false }, ok: true, errorCode: null, error: null, durationMs: 41, result: { holdings: 9, accountsBrief: 2, bytes: 3104 } },
  { at: '2026-02-11T07:20:48.240Z', tool: 'list_plugins', params: {}, ok: true, errorCode: null, error: null, durationMs: 6, result: { bytes: 1420 } },
]

function demoRequestLog() {
  const dir = mkdtempSync(join(tmpdir(), 'open-broker-demo-'))
  mkdirSync(dir, { recursive: true })
  // Newest last, the way the real appender writes them.
  const lines = [...REQUESTS].reverse().map((row) => JSON.stringify(row)).join('\n') + '\n'
  writeFileSync(join(dir, 'mcp-requests.jsonl'), lines)
  return dir
}

export function createDemoData() {
  const config = { version: 1, baseCurrency: 'CNY', fx: FX, plugins: [], accounts: [] }
  const dataDir = demoRequestLog()
  const overview = buildOverview({ accounts: ACCOUNTS, config, fetchedAt: '2026-02-11T08:13:05.000Z' })
  const plugins = PLUGINS.map((plugin) => ({ ...plugin }))

  const registry = {
    list: () => plugins.map((plugin) => ({ ...plugin })),
    warnings: [],
    pluginsDir: './plugins',
    config: config,
    getConnector: () => null,
    connectorIds: () => [],
    connectors: () => [],
    listUpstreamTools: async () => [],
    callUpstreamTool: async () => { throw new Error('演示模式不转发上游调用') },
    closeUpstreams: async () => {},
    async setEnabled(id, enabled) {
      const hit = plugins.find((plugin) => plugin.id === id)
      if (!hit) throw Object.assign(new Error(`未知插件：${id}`), { code: 'unknown-plugin' })
      hit.enabled = enabled !== false
      hit.health = { ...hit.health, status: hit.enabled ? (hit.loadError ? 'error' : 'ok') : 'disabled' }
      return { ...hit }
    },
    async addPlugin(source) {
      const id = String(source).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 40) || 'added-plugin'
      if (plugins.some((plugin) => plugin.id === id)) throw Object.assign(new Error(`插件 ${id} 已存在`), { code: 'conflict' })
      const plugin = { id, name: String(source), version: '0.0.0', description: '演示模式新增的占位插件。', type: 'native', origin: 'config', source: String(source), enabled: true, health: { status: 'ok', lastError: null, lastErrorAt: null, checkedAt: new Date().toISOString() }, trading: false, connectorCount: 1 }
      plugins.push(plugin)
      return { ...plugin }
    },
    async removePlugin(id) {
      const index = plugins.findIndex((plugin) => plugin.id === id)
      if (index < 0) throw Object.assign(new Error(`未知插件：${id}`), { code: 'unknown-plugin' })
      plugins.splice(index, 1)
      return { removed: id }
    },
  }

  const gateway = {
    config,
    registry,
    version: '0.0.0-demo',
    async accounts() { return ACCOUNTS },
    overview() { return overview },
    async tools() {
      return TOOLS.map((tool) => ({ ...tool, inputSchema: { type: 'object', properties: {} } }))
    },
    async dispatch(name) {
      if (name === 'get_positions') {
        return {
          positions: overview.positions || [],
          valueByCurrency: overview.valueByCurrency,
          cashByCurrency: overview.cashByCurrency,
          conversion: { baseCurrency: overview.baseCurrency, total: overview.totalValue, byCurrency: overview.valueByCurrency, missingRates: [], complete: true },
          errors: overview.errors,
        }
      }
      throw Object.assign(new Error(`演示模式不支持工具：${name}`), { code: 'demo-mode' })
    },
  }

  return { gateway, registry, dataDir, demo: true, overview, accounts: ACCOUNTS }
}
