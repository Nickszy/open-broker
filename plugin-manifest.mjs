// plugin.json validation. A manifest is the only contract a third-party plugin
// signs: it names the plugin, says whether it is a native module or an MCP
// passthrough, and never carries a credential value (only env var names).
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const PLUGIN_TYPES = Object.freeze(['native', 'mcp'])
const ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const ID_MAX = 40
// A plugin can rename its upstream tools; names are namespaced by us anyway.
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,120}$/

export class PluginError extends Error {
  constructor(code, message, { pluginId = null } = {}) {
    super(message)
    this.name = 'PluginError'
    this.code = code
    // When the id is readable even though the rest of the manifest is broken,
    // carry it: the UI should name the real plugin, not "unresolved-<path>".
    if (pluginId) this.pluginId = pluginId
  }
}

const fail = (code, message, pluginId = null) => { throw new PluginError(code, message, { pluginId }) }
const str = (value, max = 400) => (typeof value === 'string' ? value.trim().slice(0, max) : '')

/**
 * Read plugin.json (or a package.json `openbroker` field) from a directory.
 * Returns { manifest, dir, manifestPath } or throws PluginError.
 */
export function readPluginManifest(dir) {
  const root = resolve(dir)
  const manifestPath = join(root, 'plugin.json')
  if (existsSync(manifestPath)) {
    let raw
    try { raw = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch (error) {
      fail('bad-manifest', `${manifestPath} 不是合法 JSON：${String(error?.message || error).slice(0, 160)}`)
    }
    return { manifest: normalizeManifest(raw, { dir: root }), dir: root, manifestPath }
  }
  const pkgPath = join(root, 'package.json')
  if (!existsSync(pkgPath)) fail('no-manifest', `${root} 下没有 plugin.json 或 package.json`)
  let pkg
  try { pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) } catch (error) {
    fail('bad-manifest', `${pkgPath} 不是合法 JSON：${String(error?.message || error).slice(0, 160)}`)
  }
  const declared = pkg && pkg.openbroker
  if (!declared) {
    // Package with no openbroker block: treat its default entry as a native plugin.
    const entry = typeof pkg.main === 'string' && pkg.main.trim() ? pkg.main.trim() : './index.mjs'
    return {
      manifest: normalizeManifest({ id: pkg.name, name: pkg.name, version: pkg.version, description: pkg.description, type: 'native', entry }, { dir: root }),
      dir: root,
      manifestPath: pkgPath,
    }
  }
  // The package's own fields fill the gaps; the openbroker block wins on
  // conflict. `name` doubles as the plugin id unless the block says otherwise.
  const block = typeof declared === 'string' ? { type: 'native', entry: declared } : declared
  const raw = {
    id: pkg.name,
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    license: pkg.license,
    homepage: typeof pkg.homepage === 'string' ? pkg.homepage : undefined,
    ...(block && typeof block === 'object' ? block : {}),
  }
  return { manifest: normalizeManifest(raw, { dir: root }), dir: root, manifestPath: pkgPath }
}

