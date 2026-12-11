// Plugin registry: discovers, loads and tracks the health of every connector
// provider behind one interface.
//
// Three discovery sources, all producing the same descriptor shape:
//  1. built-in plugins  — ./builtin-plugins/<id>/plugin.json (type: native).
//     They go through the same loader as third-party plugins, so the format is
//     proven by the connectors that ship with the repo. If a built-in manifest
//     ever fails to load, the registry falls back to the connector definition it
//     already knows and marks the plugin degraded — boot never loses a broker.
//  2. local directory   — OPENBROKER_PLUGINS_DIR (default ./plugins), one
//     subdirectory per plugin.
//  3. configured source — openbroker.config.json `plugins: [{ source, enabled }]`,
//     where source is an npm package name or an absolute/relative path.
//
// Two plugin types:
//  - native: entry default-exports a connector definition shaped like the
//    CONNECTORS entries in connector-registry.mjs ({ id, transports }).
//  - mcp:    a passthrough to an upstream MCP server (stdio command or url).
//    Its tools are exposed as `<pluginId>__<toolName>`.
//
// Failure isolation is the point of this file: a plugin that throws while
// importing, violates its manifest, or whose upstream dies is marked
// `status: 'error'` with the message kept in `health.lastError`. Nothing here
// throws into the gateway's boot path.
import { existsSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CONNECTORS, CONNECTOR_IDS } from './connector-registry.mjs'
import { readPluginManifest, PLUGIN_ID_PATTERN } from './plugin-manifest.mjs'
import { loadConfig, saveConfig } from './plugin-config.mjs'
import { createUpstreamClient } from './mcp-upstream.mjs'
import { DATA_DIR } from './store.mjs'

export const PLUGINS_DIR_ENV = 'OPENBROKER_PLUGINS_DIR'
export const DEFAULT_PLUGINS_DIR = './plugins'
export const NAMESPACE_SEPARATOR = '__'
export const BUILTIN_PLUGINS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'builtin-plugins')

const now = () => new Date().toISOString()
const errorText = (error) => String(error?.message || error || 'unknown error').slice(0, 600)

export const errorTextOf = errorText

function descriptorFor(id, { manifest, manifestPath, dir, origin }) {
  return {
    id,
    name: manifest?.name || CONNECTORS[id]?.name || id,
    version: manifest?.version || '0.0.0',
    description: manifest?.description || CONNECTORS[id]?.description || '',
    type: manifest?.type || 'native',
    origin,
    source: origin === 'built-in' ? `builtin:${id}` : dir,
    manifestPath: manifestPath || null,
    manifest: manifest || null,
    enabled: true,
    definition: null,
    health: { status: 'unknown', lastError: null, lastErrorAt: null, checkedAt: null },
  }
}

/** Descriptor for a plugin that could not be read far enough to have a real id. */
function brokenDescriptor({ source, origin, error }) {
  const slug = String(source || 'unknown').replace(/[^A-Za-z0-9._-]+/g, '-').toLowerCase().slice(0, 60) || 'unknown'
  return {
    id: `unresolved-${slug}`,
    name: basename(String(source || 'plugin')),
    version: '0.0.0',
    description: '',
    type: 'unknown',
    origin,
    source: String(source),
    manifestPath: null,
    manifest: null,
    enabled: false,
    definition: null,
    loadError: errorText(error),
    health: { status: 'error', lastError: errorText(error), lastErrorAt: now(), checkedAt: now() },
  }
}

export class PluginRegistry {
  constructor({ dataDir = DATA_DIR, env = process.env, config = null, pluginsDir = null } = {}) {
    this.dataDir = dataDir
    this.env = env
    this.config = config || loadConfig(dataDir)
    this.pluginsDir = pluginsDir !== null
      ? pluginsDir
      : (String(env[PLUGINS_DIR_ENV] || '').trim() || DEFAULT_PLUGINS_DIR)
    this.state = new Map() // id -> descriptor (+ definition / runtime fields)
    this.upstream = new Map() // pluginId -> { client, tools }
    this.loading = null
    this.warnings = []
  }

