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
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PluginWatcher } from './plugin-watcher.mjs'
import { CONNECTORS, CONNECTOR_IDS } from './connector-registry.mjs'
import { readPluginManifest, PLUGIN_ID_PATTERN } from './plugin-manifest.mjs'
import { loadConfig, saveConfig } from './plugin-config.mjs'
import { createUpstreamClient } from './mcp-upstream.mjs'
import { DATA_DIR } from './store.mjs'
import { parsePluginSpec } from './plugin-spec.mjs'
import { installPluginSpec, describeResolved, isManagedInstall } from './plugin-installer.mjs'

export const PLUGINS_DIR_ENV = 'OPENBROKER_PLUGINS_DIR'
export const DEFAULT_PLUGINS_DIR = './plugins'
export const NAMESPACE_SEPARATOR = '__'
export const BUILTIN_PLUGINS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'builtin-plugins')

const now = () => new Date().toISOString()
const errorText = (error) => String(error?.message || error || 'unknown error').slice(0, 600)

export const errorTextOf = errorText

function descriptorFor(id, { manifest, manifestPath, dir, origin, configuredSource = null }) {
  return {
    id,
    name: manifest?.name || CONNECTORS[id]?.name || id,
    version: manifest?.version || '0.0.0',
    description: manifest?.description || CONNECTORS[id]?.description || '',
    type: manifest?.type || 'native',
    origin,
    // `source` is what the user wrote (or `builtin:<id>`); `dir` is where it
    // actually loads from, which for installed specs is a pinned copy.
    source: origin === 'built-in' ? `builtin:${id}` : (configuredSource || dir),
    resolved: origin === 'built-in' ? { type: 'builtin', id, pinned: true } : null,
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
  constructor({
    dataDir = DATA_DIR,
    env = process.env,
    config = null,
    pluginsDir = null,
    installer = null,
    hotReload = true,
    watchDebounceMs = 400,
    watchPollMs = 5000,
  } = {}) {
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
    // npm/git side effects are injectable so tests never touch a registry or a
    // remote: { npmResolve, npmInstall, git }.
    this.installer = installer || {}
    // Hot reload: opt-out for tests, debounce/poll tunable for the timing check.
    this.hotReload = hotReload !== false
    this.watchDebounceMs = watchDebounceMs
    this.watchPollMs = watchPollMs
    this.watcher = null
    this.revision = 0
    this.lastChange = null
  }

  // —— discovery ——

  async load() {
    // Concurrent callers share one load; once it settles the next call starts a
    // fresh one, so reloading after an install actually re-discovers.
    if (this.loading) return this.loading
    const task = this.loading = (async () => {
      this.state.clear()
      this.warnings = []
      await this.closeUpstreams()

      for (const dir of this.builtinPluginDirs()) await this.loadBuiltin(dir)
      for (const dir of this.discoverDirectoryPlugins()) await this.loadFromDirectory(dir, 'directory')
      for (const row of this.config.plugins || []) await this.loadConfigured(row)

      // enable/disable state is applied only after every descriptor exists
      for (const row of this.config.plugins || []) {
        const hit = this.findByConfigRow(row)
        if (!hit) continue
        this.applyEnabled(hit, row.enabled !== false)
        // The config row is the record of what the source currently points at;
        // the card shows it as "钉在 x.y.z" / "钉在 commit abc1234".
        if (row.resolved && !hit.resolved) hit.resolved = row.resolved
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
      // Every loaded plugin knows the directory it came from, so a file event
      // can be attributed to exactly one plugin later.
      for (const row of this.state.values()) {
        if (row.origin === 'built-in') continue
        if (row.manifestPath) row.watchDir = dirname(row.manifestPath)
      }
      if (this.hotReload) this.watchPlugins()
      return this
    })().finally(() => { if (this.loading === task) this.loading = null })
    return task
  }

  // —— hot reload ——

  /**
   * Start watching plugin directories. Idempotent: calling it after a reload
   * refreshes the watched set without restarting the debounce state.
   *
   * `hotReload: false` in the constructor disables this entirely (tests, and any
   * caller that wants a static registry).
   */
  watchPlugins() {
    if (!this.hotReload) return null
    const dirs = this.watchTargets().map((target) => target.dir)
    if (!this.watcher) {
      this.watcher = new PluginWatcher({
        dirs,
        debounceMs: this.watchDebounceMs,
        pollMs: this.watchPollMs,
        onChange: (paths) => this.applyFileChanges(paths),
        onError: (error) => {
          // A watcher failure is a degraded state, never a crash.
          this.warnings = [...(this.warnings || []).slice(-9), `插件目录监听异常（已退回轮询）：${errorText(error)}`]
        },
      }).start()
      this.touch('watch-start')
      return this.watcher
    }
    this.watcher.updateDirs(dirs)
    return this.watcher
  }

  stopWatching() {
    this.watcher?.stop()
    this.watcher = null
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
    const target = this.resolveConfigRow(row)
    if (!target) {
      this.warnings.push(`插件来源不存在：${source}`)
      const broken = brokenDescriptor({ source, origin: 'config', error: `插件来源不存在：${source}` })
      broken.resolved = row?.resolved || null
      this.state.set(broken.id, broken)
      return broken
    }
    const loaded = await this.loadFromDirectory(target.dir, 'config', { configuredSource: source })
    if (loaded && row?.resolved) loaded.resolved = row.resolved
    return loaded
  }

  /**
   * Map a configured source to a plugin directory already on disk.
   * Local paths resolve in place; a package name is only looked up in the
   * places a previous install could have put it (data dir first).
   */
  resolveSource(source) {
    const value = String(source || '').trim()
    if (!value) return null
    const looksLikePath = isAbsolute(value) || value.startsWith('./') || value.startsWith('../') || /^[A-Za-z]:[\\/]/.test(value)
    if (looksLikePath) {
      // Relative paths were written against the process cwd; keep that meaning.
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

  /** Where a config row's plugin lives, honouring the pinned install dir. */
  resolveConfigRow(row) {
    const pinnedDir = row?.resolved?.dir
    if (pinnedDir && existsSync(pinnedDir)) {
      return statSync(pinnedDir).isDirectory() ? { kind: 'directory', dir: pinnedDir } : { kind: 'file', dir: dirname(pinnedDir) }
    }
    return this.resolveSource(String(row?.source || '').trim())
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
    const row = descriptorFor(manifest.id, { manifest, manifestPath, dir, origin, configuredSource })
    // A directory plugin is loaded in place: that is its pin, and saying so on
    // the card is what stops "update" from looking like a missing feature.
    if (!row.resolved) row.resolved = { type: 'path', dir, pinned: true }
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
  async importNative(manifest, { cacheBust = null } = {}) {
    let module
    try {
      // A reload must re-evaluate the module: ESM caches by URL, so a unique
      // query is what makes a file edit visible without restarting the process.
      const href = pathToFileURL(manifest.entry).href + (cacheBust ? `?v=${cacheBust}` : '')
      module = await import(href)
    } catch (error) {
      throw new Error(`无法加载 entry（${manifest.entry}）：${errorText(error)}`)
    }
    const exported = module?.default ?? module?.connector
    const definition = typeof exported === 'function' ? await exported() : exported
    return validateConnectorDefinition(manifest.id, definition)
  }

  /** Bump the revision the hub polls, so a repaint happens exactly once per change. */
  touch(reason = null) {
    this.revision = (this.revision || 0) + 1
    this.lastChange = { at: now(), reason }
    return this.revision
  }

  /**
   * Reload one plugin from disk, leaving every other plugin untouched.
   *
   * Used by the file watcher: a manifest that no longer validates, or an entry
   * that throws, marks exactly this plugin `error` with the reason. Its tools
   * disappear from `tools/list` (no stale definition) and the rest keep working.
   */
  async reloadPlugin(id, { reason = 'file-change' } = {}) {
    const row = this.state.get(id)
    if (!row) return null
    if (row.origin === 'built-in') return this.describe(row) // repo files, not watched
    const dir = row.watchDir || row.dir || (row.manifestPath ? dirname(row.manifestPath) : null)
    if (!dir) return this.describe(row)
    row.dir = dir
    const wasEnabled = row.enabled !== false
    await this.closeUpstream(id)
    let parsed
    try {
      parsed = readPluginManifest(dir)
    } catch (error) {
      this.markReloadFailure(row, error)
      return this.describe(row)
    }
    const { manifest, manifestPath } = parsed
    if (manifest.id !== id) {
      // A rename is a different plugin; leave the old row erroring so the user
      // sees what happened instead of silently gaining a second id.
      this.markReloadFailure(row, new Error(`manifest 的 id 从 ${id} 变成了 ${manifest.id}，请重启或重新添加`))
      return this.describe(row)
    }
    let definition = null
    if (manifest.type === 'native') {
      try {
        definition = await this.importNative(manifest, { cacheBust: `${Date.now()}-${(this.revision || 0) + 1}` })
      } catch (error) {
        this.markReloadFailure(row, error)
        return this.describe(row)
      }
    } else {
      // An MCP plugin's own code lives upstream; nothing to import here.
      definition = null
    }
    const next = descriptorFor(id, { manifest, manifestPath, dir, origin: row.origin, configuredSource: row.source })
    next.resolved = row.resolved || next.resolved
    next.watchDir = dir
    next.definition = definition
    next.enabled = wasEnabled
    next.health = { status: manifest.type === 'native' ? 'ok' : 'unknown', lastError: null, lastErrorAt: null, checkedAt: now() }
    this.state.set(id, next)
    if (manifest.type === 'mcp' && next.enabled) this.scheduleProbe(id)
    this.touch(`${reason}:${id}`)
    return this.describe(next)
  }

  markReloadFailure(row, error) {
    const message = errorText(error)
    row.loadError = message
    row.definition = null
    row.health = { status: 'error', lastError: message, lastErrorAt: now(), checkedAt: now() }
    this.touch(`reload-failed:${row.id}`)
    // The warning list is what the hub renders above the grid. One line per
    // plugin, newest message wins: a plugin that keeps failing while being
    // edited must not fill the strip.
    const prefix = `插件 ${row.id} 重载失败：`
    const kept = (this.warnings || []).filter((line) => !line.startsWith(prefix))
    this.warnings = [...kept, `${prefix}${message}`].slice(-20)
  }

  /** Target of a file event: "<dir>/<plugin dir>" for a directory source. */
  watchTargets() {
    const targets = []
    const pluginsDir = String(this.pluginsDir || '').trim()
    if (pluginsDir) {
      const root = resolve(pluginsDir)
      if (existsSync(root)) targets.push({ dir: root, kind: 'directory-root' })
    }
    for (const row of this.state.values()) {
      if (row.origin === 'built-in') continue
      const dir = row.watchDir || row.dir || (row.manifestPath ? dirname(row.manifestPath) : null)
      if (!dir || !existsSync(dir)) continue
      if (targets.some((target) => target.dir === dir)) continue
      targets.push({ dir, kind: 'plugin', id: row.id })
    }
    return targets
  }

  /** Which plugin id owns a changed file, if any (longest directory match). */
  ownerOf(filePath) {
    const target = resolve(filePath)
    let best = null
    for (const row of this.state.values()) {
      const dir = row.watchDir || row.dir || (row.manifestPath ? dirname(row.manifestPath) : null)
      if (!dir) continue
      const root = resolve(dir)
      if (target === root || target.startsWith(root + sep)) {
        if (!best || root.length > best.root.length) best = { id: row.id, root }
      }
    }
    return best ? best.id : null
  }

  /**
   * Bring the registry in line with the filesystem after a change event.
   * `paths` are absolute file paths (already debounced by the watcher).
   */
  async applyFileChanges(paths, { reason = 'file-change' } = {}) {
    const ids = new Set()
    const newDirs = new Set()
    const pluginsDir = String(this.pluginsDir || '').trim()
    // Always resolve: a configured "C:/x/y" and a watcher event "C:\x\y\z" are
    // the same place, and a raw prefix compare would miss every event.
    const root = pluginsDir ? resolve(pluginsDir) : null
    for (const filePath of paths) {
      const owner = this.ownerOf(filePath)
      if (owner) { ids.add(owner); continue }
      if (!root) continue
      const target = resolve(filePath)
      if (!target.startsWith(root + sep)) continue
      // A new directory under the plugins root: first segment is the plugin dir.
      const relative = target.slice(root.length + 1).split(sep)
      const candidate = join(root, relative[0])
      if (!existsSync(candidate)) continue
      const known = [...this.state.values()].find((row) => resolve(row.dir || '') === resolve(candidate))
      if (known) ids.add(known.id)
      else newDirs.add(candidate)
    }
    const touched = []
    for (const id of ids) {
      const described = await this.reloadPlugin(id, { reason })
      if (described) touched.push(described)
    }
    for (const dir of newDirs) {
      if (!existsSync(join(dir, 'plugin.json')) && !existsSync(join(dir, 'package.json'))) continue
      const row = await this.loadFromDirectory(dir, 'directory')
      // New directories are enabled by default, same as directory discovery at boot.
      if (row) {
        row.watchDir = dir
        touched.push(this.describe(row))
      }
    }
    if (touched.length) this.touch(reason)
    return touched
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
    const pin = describeResolved(row.resolved)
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
      resolved: row.resolved || null,
      pin,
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

  /** Release watchers and child processes. Safe to call twice. */
  async close() {
    this.stopWatching()
    await this.closeUpstreams()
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

  /**
   * Add a plugin from one spec (`name`, `name@1.2.3`, `name@next`,
   * `github:owner/repo#ref`, a git URL, or a local path) and load it now.
   *
   * npm and git specs are installed into `<dataDir>/plugins/…` first; a local
   * path is loaded in place. `source` keeps exactly what the user typed and
   * `resolved` records what it points at (the pin shown in the UI).
   */
  async addPlugin(input, options = {}) {
    const raw = String(input || '').trim()
    if (!raw) throw Object.assign(new Error('请填写 npm 包名、github:owner/repo、git 地址或本地路径'), { code: 'bad-request' })
    let parsed
    try {
      parsed = parsePluginSpec(raw)
    } catch (error) {
      throw Object.assign(new Error(String(error?.message || error)), { code: 'bad-request' })
    }
    if (parsed.kind === 'builtin') throw Object.assign(new Error('内置插件随仓库发布，不需要安装'), { code: 'bad-request' })
    const sameSource = [...this.state.values()].find((candidate) => candidate.source === raw)

    // Install first, into a temp dir renamed into place; nothing is recorded in
    // the config until that succeeded, so a failed install leaves no half state.
    let installed
    try {
      installed = await installPluginSpec(raw, {
        dataDir: this.dataDir,
        env: this.env,
        spec: parsed,
        ...(this.installer || {}),
        ...(options.installer || {}),
      })
    } catch (error) {
      const code = error?.code === 'not-found' ? 'not-found' : error?.code === 'bad-spec' ? 'bad-request' : 'bad-plugin'
      throw Object.assign(new Error(String(error?.message || error)), { code })
    }

    const resolved = installed.resolved
    // Read the incoming manifest before loading: ids are the namespace prefix
    // for passthrough tools, so the decision about replacing belongs here, not
    // inside the loader (which would just return the plugin owning the id).
    let incomingId = null
    try { incomingId = readPluginManifest(installed.dir).manifest.id } catch { /* the loader reports it */ }
    const sameId = incomingId ? this.state.get(incomingId) : null
    const replacing = sameSource || (sameId && sameId.origin === 'config')
    if (sameId && !replacing) {
      // A built-in or a directory plugin owns this id. Refuse, and undo the copy
      // so a rejected install leaves nothing behind.
      if (isManagedInstall(installed.dir, this.dataDir)) rmSync(installed.dir, { recursive: true, force: true })
      throw Object.assign(new Error(`插件 id ${incomingId} 已被其他来源占用（${sameId.source}）`), { code: 'conflict' })
    }

    const previous = replacing ? (sameSource || sameId) : null
    const wasEnabled = previous ? previous.enabled !== false : true
    let previousFinished = null
    if (previous) {
      // Re-adding the same plugin under a new source replaces it in place and
      // keeps the enable state; the old install copy is ours to delete.
      previousFinished = previous
      await this.closeUpstream(previous.id)
      this.state.delete(previous.id)
    }
    const row = await this.loadFromDirectory(installed.dir, 'config', { configuredSource: raw })
    if (!row) throw Object.assign(new Error(`插件未加载：${raw}`), { code: 'bad-request' })
    row.resolved = resolved
    if (previousFinished) this.applyEnabled(row, wasEnabled)
    const list = this.config.plugins || (this.config.plugins = [])
    // One config row per plugin id: the previous source of the same plugin is
    // replaced, not appended to.
    const kept = list.filter((existing) => !(existing.id === row.id && existing.source !== raw))
    list.length = 0
    list.push(...kept)
    let entry = list.find((p) => p.source === raw)
    if (!entry) {
      entry = { id: row.id, source: raw, enabled: true }
      list.push(entry)
    }
    entry.id = row.id
    entry.resolved = resolved
    this.persist()
    // The previous copy is unreferenced now; delete it if we installed it.
    const oldDir = previousFinished?.resolved?.dir
    if (oldDir && oldDir !== resolved.dir && isManagedInstall(oldDir, this.dataDir)) {
      try { rmSync(oldDir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    if (row.loadError) throw Object.assign(new Error(row.loadError), { code: 'bad-plugin' })
    if (row.type === 'mcp') this.scheduleProbe(row.id)
    return this.describe(row)
  }

  /**
   * Explicit update: re-resolve a tracking spec (a dist-tag or a git ref) and
   * reinstall it. A pinned entry refuses with the reason, because "pinned"
   * means it does not move without the user asking for a different spec.
   */
  async updatePlugin(id, options = {}) {
    const row = this.state.get(id)
    if (!row) throw Object.assign(new Error(`未知插件：${id}`), { code: 'unknown-plugin' })
    if (row.origin === 'built-in') throw Object.assign(new Error('内置插件随仓库发布，没有可更新的来源'), { code: 'bad-request' })
    if (row.origin !== 'config') throw Object.assign(new Error('只有安装的插件能更新；本地目录就地加载，改文件即可'), { code: 'bad-request' })
    const entry = (this.config.plugins || []).find((p) => p.id === id || p.source === row.source)
    if (!entry) throw Object.assign(new Error(`插件 ${id} 没有配置记录`), { code: 'not-found' })
    const pin = describeResolved(entry.resolved || row.resolved)
    if (!pin || !pin.updateable) {
      throw Object.assign(new Error(notUpdateableReason(id, pin)), { code: 'not-updateable' })
    }
    let parsed
    try {
      parsed = parsePluginSpec(entry.source)
    } catch (error) {
      throw Object.assign(new Error(String(error?.message || error)), { code: 'bad-request' })
    }
    let installed
    try {
      installed = await installPluginSpec(entry.source, {
        dataDir: this.dataDir,
        env: this.env,
        spec: parsed,
        ...(this.installer || {}),
        ...(options.installer || {}),
      })
    } catch (error) {
      // An update that fails keeps the plugin exactly as it was and surfaces
      // the reason on the card instead of losing the working copy.
      this.markHealth(id, 'error', error)
      throw Object.assign(new Error(`更新失败：${String(error?.message || error)}`), { code: 'bad-plugin' })
    }
    const previous = entry.resolved
    entry.resolved = installed.resolved
    await this.closeUpstream(id)
    this.state.delete(id)
    const reloaded = await this.loadFromDirectory(installed.dir, 'config', { configuredSource: entry.source })
    if (reloaded) {
      reloaded.resolved = installed.resolved
      this.applyEnabled(reloaded, entry.enabled !== false)
    }
    this.persist()
    return {
      plugin: reloaded ? this.describe(reloaded) : null,
      previous: previous || null,
      changed: !samePin(previous, installed.resolved),
    }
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
    // An installed copy under <dataDir>/plugins is ours to delete; a plugin the
    // user pointed at by path is theirs and is only unregistered.
    let dirRemoved = false
    if (isManagedInstall(row.resolved?.dir || row.manifestPath && dirname(row.manifestPath), this.dataDir)) {
      try {
        rmSync(row.resolved?.dir || dirname(row.manifestPath), { recursive: true, force: true })
        dirRemoved = true
      } catch { /* best effort: the entry is gone from the config either way */ }
    }
    return { removed: id, dirRemoved }
  }
}

/** Why an entry has no Update button. Each case names the way out. */
function notUpdateableReason(id, pin) {
  if (!pin) return `插件 ${id} 没有安装记录，无法判断来源`
  if (pin.type === 'path') return `插件 ${id} 是本地路径，就地加载；改文件约一秒内热重载，没有版本可更新`
  if (pin.type === 'builtin') return `插件 ${id} 是内置连接器，随仓库发布，没有可更新的来源`
  if (pin.type === 'npm' && pin.version && !pin.tag) {
    return `插件 ${id} 固定在 ${pin.version}，不会自动升级；要换版本请用新的来源（例如 ${id}@next 或 ${id}@新版本）重新添加`
  }
  if (pin.type === 'git' && pin.commit && !pin.ref) {
    return `插件 ${id} 固定在 commit ${String(pin.commit).slice(0, 7)}，不会自动升级；要用新提交请加分支（github:owner/repo#main）后重新添加`
  }
  return `插件 ${id} 没有可更新的 tag 或分支`
}

/** Short human form of a pin, used in "已固定在 …" messages. */
function describePin(pin) {
  if (!pin) return '未知版本'
  if (pin.version) return pin.version
  if (pin.commit) return `commit ${String(pin.commit).slice(0, 7)}`
  if (pin.ref) return pin.ref
  return '当前版本'
}

function samePin(a, b) {
  if (!a || !b) return false
  return a.type === b.type
    && a.version === b.version
    && a.tag === b.tag
    && a.commit === b.commit
    && a.ref === b.ref
    && a.pinned === b.pinned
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
