// openbroker.config.json — the single user-facing config file, kept inside the
// data directory (never in the repo).
//
// Shape:
// {
//   "plugins":  [{ "source": "./my-broker", "enabled": true, "id": "my-broker" }],
//   "accounts": [{ "id": "acc-1", "connector": "futu", "transport": "native",
//                  "label": "富途 · 港股", "source": { "brokerAccountId": "..." } }],
//   "fx":       { "USD": 7.1, "HKD": 0.91 },
//   "baseCurrency": "CNY"
// }
//
// Only non-secret values belong here: `source` goes through the same allowlist
// the MCP tools use, credentials are read from the environment.
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, chmodSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DATA_DIR } from './store.mjs'
import { isSourceField } from './source-fields.mjs'

export const CONFIG_FILE = 'openbroker.config.json'
export const CONFIG_PATH = join(DATA_DIR, CONFIG_FILE)

const EMPTY = () => ({ version: 1, baseCurrency: 'CNY', fx: {}, plugins: [], accounts: [] })

/** Resolve the config path (takes the data dir as an argument for tests). */
export function configPath(dir = DATA_DIR) {
  return join(dir, CONFIG_FILE)
}

/** Load and normalise the config. A broken file never throws: it warns and starts clean. */
export function loadConfig(dir = DATA_DIR) {
  const file = configPath(dir)
  if (!existsSync(file)) return EMPTY()
  let raw
  try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch (error) {
    return { ...EMPTY(), warning: `配置文件无法解析（已按空配置启动）：${String(error?.message || error).slice(0, 200)}` }
  }
  return normalizeConfig(raw)
}

/** Pure normaliser: drops malformed rows instead of failing the whole gateway. */
export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const plugins = []
  for (const row of Array.isArray(input.plugins) ? input.plugins : []) {
    if (!row || typeof row !== 'object') continue
    const source = String(row.source || '').trim()
    if (!source) continue
    plugins.push({
      source,
      enabled: row.enabled !== false,
      ...(row.id ? { id: String(row.id) } : {}),
    })
  }
  const accounts = []
  for (const row of Array.isArray(input.accounts) ? input.accounts : []) {
    if (!row || typeof row !== 'object') continue
    const connector = String(row.connector || '').trim()
    if (!connector) continue
    const source = {}
    for (const [key, value] of Object.entries(row.source && typeof row.source === 'object' ? row.source : {})) {
      if (isSourceField(key)) source[key] = value
    }
    accounts.push({
      id: String(row.id || `${connector}:${accounts.length + 1}`),
      connector,
      ...(row.transport ? { transport: String(row.transport) } : {}),
      ...(row.label ? { label: String(row.label) } : {}),
      source,
    })
  }
  const fx = {}
  for (const [code, rate] of Object.entries(input.fx && typeof input.fx === 'object' ? input.fx : {})) {
    const n = Number(rate)
    if (/^[A-Z]{3}$/.test(code) && Number.isFinite(n) && n > 0) fx[code] = n
  }
  const baseCurrency = /^[A-Z]{3}$/.test(String(input.baseCurrency || '')) ? String(input.baseCurrency) : 'CNY'
  return { version: 1, baseCurrency, fx, plugins, accounts }
}

/** Atomic write. Returns the path written. */
export function saveConfig(config, dir = DATA_DIR) {
  const file = configPath(dir)
  const value = normalizeConfig(config)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, file)
  try { chmodSync(file, 0o600) } catch { /* Windows */ }
  return file
}

/**
 * Upsert a plugin entry by id/source and persist. Returns the updated config.
 * A toggle for a plugin that has no entry yet (e.g. a built-in connector or a
 * directory plugin) creates one, so enable/disable state has exactly one home.
 */
export function setPluginEnabled(config, { id, source, enabled }, dir = DATA_DIR) {
  const next = normalizeConfig(config)
  const key = id || source
  let hit = next.plugins.find((row) => (id && row.id === id) || (source && row.source === source))
  if (!hit && source) {
    hit = { source, enabled, ...(id ? { id } : {}) }
    next.plugins.push(hit)
  } else if (hit) {
    hit.enabled = enabled !== false
    if (id && !hit.id) hit.id = id
  } else if (!key) {
    throw Object.assign(new Error('缺少插件 id 或 source'), { code: 'bad-request' })
  }
  saveConfig(next, dir)
  return next
}

/** Remove a plugin entry (used when an added package turns out to be unloadable). */
export function removePlugin(config, { id, source }, dir = DATA_DIR) {
  const next = normalizeConfig(config)
  next.plugins = next.plugins.filter((row) => !(id && row.id === id) && !(source && row.source === source))
  saveConfig(next, dir)
  return next
}

/** Resolve a user-supplied plugin source the way the loader will: path or package name. */
export function classifySource(source) {
  const value = String(source || '').trim()
  if (!value) return { kind: 'empty' }
  if (value.startsWith('builtin:')) return { kind: 'builtin', ref: value.slice(8) }
  if (value.startsWith('./') || value.startsWith('../') || value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) {
    return { kind: 'path', ref: resolve(value) }
  }
  return { kind: 'package', ref: value }
}