  // —— discovery ——

  async load() {
    if (this.loading) return this.loading
    this.loading = (async () => {
      this.state.clear()
      this.warnings = []
      await this.closeUpstreams()

      for (const dir of this.builtinPluginDirs()) await this.loadBuiltin(dir)
      for (const dir of this.discoverDirectoryPlugins()) await this.loadFromDirectory(dir, 'directory')
      for (const row of this.config.plugins || []) await this.loadConfigured(row)

      // enable/disable state is applied only after every descriptor exists
      for (const row of this.config.plugins || []) {
        const hit = this.findByConfigRow(row)
        if (hit) this.applyEnabled(hit, row.enabled !== false)
      }

      // Upstream servers are probed lazily in the background: boot never waits
      // on a third-party process, and a dead one only costs its own tools.
      // The console calls waitForProbes() so its first paint shows real health
      // instead of "未探测" — the probe itself is still off the boot path.
      for (const row of this.state.values()) {
        if (row.type === 'mcp' && row.enabled !== false && !row.loadError && !row.health.checkedAt) {
          this.scheduleProbe(row.id)
        }
      }
      return this
    })()
    return this.loading
  }

  builtinPluginDirs() {
    if (!existsSync(BUILTIN_PLUGINS_DIR)) return []
    return readdirSync(BUILTIN_PLUGINS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => join(BUILTIN_PLUGINS_DIR, entry.name))
      .filter((dir) => existsSync(join(dir, 'plugin.json')))
  }

  /** Built-in plugins: load like any native plugin, fall back to the known definition. */
  async loadBuiltin(dir) {
    const fallbackId = basename(dir)
    const definition = CONNECTORS[fallbackId] || null
    try {
      const { manifest, manifestPath } = readPluginManifest(dir)
      const loaded = await this.importNative(manifest)
      this.state.set(manifest.id, {
        ...descriptorFor(manifest.id, { manifest, manifestPath, dir, origin: 'built-in' }),
        definition: loaded,
        health: { status: 'ok', lastError: null, lastErrorAt: null, checkedAt: now() },
      })
      return this.state.get(manifest.id)
    } catch (error) {
      if (!definition) {
        const row = brokenDescriptor({ source: `builtin:${fallbackId}`, origin: 'built-in', error })
        this.state.set(row.id, row)
        this.warnings.push(`内置插件加载失败（${fallbackId}）：${errorText(error)}`)
        return row
      }
      // Manifest or entry broken, but the connector itself is still importable.
      const row = {
        ...descriptorFor(fallbackId, { manifest: null, manifestPath: join(dir, 'plugin.json'), dir, origin: 'built-in' }),
        definition,
        health: { status: 'degraded', lastError: errorText(error), lastErrorAt: now(), checkedAt: now() },
      }
      this.state.set(fallbackId, row)
      this.warnings.push(`内置插件 ${fallbackId} 的 manifest 无效，已回退到内置定义：${errorText(error)}`)
      return row
    }
  }

  discoverDirectoryPlugins() {
    const configured = String(this.pluginsDir || '').trim()
    if (!configured) return []
    const root = isAbsolute(configured) ? configured : resolve(configured)
    if (!existsSync(root) || !statSync(root).isDirectory()) return []
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map((entry) => join(root, entry.name))
      .filter((dir) => existsSync(join(dir, 'plugin.json')) || existsSync(join(dir, 'package.json')))
  }

  async loadConfigured(row) {
    const source = String(row?.source || '').trim()
    if (!source || source.startsWith('builtin:')) return null
    const target = this.resolveSource(source)
    if (!target) {
      this.warnings.push(`插件来源不存在：${source}`)
      const broken = brokenDescriptor({ source, origin: 'config', error: `插件来源不存在：${source}` })
      this.state.set(broken.id, broken)
      return broken
    }
    return this.loadFromDirectory(target.dir, 'config', { configuredSource: source })
  }

