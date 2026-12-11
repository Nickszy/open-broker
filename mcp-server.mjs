#!/usr/bin/env node
// open-broker — 券商连接器 + 只读 MCP stdio server（独立运行，不依赖 dsh-wealth 界面/服务进程）。
//
// 工具面（全部只读，没有任何下单/交易能力）：
//  - 账本四工具 state / summary / analysis / digest：与 dsh-wealth 的 /mcp 完全一致的
//    名称与参数，直接读数据目录（DSH_PORTFOLIO_DIR，缺省同 dsh-wealth 约定）里的
//    ledger.json；本独立工程不含同步引擎，账本文件有多少新旧就读到多少。
//  - 连接器三工具 list_connectors / list_accounts / fetch_snapshot：经 connector-registry
//    直连各券商官方通道（原生 SDK / 官方 MCP / Flex / OpenAPI）列账户、取持仓快照。
//
// 凭据只走环境变量（见 SECRET_ENV 与 README）：工具参数只接受非秘密配置
// （host/port/端点/queryId/币种/市场等白名单字段），参数里出现任何其它键一律拒绝，
// 避免把令牌误传进工具参数。每次 tools/call 都写一行请求记录（mcp-requests.jsonl，
// 只记打码摘要，见 mcp-request-log.mjs）；写失败不影响工具调用。
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { CONNECTORS, CONNECTOR_IDS, TRANSPORT_TIMEOUT_MS } from './connector-registry.mjs'
import { normalizeSnapshot } from './snapshot-schema.mjs'
import { isAuthFailure } from './auth-errors.mjs'
import { validateCredentials } from './credentials.mjs'
import { toolsForScopes, runTool } from './mcp-ledger.mjs'
import { appendMcpRequest, summarizeResult } from './mcp-request-log.mjs'
import { DATA_DIR } from './store.mjs'

const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return '0.0.0' }
})()
const DEFAULT_PROTOCOL = '2025-06-18'
const timeoutKindOf = (connectorId, transportId) => (connectorId === 'ib' && transportId === 'flex' ? 'flex' : transportId === 'mcp' ? 'mcp' : 'native')
const truncate = (text, max) => { const s = String(text); return s.length > max ? s.slice(0, max) + '…' : s }

// 凭据环境变量映射：{ connectorId: { 凭据字段: 环境变量名 } }。字段名与 dsh-wealth
// credentials.mjs 的 FIELDS 一致；值只从进程环境读，绝不从工具参数读。
export const SECRET_ENV = Object.freeze({
  ths: Object.freeze({ cookie: 'THS_COOKIE', accessToken: 'THS_ACCESS_TOKEN', refreshToken: 'THS_REFRESH_TOKEN', clientId: 'THS_CLIENT_ID' }),
  futu: Object.freeze({ websocketKey: 'FUTU_WEBSOCKET_KEY', mcpToken: 'FUTU_MCP_TOKEN', refreshToken: 'FUTU_REFRESH_TOKEN', clientId: 'FUTU_CLIENT_ID' }),
  longbridge: Object.freeze({ appKey: 'LONGBRIDGE_APP_KEY', appSecret: 'LONGBRIDGE_APP_SECRET', accessToken: 'LONGBRIDGE_ACCESS_TOKEN', mcpToken: 'LONGBRIDGE_MCP_TOKEN' }),
  qieman: Object.freeze({ apiKey: 'QIEMAN_API_KEY', bearerToken: 'QIEMAN_BEARER_TOKEN', refreshToken: 'QIEMAN_REFRESH_TOKEN', clientId: 'QIEMAN_CLIENT_ID' }),
  tiger: Object.freeze({ accessToken: 'TIGER_ACCESS_TOKEN', refreshToken: 'TIGER_REFRESH_TOKEN', clientId: 'TIGER_CLIENT_ID' }),
  fosun: Object.freeze({ apiKey: 'FOSUN_API_KEY', privateKey: 'FOSUN_PRIVATE_KEY', serverPublicKey: 'FOSUN_SERVER_PUBLIC_KEY' }),
  ib: Object.freeze({ flexToken: 'IB_FLEX_TOKEN' }),
  schwab: Object.freeze({ appKey: 'SCHWAB_APP_KEY', appSecret: 'SCHWAB_APP_SECRET', accessToken: 'SCHWAB_ACCESS_TOKEN', refreshToken: 'SCHWAB_REFRESH_TOKEN', clientId: 'SCHWAB_CLIENT_ID', authGrantedAt: 'SCHWAB_AUTH_GRANTED_AT', accessExpiresAt: 'SCHWAB_ACCESS_EXPIRES_AT' }),
})

