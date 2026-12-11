// Per-connector defaults for the non-secret `source` object.
//
// These mirror the defaults each connector's authConfig/sourceFields already
// apply, but live in one place so the MCP tools, the hub and the tests all
// resolve an account the same way. Pure: no I/O, no environment reads except the
// explicit `env` argument (only the IB flex query id falls back to the env).
export function applySourceDefaults(connectorId, transportId, source = {}, env = process.env) {
  const out = { ...source }
  if (connectorId === 'futu' && transportId === 'native') {
    out.host ||= '127.0.0.1'
    if (out.port == null) out.port = 33333
    out.tradeEnvironment ||= 'REAL'
    out.tradeMarket ||= 'HK'
    out.currency ||= 'HKD'
  }
  if (connectorId === 'fosun') out.gatewayUrl ||= 'https://openapi.fosunxcz.com'
  if (connectorId === 'ib' && transportId === 'native') out.gatewayUrl ||= 'https://localhost:5000/v1/api'
  if (connectorId === 'ib' && transportId === 'flex' && out.queryId == null && env.IB_FLEX_QUERY_ID) {
    out.queryId = Number(env.IB_FLEX_QUERY_ID)
  }
  if (connectorId === 'schwab') out.currency ||= 'USD'
  return out
}

/** Pick the transport for a request: explicit when supported, else the default. */
export function resolveTransport(connector, transportArg) {
  if (transportArg && !connector.transports[transportArg]) {
    throw Object.assign(
      new Error(`connector ${connector.id} 不支持 transport ${transportArg}（支持：${Object.keys(connector.transports).join('/')}）`),
      { code: 'bad-arguments' },
    )
  }
  return transportArg || connector.defaultTransport
}

/** The list/mutation timeout bucket a transport belongs to. */
export function timeoutKindOf(connectorId, transportId) {
  if (connectorId === 'ib' && transportId === 'flex') return 'flex'
  return transportId === 'mcp' ? 'mcp' : 'native'
}
