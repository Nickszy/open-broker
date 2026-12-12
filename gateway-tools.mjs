// The unified tool surface exposed to agents.
//
// Existing names and parameters are untouched (state / summary / analysis /
// digest / list_connectors / list_accounts / fetch_snapshot). This module adds
// the aggregation + plugin tools on top:
//   list_plugins, get_accounts_overview, get_positions,
//   refresh_accounts (explicit, read-only refresh), and `<plugin>__<tool>`
//   passthrough tools.
//
// Trading is deliberately absent: `trading: true` in a manifest is a declaration
// for the roadmap, and no tool here can place an order (see docs/TRADING.md).
import { CONNECTORS, TRANSPORT_TIMEOUT_MS } from './connector-registry.mjs'
import { normalizeSnapshot } from './snapshot-schema.mjs'
import { isAuthFailure } from './auth-errors.mjs'
import { toolsForScopes, runTool } from './mcp-ledger.mjs'
import { appendMcpRequest, summarizeResult } from './mcp-request-log.mjs'
import { secretsFor } from './secrets.mjs'
import { SOURCE_ALLOWLIST, assertOnlyKeys, assertOnlySourceKeys } from './source-fields.mjs'
import { applySourceDefaults, resolveTransport, timeoutKindOf } from './source-defaults.mjs'
import {
  fetchAccounts, buildOverview, mergePositions, cashByCurrency, valueByCurrency, convertTotals,
} from './portfolio.mjs'
import { NAMESPACE_SEPARATOR } from './plugin-registry.mjs'

const LEDGER_TOOL_NAMES = new Set(toolsForScopes(null).map((tool) => tool.name))
const truncate = (text, max) => { const s = String(text); return s.length > max ? s.slice(0, max) + '…' : s }

const EMPTY_SCHEMA = { type: 'object', properties: {}, additionalProperties: false }

function brokerTools(connectorIds) {
  return [
    {
      name: 'list_connectors',
      description: '列出已启用的券商连接器及其接入方式（transport）。只读，不需要任何凭据。',
      inputSchema: EMPTY_SCHEMA,
    },
    {
      name: 'list_accounts',
      description: '用环境变量里的凭据列出该券商账户（不返回任何凭据）。connector 必填；transport 缺省用该券商默认接入方式；source 只接受非秘密配置（host/port/gatewayUrl/mcpEndpoint/queryId 等）。只读。',
      inputSchema: {
        type: 'object',
        properties: {
          connector: { type: 'string', enum: connectorIds, description: '券商连接器 id' },
          transport: { type: 'string', description: '接入方式：native / mcp / flex（缺省用该券商默认）' },
          source: { type: 'object', description: '非秘密配置，如 { host, port, gatewayUrl, mcpEndpoint, queryId, currency }', additionalProperties: false },
        },
        required: ['connector'],
        additionalProperties: false,
      },
    },
    {
      name: 'fetch_snapshot',
      description: '取该券商账户的持仓快照（归一化 snapshot：holdings + warnings + queriedAt 等）。connector 必填；source 填该账户的非秘密配置（如 brokerAccountId / portfolioId / tradeEnvironment / tradeMarket / currency / queryId），凭据一律走环境变量。只读，无下单能力。',
      inputSchema: {
        type: 'object',
        properties: {
          connector: { type: 'string', enum: connectorIds, description: '券商连接器 id' },
          transport: { type: 'string', description: '接入方式：native / mcp / flex（缺省用该券商默认）' },
          source: { type: 'object', description: '账户非秘密配置，如 { brokerAccountId, tradeEnvironment, tradeMarket, currency, queryId, portfolioId, thsBookType }', additionalProperties: true },
        },
        required: ['connector', 'source'],
        additionalProperties: false,
      },
    },
  ]
}

export const AGGREGATE_TOOLS = Object.freeze([
  {
    name: 'list_plugins',
    description: '插件清单：id、类型（native 连接器 / mcp 透传 / 内置）、来源、启停、健康状态与最近错误。只读。',
    inputSchema: EMPTY_SCHEMA,
  },
  {
    name: 'get_accounts_overview',
    description: '所有已启用连接器 × 已配置账户的余额概览：按币种汇总现金与市值，附错误清单。只读，不返回任何凭据。',
    inputSchema: {
      type: 'object',
      properties: {
        connector: { type: 'string', description: '只看某个连接器的账户（可选）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_positions',
    description: '跨账户合并持仓：同一代码在不同券商的持仓合并为一行，带所属账户标记。可按 connector / account / currency 过滤。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        connector: { type: 'string', description: '只看某个连接器的持仓（可选）' },
        account: { type: 'string', description: '只看某个账户 id（可选）' },
        currency: { type: 'string', description: '只看某个币种（可选，如 USD）' },
        includeCash: { type: 'boolean', description: '是否包含现金行，默认 false' },
      },
      additionalProperties: false,
    },
  },
])

const AGGREGATE_NAMES = new Set(AGGREGATE_TOOLS.map((tool) => tool.name))

async function withTimeout(ms, fn) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Broker request timed out')), ms)
  try { return await fn(controller.signal) } finally { clearTimeout(timer) }
}