  /** Map a configured source (package name or path) to a plugin directory. */
  resolveSource(source) {
    const value = String(source || '').trim()
    if (!value) return null
    const looksLikePath = isAbsolute(value) || value.startsWith('./') || value.startsWith('../') || /^[A-Za-z]:[\\/]/.test(value)
    if (looksLikePath) {
      const target = isAbsolute(value) ? value : resolve(value)
      if (!existsSync(target)) return null
      return statSync(target).isDirectory() ? { kind: 'directory', dir: target } : { kind: 'file', dir: dirname(target) }
    }
    const searchRoots = [
      this.dataDir,
      process.cwd(),
      dirname(fileURLToPath(import.meta.url)),
    ]
    for (const base of searchRoots) {
      try {
        const requireFrom = createRequire(join(base, 'noop.js'))
        const resolved = requireFrom.resolve(value)
        return { kind: 'file', dir: dirname(resolved) }
      } catch { /* try next root */ }
      // Packages that only export an `openbroker` field (no main/exports
      // resolvable by Node) are still plugin roots: look for the directory.
      const candidate = join(base, 'node_modules', ...String(value).split('/'))
      if (existsSync(join(candidate, 'plugin.json')) || existsSync(join(candidate, 'package.json'))) {
        return { kind: 'directory', dir: candidate }
      }
    }
    return null
  }

  async loadFromDirectory(dir, origin, { configuredSource = null } = {}) {
    let parsed
    try {
      parsed = readPluginManifest(dir)
    } catch (error) {
      // A manifest that is readable JSON but fails validation can still name its
      // plugin; use that id so the UI shows "invalid-manifest" rather than a
      // path-derived placeholder.
      const namedId = error?.pluginId && PLUGIN_ID_PATTERN.test(error.pluginId) ? error.pluginId : null
      const row = namedId
        ? {
            ...brokenDescriptor({ source: configuredSource || dir, origin, error }),
            id: namedId,
            name: namedId,
          }
        : brokenDescriptor({ source: configuredSource || dir, origin, error })
      if (namedId) {
        this.state.set(namedId, row)
        this.warnings.push(`插件加载失败（${namedId}）：${errorText(error)}`)
        return row
      }
      this.state.set(row.id, row)
      this.warnings.push(`插件加载失败（${dir}）：${errorText(error)}`)
      return row
    }
    const { manifest, manifestPath } = parsed
    if (this.state.has(manifest.id)) {
      // A plugin may never shadow a built-in connector or another plugin: ids
      // are the namespace prefix for passthrough tools.
      this.warnings.push(`插件 id 冲突，已跳过：${manifest.id}（${dir}）`)
      return this.state.get(manifest.id)
    }
    const row = descriptorFor(manifest.id, { manifest, manifestPath, dir, origin })
    this.state.set(manifest.id, row)
    if (manifest.type === 'native') {
      try {
        row.definition = await this.importNative(manifest)
        row.health = { status: 'ok', lastError: null, lastErrorAt: null, checkedAt: now() }
      } catch (error) {
        row.loadError = errorText(error)
        row.enabled = false
        row.health = { status: 'error', lastError: errorText(error), lastErrorAt: now(), checkedAt: now() }
        this.warnings.push(`插件加载失败（${manifest.id}）：${errorText(error)}`)
      }
    }
    return row
  }

  /** Import a native plugin entry and validate the connector definition it exports. */
  async importNative(manifest) {
    let module
    try {
      module = await import(pathToFileURL(manifest.entry).href)
    } catch (error) {
      throw new Error(`无法加载 entry（${manifest.entry}）：${errorText(error)}`)
    }
    const exported = module?.default ?? module?.connector
    const definition = typeof exported === 'function' ? await exported() : exported
    return validateConnectorDefinition(manifest.id, definition)
  }

  // —— queries ——

  list() {
    return [...this.state.values()].map((row) => this.describe(row))
  }