// source 白名单：只允许非秘密配置字段。任何凭据类字段名都不在表内，传入即拒绝。
const SOURCE_ALLOWLIST = new Set([
  'host', 'port', 'tls', 'gatewayUrl', 'mcpEndpoint', 'queryId', 'trustLocalGateway',
  'tradeEnvironment', 'tradeMarket', 'currency', 'thsBookType', 'portfolioId', 'brokerAccountId',
])

function secretsFor(connectorId, env = process.env) {
  const table = SECRET_ENV[connectorId] || {}
  const raw = {}
  for (const [field, envName] of Object.entries(table)) {
    const value = String(env[envName] || '').trim()
    if (value) raw[field] = value
  }
  if (!Object.keys(raw).length) return {}
  // 与 dsh-wealth 同一校验：字段白名单 + 长度上限，坏值在发请求前拦下。
  return validateCredentials(connectorId, raw)
}

function assertOnlyKeys(obj, allowed, what) {
  for (const key of Object.keys(obj || {})) {
    if (!allowed.has(key)) {
      throw Object.assign(
        new Error(`${what} 不支持字段 ${key}：凭据只能通过环境变量传入（见 README 的环境变量清单），工具参数只接受非秘密配置`),
        { code: 'bad-arguments' },
      )
    }
  }
}

function resolveTransport(entry, transportArg) {
  if (transportArg && !entry.transports[transportArg]) {
    throw Object.assign(new Error(`connector ${entry.id} 不支持 transport ${transportArg}（支持：${Object.keys(entry.transports).join('/')}）`), { code: 'bad-arguments' })
  }
  return transportArg || entry.defaultTransport
}

// 非秘密配置默认值：与 connector-registry 各连接器的 authConfig 缺省口径一致。
function applySourceDefaults(connectorId, transportId, source) {
  const out = { ...source }
  if (connectorId === 'futu' && transportId === 'native') {
    out.host ||= '127.0.0.1'; if (out.port == null) out.port = 33333
    out.tradeEnvironment ||= 'REAL'; out.tradeMarket ||= 'HK'; out.currency ||= 'HKD'
  }
  if (connectorId === 'fosun') out.gatewayUrl ||= 'https://openapi.fosunxcz.com'
  if (connectorId === 'ib' && transportId === 'native') out.gatewayUrl ||= 'https://localhost:5000/v1/api'
  if (connectorId === 'ib' && transportId === 'flex' && out.queryId == null && process.env.IB_FLEX_QUERY_ID) {
    out.queryId = Number(process.env.IB_FLEX_QUERY_ID)
  }
  if (connectorId === 'schwab') out.currency ||= 'USD'
  return out
}

async function withTimeout(ms, fn) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Broker request timed out')), ms)
  try { return await fn(controller.signal) } finally { clearTimeout(timer) }
}

async function callBrokerTool(kind, args) {
  const connectorId = String(args?.connector || '')
  const entry = CONNECTORS[connectorId]
  if (!entry) throw Object.assign(new Error(`未知 connector: ${connectorId || '(空)'}（支持：${CONNECTOR_IDS.join('/')}）`), { code: 'unknown-connector' })
  assertOnlyKeys(args, new Set(['connector', 'transport', 'source']), '工具参数')
  assertOnlyKeys(args.source || {}, SOURCE_ALLOWLIST, 'source')
  const transportId = resolveTransport(entry, args.transport ? String(args.transport) : null)
  const transport = entry.transports[transportId]
  const fn = kind === 'list' ? transport.listAccounts : transport.fetchSnapshot
  if (typeof fn !== 'function') throw Object.assign(new Error(`${connectorId}/${transportId} 不支持 ${kind === 'list' ? 'list_accounts' : 'fetch_snapshot'}`), { code: 'unsupported-operation' })
  const source = applySourceDefaults(connectorId, transportId, args.source || {})
  const secrets = secretsFor(connectorId)
  const budget = TRANSPORT_TIMEOUT_MS[timeoutKindOf(connectorId, transportId)][kind === 'list' ? 'list' : 'sync']
  const raw = await withTimeout(budget, (signal) => fn(source, secrets, signal))
  return kind === 'list' ? raw : normalizeSnapshot(raw)
}