/** Validate + fill defaults. `dir` is the plugin root used to resolve `entry`. */
export function normalizeManifest(raw, { dir }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('bad-manifest', 'plugin.json 必须是对象')
  const root = resolve(dir)
  const id = str(raw.id)
  if (!id) fail('bad-manifest', 'plugin.json 缺少 id')
  if (!ID_PATTERN.test(id) || id.length > ID_MAX) fail('bad-id', `插件 id "${id}" 无效：需小写字母开头，仅含 a-z0-9-，最长 ${ID_MAX} 字符`)
  const bad = (message) => fail('bad-manifest', message, id)
  const type = str(raw.type)
  if (!PLUGIN_TYPES.includes(type)) throw new PluginError('bad-type', `插件 ${id} 的 type 必须是 native 或 mcp`, { pluginId: id })
  const manifest = {
    id,
    name: str(raw.name) || id,
    version: str(raw.version, 40) || '0.0.0',
    description: str(raw.description, 600),
    type,
    trading: raw.trading === true,
    homepage: str(raw.homepage, 300),
    license: str(raw.license, 60),
    ...(raw.secrets && typeof raw.secrets === 'object' && !Array.isArray(raw.secrets)
      ? { secrets: normalizeSecrets(id, raw.secrets) }
      : {}),
    ...(raw.tools && typeof raw.tools === 'object' ? { tools: normalizeToolFilter(id, raw.tools) } : {}),
  }
  if (type === 'native') {
    const entry = str(raw.entry)
    if (!entry) bad(`native 插件 ${id} 缺少 entry`)
    manifest.entry = safeJoin(root, entry, `插件 ${id} 的 entry`)
  } else {
    const url = str(raw.url, 2000)
    const command = str(raw.command, 400)
    if (!url && !command) bad(`mcp 插件 ${id} 需要 command（stdio）或 url（远程）`)
    if (url && command) bad(`mcp 插件 ${id} 只能声明 command 或 url 之一`)
    if (url) {
      let parsed
      try { parsed = new URL(url) } catch { bad(`mcp 插件 ${id} 的 url 无效`) }
      if (!['http:', 'https:'].includes(parsed.protocol)) bad(`mcp 插件 ${id} 的 url 必须是 http(s)`)
      if (parsed.username || parsed.password) bad(`mcp 插件 ${id} 的 url 不能内嵌凭据，请用 env/headers`)
      manifest.url = parsed.href
    } else {
      manifest.command = command
      manifest.args = Array.isArray(raw.args) ? raw.args.map((a) => String(a).slice(0, 500)) : []
      if (raw.cwd) manifest.cwd = safeJoin(root, str(raw.cwd), `插件 ${id} 的 cwd`)
    }
    manifest.env = normalizeEnv(id, raw.env)
    manifest.headers = normalizeHeaders(id, raw.headers)
    manifest.passEnv = Array.isArray(raw.passEnv) ? raw.passEnv.map((k) => String(k)).filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) : []
  }
  return manifest
}

function normalizeSecrets(id, raw) {
  const bad = (message) => fail('bad-manifest', message, id)
  const out = {}
  for (const [field, envName] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) bad(`插件 ${id} 的 secrets 字段名 ${field} 无效`)
    if (typeof envName !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName.trim())) {
      bad(`插件 ${id} 的 secrets.${field} 必须是一个环境变量名（不填值）`)
    }
    out[field] = envName.trim()
  }
  return out
}

function normalizeToolFilter(id, raw) {
  const bad = (message) => fail('bad-manifest', message, id)
  const out = {}
  for (const key of ['allow', 'deny']) {
    if (raw[key] === undefined) continue
    if (!Array.isArray(raw[key])) bad(`插件 ${id} 的 tools.${key} 必须是数组`)
    out[key] = raw[key].map((name) => {
      const value = String(name || '').trim()
      if (!TOOL_NAME_PATTERN.test(value)) bad(`插件 ${id} 的 tools.${key} 含无效工具名 ${value}`)
      return value
    })
  }
  return out
}

// env values may reference the host environment as ${VAR}; the manifest itself
// stays free of secrets and safe to commit.
function normalizeEnv(id, raw) {
  const bad = (message) => fail('bad-manifest', message, id)
  if (!raw) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) bad(`插件 ${id} 的 env 必须是对象`)
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) bad(`插件 ${id} 的 env 变量名 ${key} 无效`)
    out[key] = String(value ?? '').slice(0, 4000)
  }
  return out
}

function normalizeHeaders(id, raw) {
  const bad = (message) => fail('bad-manifest', message, id)
  if (!raw) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) bad(`插件 ${id} 的 headers 必须是对象`)
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(key)) bad(`插件 ${id} 的 header 名 ${key} 无效`)
    out[key] = String(value ?? '').slice(0, 4000)
  }
  return out
}

/** Join a manifest-relative path and refuse anything escaping the plugin root. */
export function safeJoin(root, value, what) {
  const target = isAbsolute(value) ? resolve(value) : resolve(root, value)
  const rel = relative(root, target)
  if (rel.startsWith('..') || (rel && rel.split(sep)[0] === '..')) fail('bad-manifest', `${what} 不能指向插件目录之外`)
  return target
}

/** Expand ${VAR} placeholders from a source environment object. */
export function expandEnv(value, env = process.env) {
  return String(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => String(env[name] ?? ''))
}

export { ID_PATTERN as PLUGIN_ID_PATTERN, dirname }
