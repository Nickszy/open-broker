// Shared allowlist for the non-secret `source` configuration of a connector.
// Credentials never travel through tool arguments or config files: every field
// listed here is public plumbing (hosts, ports, endpoint URLs, query ids,
// environment selectors). Anything else is rejected before it reaches an adapter.

export const SOURCE_ALLOWLIST = Object.freeze([
  'host', 'port', 'tls', 'gatewayUrl', 'mcpEndpoint', 'queryId', 'trustLocalGateway',
  'tradeEnvironment', 'tradeMarket', 'currency', 'thsBookType', 'portfolioId', 'brokerAccountId',
])

const ALLOWED = new Set(SOURCE_ALLOWLIST)

/** True when `key` may appear in a connector `source` object. */
export function isSourceField(key) {
  return ALLOWED.has(String(key))
}

/**
 * Throw when `obj` carries a key outside `allowed`. `what` names the object in
 * the message so callers keep their existing wording.
 */
export function assertOnlyKeys(obj, allowed, what) {
  for (const key of Object.keys(obj || {})) {
    if (!allowed.has(key)) {
      throw Object.assign(
        new Error(`${what} 不支持字段 ${key}：凭据只能通过环境变量传入（见 README 的环境变量清单），工具参数只接受非秘密配置`),
        { code: 'bad-arguments' },
      )
    }
  }
}

/** Same check for a connector `source` object. */
export function assertOnlySourceKeys(source, what = 'source') {
  assertOnlyKeys(source, ALLOWED, what)
}
