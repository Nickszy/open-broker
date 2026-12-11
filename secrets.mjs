// Credentials live in the process environment only — never in tool arguments,
// never in openbroker.config.json, never in a plugin manifest.
//
// SECRET_ENV maps { connectorId: { credentialField: ENV_VAR } } for the built-in
// connectors. Third-party native plugins declare their own mapping in
// plugin.json under `secrets` (see docs/PLUGINS.md); those values are read the
// same way and validated for shape, not for a fixed field list.
import { validateCredentials } from './credentials.mjs'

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

const MAX_SECRET_LENGTH = 64000

/**
 * Read a connector's credentials from `env`.
 * Built-in connectors go through validateCredentials (fixed field list + length
 * cap). Third-party plugins pass the mapping declared in their manifest; values
 * are trimmed and length-capped but the field list is the plugin's own.
 * Returns {} when nothing is configured — callers decide whether that is fatal.
 */
export function secretsFor(connectorId, env = process.env, mapping = null) {
  const table = mapping || SECRET_ENV[connectorId] || {}
  const raw = {}
  for (const [field, envName] of Object.entries(table)) {
    if (!envName || typeof envName !== 'string') continue
    const value = String(env[envName] || '').trim()
    if (value) raw[field] = value
  }
  if (!Object.keys(raw).length) return {}
  if (!mapping && SECRET_ENV[connectorId]) return validateCredentials(connectorId, raw)
  const out = {}
  for (const [field, value] of Object.entries(raw)) {
    if (typeof value !== 'string' || value.length > MAX_SECRET_LENGTH) {
      throw Object.assign(new Error(`插件凭据字段 ${field} 格式无效`), { code: 'bad-credentials' })
    }
    const trimmed = value.trim()
    if (trimmed) out[field] = trimmed
  }
  return out
}