  describe(row) {
    const enabled = row.enabled !== false
    const health = row.health || {}
    // A plugin that failed to load is reported as `error`, not `disabled`: the
    // switch being off is a consequence, the failure is what the user must see.
    const status = row.loadError ? 'error' : enabled ? (health.status || 'unknown') : 'disabled'
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      description: row.description,
      type: row.type,
      origin: row.origin,
      source: row.source,
      enabled,
      health: {
        status,
        lastError: health.lastError || row.loadError || null,
        lastErrorAt: health.lastErrorAt || null,
        checkedAt: health.checkedAt || null,
      },
      trading: row.manifest?.trading === true,
      toolCount: row.type === 'mcp' ? (this.upstream.get(row.id)?.tools || []).length : undefined,
      connectorCount: row.type === 'native' && row.definition ? Object.keys(row.definition.transports || {}).length : undefined,
      loadError: row.loadError || null,
    }
  }

  get(id) {
    const row = this.state.get(id)
    return row ? this.describe(row) : null
  }

  findByConfigRow(row) {
    if (!row) return null
    if (row.id && this.state.has(row.id)) return this.state.get(row.id)
    for (const candidate of this.state.values()) {
      if (candidate.source === row.source) return candidate
    }
    return null
  }

  /** Connector definitions currently available to the MCP tools and the hub. */
  connectors() {
    const out = []
    for (const row of this.state.values()) {
      if (row.type !== 'native' || row.enabled === false || !row.definition) continue
      out.push(row.definition)
    }
    return out
  }

  connectorIds() {
    return this.connectors().map((definition) => definition.id)
  }

  getConnector(id) {
    const row = this.state.get(id)
    if (!row || row.type !== 'native' || row.enabled === false) return null
    return row.definition || null
  }

  isEnabled(id) {
    const row = this.state.get(id)
    return !!row && row.enabled !== false
  }

  // —— health ——

  markHealth(id, status, error = null) {
    const row = this.state.get(id)
    if (!row) return
    const stamp = now()
    row.health = {
      status,
      lastError: error ? errorText(error) : null,
      lastErrorAt: error ? stamp : row.health?.lastErrorAt || null,
      checkedAt: stamp,
    }
  }

  /**
   * Wait for scheduled probes to settle (bounded). The hub uses this so the
   * first render of the connectors page shows real health; it never blocks the
   * MCP server, which stays on the lazy path.
   */
  async waitForProbes({ timeoutMs = 8000 } = {}) {
    if (!this.pendingProbes?.size) return
    const pending = Promise.allSettled([...this.pendingProbes])
    const timer = new Promise((resolve) => { setTimeout(resolve, timeoutMs).unref?.() })
    await Promise.race([pending, timer])
  }

  /** Probe in the background and remember the promise so close() can await it. */
  scheduleProbe(id) {
    if (!this.pendingProbes) this.pendingProbes = new Set()
    const task = this.probe(id).catch(() => false).finally(() => this.pendingProbes.delete(task))
    this.pendingProbes.add(task)
    return task
  }

  async probe(id) {
    try {
      await this.upstreamFor(id)
      return true
    } catch (error) {
      this.markHealth(id, 'error', error)
      return false
    }
  }

  // —— upstream MCP passthrough ——

  async upstreamFor(id) {
    const row = this.state.get(id)
    if (!row) throw Object.assign(new Error(`未知插件：${id}`), { code: 'unknown-plugin' })
    if (row.enabled === false) throw Object.assign(new Error(`插件 ${id} 已停用`), { code: 'plugin-disabled' })
    if (row.type !== 'mcp') throw Object.assign(new Error(`插件 ${id} 不是 MCP 透传插件`), { code: 'unsupported-operation' })
    const cached = this.upstream.get(id)
    if (cached) return cached
    // Single-flight: two concurrent callers must share one process. Without this
    // the second client is overwritten in the map and its child is orphaned.
    if (!this.connecting) this.connecting = new Map()
    const inflight = this.connecting.get(id)
    if (inflight) return inflight
    const task = (async () => {
      const client = createUpstreamClient(row.manifest, { env: this.env })
      try {
        const tools = await client.listTools()
        const entry = { client, tools: this.filterTools(row, tools) }
        this.upstream.set(id, entry)
        this.markHealth(id, 'ok')
        return entry
      } catch (error) {
        try { await client.close() } catch { /* best effort */ }
        throw error
      }
    })().finally(() => this.connecting.delete(id))
    this.connecting.set(id, task)
    return task
  }

  filterTools(row, tools) {
    const filter = row.manifest?.tools || {}
    const allow = new Set(filter.allow || [])
    const deny = new Set(filter.deny || [])
    return tools.filter((tool) => {
      const name = String(tool.name)
      if (allow.size && !allow.has(name)) return false
      return !deny.has(name)
    })
  }

  /** Namespaced tools from every enabled passthrough plugin. */
  async listUpstreamTools() {
    const tools = []
    for (const row of this.state.values()) {
      if (row.type !== 'mcp' || row.enabled === false) continue
      let entry
      try {
        entry = await this.upstreamFor(row.id)
      } catch (error) {
        this.markHealth(row.id, 'error', error)
        continue // a dead upstream removes only its own tools
      }
      for (const tool of entry.tools) {
        tools.push({
          ...tool,
          name: `${row.id}${NAMESPACE_SEPARATOR}${tool.name}`,
          description: `[${row.name}] ${String(tool.description || tool.name)}`.slice(0, 1200),
          inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} },
        })
      }
    }
    return tools
  }

  /** Split `plugin__tool`, verify it is advertised, and forward the call. */
  async callUpstreamTool(fullName, args) {
    const name = String(fullName)
    const index = name.indexOf(NAMESPACE_SEPARATOR)
    if (index <= 0) throw Object.assign(new Error(`不是透传工具名：${name}`), { code: 'unknown-tool' })
    const id = name.slice(0, index)
    const toolName = name.slice(index + NAMESPACE_SEPARATOR.length)
    const row = this.state.get(id)
    if (!row || row.type !== 'mcp') throw Object.assign(new Error(`未知透传插件：${id}`), { code: 'unknown-tool' })
    try {
      const entry = await this.upstreamFor(id)
      if (!entry.tools.some((tool) => tool.name === toolName)) {
        throw Object.assign(new Error(`插件 ${id} 没有工具 ${toolName}`), { code: 'unknown-tool' })
      }
      const result = await entry.client.callTool(toolName, args || {})
      this.markHealth(id, 'ok')
      return result
    } catch (error) {
      this.markHealth(id, 'error', error)
      throw error
    }
  }

  async closeUpstream(id) {
    const entry = this.upstream.get(id)
    if (!entry) return
    this.upstream.delete(id)
    try { await entry.client.close() } catch { /* best effort */ }
  }

  async closeUpstreams() {
    if (this.pendingProbes?.size) {
      await Promise.allSettled([...this.pendingProbes])
    }
    for (const id of [...this.upstream.keys()]) await this.closeUpstream(id)
  }

  // —— mutation (persisted in openbroker.config.json) ——

  applyEnabled(row, enabled) {
    row.enabled = enabled !== false
    if (!row.enabled) {
      row.health = { ...row.health, status: 'disabled', checkedAt: now() }
      this.closeUpstream(row.id)
      return
    }
    if (row.health.status === 'disabled') {
      row.health = {
        status: row.type === 'mcp' ? 'unknown' : (row.loadError ? 'error' : 'ok'),
        lastError: row.loadError || null,
        lastErrorAt: row.loadError ? now() : null,
        checkedAt: now(),
      }
    }
    if (row.type === 'mcp' && !row.loadError) this.scheduleProbe(row.id)
  }

  persist() {
    saveConfig(this.config, this.dataDir)
    return this.config
  }

  configEntryFor(row) {
    const list = this.config.plugins || (this.config.plugins = [])
    let entry = list.find((p) => p.id === row.id || p.source === row.source)
    if (!entry) {
      entry = { id: row.id, source: row.source, enabled: row.enabled !== false }
      list.push(entry)
    }
    return entry
  }

  async setEnabled(id, enabled) {
    const row = this.state.get(id)
    if (!row) throw Object.assign(new Error(`未知插件：${id}`), { code: 'unknown-plugin' })
    this.applyEnabled(row, enabled !== false)
    const entry = this.configEntryFor(row)
    entry.enabled = row.enabled
    // A plugin that failed to load is only persisted as "disabled" once it has a
    // real id; otherwise the broken row would pin the config to an unknown name.
    this.persist()
    return this.describe(row)
  }

  /** Add a plugin by npm package name or path and load it immediately. */
  async addPlugin(source) {
    const value = String(source || '').trim()
    if (!value) throw Object.assign(new Error('请填写 npm 包名或本地路径'), { code: 'bad-request' })
    const target = this.resolveSource(value)
    if (!target) throw Object.assign(new Error(`找不到插件来源：${value}`), { code: 'not-found' })
    const before = new Set(this.state.keys())
    const row = await this.loadFromDirectory(target.dir, 'config', { configuredSource: value })
    if (!row) throw Object.assign(new Error(`插件未加载：${value}`), { code: 'bad-request' })
    if (before.has(row.id)) throw Object.assign(new Error(`插件 ${row.id} 已存在`), { code: 'conflict' })
    const list = this.config.plugins || (this.config.plugins = [])
    if (!list.some((p) => p.source === value || p.id === row.id)) list.push({ id: row.id, source: value, enabled: true })
    this.persist()
    if (row.loadError) throw Object.assign(new Error(row.loadError), { code: 'bad-plugin' })
    if (row.type === 'mcp') this.scheduleProbe(row.id)
    return this.describe(row)
  }

  /** Remove a configured plugin entirely (built-ins can be disabled, not removed). */
  async removePlugin(id) {
    const row = this.state.get(id)
    if (!row) throw Object.assign(new Error(`未知插件：${id}`), { code: 'unknown-plugin' })
    if (row.origin === 'built-in') throw Object.assign(new Error('内置插件不可卸载，可以停用'), { code: 'bad-request' })
    this.config.plugins = (this.config.plugins || []).filter((p) => p.id !== id && p.source !== row.source)
    this.persist()
    await this.closeUpstream(id)
    this.state.delete(id)
    return { removed: id }
  }
}