/**
 * The gateway: one object that owns the plugin registry, the account config and
 * the tool dispatch. Both the stdio server and the hub call into this, so the
 * agent view and the UI can never drift apart.
 */
export class BrokerGateway {
  constructor({ registry, config, dataDir, env = process.env, logger = () => {} }) {
    this.registry = registry
    this.config = config || { accounts: [], baseCurrency: 'CNY', fx: {} }
    this.dataDir = dataDir
    this.env = env
    this.logger = logger
    this.cache = null // { at, accounts }
  }

  /** Reload the plugin registry (used after enable/disable/add). */
  async reloadPlugins() {
    await this.registry.load()
    this.config = this.registry.config
    return this
  }

  get connectors() {
    return this.registry.connectors()
  }

  getConnector(id) {
    return this.registry.getConnector(id)
  }

  connectorIds() {
    return this.registry.connectorIds()
  }

  /** Tool list for agents. Never contains a trading tool, whatever plugins declare. */
  async tools() {
    const ids = this.connectorIds()
    const upstream = await this.registry.listUpstreamTools()
    return [...toolsForScopes(null), ...brokerTools(ids), ...AGGREGATE_TOOLS, ...upstream]
  }

  // —— accounts ——

  accountsFor(connectorId = null) {
    const accounts = Array.isArray(this.config?.accounts) ? this.config.accounts : []
    return connectorId ? accounts.filter((a) => a.connector === connectorId) : accounts
  }

  /** Fetch configured accounts (cached briefly so the UI can poll cheaply). */
  async accounts({ connector = null, refresh = false, maxAgeMs = 15000 } = {}) {
    const now = Date.now()
    if (!refresh && this.cache && now - this.cache.at < maxAgeMs) {
      return connector ? this.cache.accounts.filter((a) => a.connector === connector) : this.cache.accounts
    }
    const accounts = await fetchAccounts({
      registry: this.registry,
      config: this.config,
      env: this.env,
      logger: this.logger,
    })
    this.cache = { at: Date.now(), accounts }
    return connector ? accounts.filter((a) => a.connector === connector) : accounts
  }

  overview(accounts, { fetchedAt = new Date().toISOString() } = {}) {
    return buildOverview({ accounts, config: this.config, fetchedAt })
  }

  // —— single-account broker calls (list_accounts / fetch_snapshot) ——

  async callBrokerTool(kind, args) {
    const connectorId = String(args?.connector || '')
    const entry = this.getConnector(connectorId)
    if (!entry) {
      throw Object.assign(
        new Error(`未知 connector: ${connectorId || '(空)'}（支持：${this.connectorIds().join('/')}）`),
        { code: 'unknown-connector' },
      )
    }
    assertOnlyKeys(args, new Set(['connector', 'transport', 'source']), '工具参数')
    assertOnlySourceKeys(args.source || {})
    const transportId = resolveTransport(entry, args.transport ? String(args.transport) : null)
    const transport = entry.transports[transportId]
    const fn = kind === 'list' ? transport.listAccounts : transport.fetchSnapshot
    if (typeof fn !== 'function') {
      throw Object.assign(
        new Error(`${connectorId}/${transportId} 不支持 ${kind === 'list' ? 'list_accounts' : 'fetch_snapshot'}`),
        { code: 'unsupported-operation' },
      )
    }
    const source = applySourceDefaults(connectorId, transportId, args.source || {}, this.env)
    const secrets = secretsFor(connectorId, this.env, entry.secretEnv || null)
    const budget = TRANSPORT_TIMEOUT_MS[timeoutKindOf(connectorId, transportId)][kind === 'list' ? 'list' : 'sync']
    const raw = await withTimeout(budget, (signal) => fn(source, secrets, signal))
    return kind === 'list' ? raw : normalizeSnapshot(raw)
  }

  // —— dispatch ——