const BROKER_TOOLS = [
  {
    name: 'list_connectors',
    description: '列出支持的券商连接器及其接入方式（transport）。只读，不需要任何凭据。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_accounts',
    description: '用环境变量里的凭据列出该券商账户（不返回任何凭据）。connector 必填；transport 缺省用该券商默认接入方式；source 只接受非秘密配置（host/port/gatewayUrl/mcpEndpoint/queryId 等）。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        connector: { type: 'string', enum: CONNECTOR_IDS, description: '券商连接器 id' },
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
        connector: { type: 'string', enum: CONNECTOR_IDS, description: '券商连接器 id' },
        transport: { type: 'string', description: '接入方式：native / mcp / flex（缺省用该券商默认）' },
        source: { type: 'object', description: '账户非秘密配置，如 { brokerAccountId, tradeEnvironment, tradeMarket, currency, queryId, portfolioId, thsBookType }', additionalProperties: true },
      },
      required: ['connector', 'source'],
      additionalProperties: false,
    },
  },
]

const LEDGER_TOOL_NAMES = new Set(toolsForScopes(null).map((t) => t.name))
export const ALL_TOOLS = [...toolsForScopes(null), ...BROKER_TOOLS]

async function dispatchTool(name, args) {
  if (name === 'list_connectors') {
    assertOnlyKeys(args || {}, new Set(), '工具参数')
    return {
      connectors: Object.values(CONNECTORS).map((e) => ({
        id: e.id, label: e.label, name: e.name, description: e.description,
        defaultTransport: e.defaultTransport, transports: Object.keys(e.transports),
      })),
    }
  }
  if (name === 'list_accounts') return callBrokerTool('list', args || {})
  if (name === 'fetch_snapshot') return callBrokerTool('snapshot', args || {})
  if (LEDGER_TOOL_NAMES.has(name)) return runTool(null, name, args || {}, null)
  throw Object.assign(new Error('未知工具: ' + name), { code: 'unknown-tool' })
}

function classifyError(error) {
  const message = truncate(String(error?.message || error), 500)
  const code = String(error?.code || (isAuthFailure(message) ? 'auth-failure' : 'broker-error'))
  return { code, message }
}

export async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
  }
  const { id, method, params } = msg
  const isNotification = id === undefined || id === null
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: (params && params.protocolVersion) || DEFAULT_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'open-broker', version: VERSION },
      },
    }
  }
  if (method === 'ping') return isNotification ? null : { jsonrpc: '2.0', id, result: {} }
  if (isNotification) return null // notifications/* 一律不回
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: ALL_TOOLS } }
  if (method === 'tools/call') {
    const name = params && params.name
    const args = (params && params.arguments) || {}
    const startedAt = Date.now()
    const logCall = (ok, errorCode, error, data) => {
      try { appendMcpRequest(DATA_DIR, { tool: String(name || ''), params: args, ok, errorCode, error, durationMs: Date.now() - startedAt, resultSummary: data ? summarizeResult(data) : null }) } catch { /* 记录失败不阻断响应 */ }
    }
    try {
      const data = await dispatchTool(String(name || ''), args)
      logCall(true, null, null, data)
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false } }
    } catch (error) {
      const { code, message } = classifyError(error)
      logCall(false, code, message)
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: message }], structuredContent: { error: { code, message } }, isError: true } }
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: '未知方法: ' + method } }
}

export async function runStdioServer({ input = process.stdin, output = process.stdout } = {}) {
  const rl = createInterface({ input, crlfDelay: Infinity })
  for await (const line of rl) {
    const text = line.trim()
    if (!text) continue
    let msg
    try { msg = JSON.parse(text) } catch { output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); continue }
    const response = await handleMessage(msg)
    if (response) output.write(JSON.stringify(response) + '\n')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runStdioServer().catch((error) => { process.stderr.write('open-broker mcp-server failed: ' + String(error?.message || error) + '\n'); process.exitCode = 1 })
}