/** Validate the shape a native plugin exports; throws with a readable message. */
export function validateConnectorDefinition(manifestId, definition) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new Error(`插件 ${manifestId} 的 entry 必须导出一个连接器定义对象（default export）`)
  }
  const id = String(definition.id || '')
  if (!id) throw new Error(`插件 ${manifestId} 的连接器定义缺少 id`)
  if (!PLUGIN_ID_PATTERN.test(id)) throw new Error(`插件 ${manifestId} 的连接器 id "${id}" 无效`)
  if (id !== manifestId) throw new Error(`插件 ${manifestId} 的连接器 id "${id}" 与 manifest 不一致`)
  if (!definition.transports || typeof definition.transports !== 'object') {
    throw new Error(`插件 ${manifestId} 的连接器定义缺少 transports`)
  }
  const transports = Object.keys(definition.transports)
  if (!transports.length) throw new Error(`插件 ${manifestId} 没有声明任何 transport`)
  for (const name of transports) {
    const transport = definition.transports[name]
    if (!transport || typeof transport !== 'object') throw new Error(`插件 ${manifestId} 的 transport ${name} 无效`)
    if (typeof transport.listAccounts !== 'function' && typeof transport.fetchSnapshot !== 'function') {
      throw new Error(`插件 ${manifestId} 的 transport ${name} 需要 listAccounts 或 fetchSnapshot`)
    }
  }
  const defaultTransport = String(definition.defaultTransport || transports[0])
  if (!transports.includes(defaultTransport)) {
    throw new Error(`插件 ${manifestId} 的 defaultTransport ${defaultTransport} 未在 transports 中声明`)
  }
  return {
    ...definition,
    id,
    label: String(definition.label || definition.name || id),
    name: String(definition.name || definition.label || id),
    description: String(definition.description || ''),
    defaultTransport,
  }
}

/** Load a registry with the default discovery sources. */
export async function loadPlugins(options = {}) {
  const registry = new PluginRegistry(options)
  await registry.load()
  return registry
}

export { CONNECTOR_IDS }