  async dispatch(name, args = {}) {
    if (LEDGER_TOOL_NAMES.has(name)) return runTool(null, name, args || {}, null)
    if (name === 'list_connectors') {
      assertOnlyKeys(args || {}, new Set(), '工具参数')
      return {
        connectors: this.connectors.map((entry) => ({
          id: entry.id,
          label: entry.label,
          name: entry.name,
          description: entry.description,
          defaultTransport: entry.defaultTransport,
          transports: Object.keys(entry.transports),
        })),
        plugins: this.registry.list().map((p) => ({
          id: p.id, type: p.type, enabled: p.enabled, health: p.health.status,
        })),
      }
    }
    if (name === 'list_accounts') return this.callBrokerTool('list', args || {})
    if (name === 'fetch_snapshot') return this.callBrokerTool('snapshot', args || {})
    if (name === 'list_plugins') {
      assertOnlyKeys(args || {}, new Set(), '工具参数')
      return {
        plugins: this.registry.list().map((plugin) => ({
          id: plugin.id,
          name: plugin.name,
          version: plugin.version,
          description: plugin.description,
          type: plugin.type,
          origin: plugin.origin,
          source: plugin.source,
          enabled: plugin.enabled,
          health: plugin.health,
          trading: plugin.trading,
          // What the source is fixed to: newest installed version/commit, and
          // whether an explicit update could move it.
          ...(plugin.pin ? { pin: plugin.pin } : {}),
          ...(plugin.toolCount !== undefined ? { toolCount: plugin.toolCount } : {}),
          ...(plugin.loadError ? { loadError: plugin.loadError } : {}),
        })),
      }
    }
    if (name === 'get_accounts_overview') {
      assertOnlyKeys(args || {}, new Set(['connector']), '工具参数')
      const connector = args.connector ? String(args.connector) : null
      const accounts = await this.accounts({ connector })
      const overview = this.overview(accounts)
      return {
        baseCurrency: overview.baseCurrency,
        totalValue: overview.totalValue,
        totalComplete: overview.totalComplete,
        missingRates: overview.missingRates,
        valueByCurrency: overview.valueByCurrency,
        cashByCurrency: overview.cashByCurrency,
        accounts: accounts.map((account) => ({
          id: account.id,
          connector: account.connector,
          connectorName: account.connectorName,
          label: account.label,
          currency: account.currency,
          ok: account.ok,
          ...(account.ok ? { queriedAt: account.queriedAt, complete: account.complete } : { error: account.error }),
        })),
        errors: overview.errors,
        fetchedAt: overview.fetchedAt,
      }
    }
    if (name === 'get_positions') {
      assertOnlyKeys(args || {}, new Set(['connector', 'account', 'currency', 'includeCash']), '工具参数')
      const connector = args.connector ? String(args.connector) : null
      const accountFilter = args.account ? String(args.account) : null
      const currency = args.currency ? String(args.currency).toUpperCase() : null
      let accounts = await this.accounts({ connector })
      if (accountFilter) accounts = accounts.filter((a) => a.id === accountFilter)
      let positions = mergePositions(accounts, { includeCash: args.includeCash === true })
      if (currency) positions = positions.filter((row) => row.currency === currency)
      return {
        positions: positions.map((row) => ({
          symbol: row.symbol,
          name: row.name,
          market: row.market,
          assetClass: row.assetClass,
          currency: row.currency,
          qty: row.qty,
          price: row.price,
          marketValue: row.marketValue,
          priced: row.priced,
          accounts: row.accounts,
        })),
        valueByCurrency: valueByCurrency(accounts),
        cashByCurrency: cashByCurrency(accounts),
        conversion: convertTotals(valueByCurrency(accounts), {
          baseCurrency: this.config.baseCurrency || 'CNY',
          fx: this.config.fx || {},
        }),
        errors: accounts.filter((a) => !a.ok).map((a) => ({
          account: a.id, connector: a.connector, code: a.error?.code, message: a.error?.message,
        })),
      }
    }
    if (name.includes(NAMESPACE_SEPARATOR)) {
      const result = await this.registry.callUpstreamTool(name, args || {})
      return normalizeUpstreamResult(result)
    }
    throw Object.assign(new Error('未知工具: ' + name), { code: 'unknown-tool' })
  }

  /**
   * Handle one JSON-RPC message (stdio protocol). Requests are logged to
   * mcp-requests.jsonl exactly like before: one line per tools/call, masked.
   */
  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const { id, method, params } = msg
    const isNotification = id === undefined || id === null
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'open-broker', version: this.version || '0.0.0' },
        },
      }
    }
    if (method === 'ping') return isNotification ? null : { jsonrpc: '2.0', id, result: {} }
    if (isNotification) return null
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: await this.tools() } }
    if (method === 'tools/call') {
      const name = params && params.name
      const args = (params && params.arguments) || {}
      const startedAt = Date.now()
      const logCall = (ok, errorCode, error, data) => {
        try {
          appendMcpRequest(this.dataDir, {
            tool: String(name || ''),
            params: args,
            ok,
            errorCode,
            error,
            durationMs: Date.now() - startedAt,
            resultSummary: data ? summarizeResult(data) : null,
          })
        } catch { /* logging never breaks a tool call */ }
      }
      try {
        const data = await this.dispatch(String(name || ''), args)
        logCall(true, null, null, data)
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false },
        }
      } catch (error) {
        const message = truncate(String(error?.message || error), 500)
        const code = String(error?.code || (isAuthFailure(message) ? 'auth-failure' : 'broker-error'))
        logCall(false, code, message)
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: message }], structuredContent: { error: { code, message } }, isError: true },
        }
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: '未知方法: ' + method } }
  }
}

/** Upstream MCP results come back as content blocks; keep them verbatim. */
function normalizeUpstreamResult(result) {
  const content = Array.isArray(result?.content) ? result.content : null
  const isError = result?.isError === true
  if (content) {
    return {
      ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
      content,
      isError,
      upstream: true,
    }
  }
  return { content: [{ type: 'text', text: JSON.stringify(result ?? null) }], isError, upstream: true }
}

export { AGGREGATE_NAMES, LEDGER_TOOL_NAMES, SOURCE_ALLOWLIST, CONNECTORS }
