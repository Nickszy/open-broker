// The plugin index behind the console's 发现 page.
//
// One JSON document, schema-versioned, maintained by pull request (see
// docs/PLUGINS.md). Two rules matter:
//
//  1. The index is untrusted data. Every string is length-capped here, the
//     `spec` must parse with the same grammar the installer uses, and the UI
//     renders all of it through textContent — never by building HTML.
//  2. Nothing is installed by reading the index. An entry is a card with an
//     Install button; the user has to press it, and that goes through the same
//     add-plugin path as typing the spec by hand.
//
// Source precedence:
//   OPENBROKER_PLUGIN_INDEX=<file|url>  → that and only that
//   otherwise                           → plugins/index.json in this repo
// A URL is fetched with a short timeout and cached for an hour; any failure
// falls back to the bundled copy. Default (no env) never touches the network.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tryParsePluginSpec } from './plugin-spec.mjs'

export const INDEX_SCHEMA_VERSION = 1
export const INDEX_ENV = 'OPENBROKER_PLUGIN_INDEX'
export const BUNDLED_INDEX_PATH = join(dirname(fileURLToPath(import.meta.url)), 'plugins', 'index.json')
const FETCH_TIMEOUT_MS = 3000
const CACHE_TTL_MS = 60 * 60 * 1000
const KINDS = new Set(['native', 'mcp'])

const limits = {
  id: 60,
  name: 80,
  description: 400,
  author: 80,
  homepage: 300,
  spec: 300,
  broker: 30,
  brokers: 12,
  entries: 500,
}

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '')

/**
 * Validate and normalise an index document.
 * Invalid entries are dropped with a reason, never rendered half-formed.
 */
export function normalizeIndex(raw) {
  const problems = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { schemaVersion: INDEX_SCHEMA_VERSION, entries: [], problems: ['索引必须是 JSON 对象'] }
  }
  const schemaVersion = Number(raw.schemaVersion)
  if (schemaVersion !== INDEX_SCHEMA_VERSION) {
    return {
      schemaVersion: INDEX_SCHEMA_VERSION,
      entries: [],
      problems: [`索引 schemaVersion 必须是 ${INDEX_SCHEMA_VERSION}（读到 ${JSON.stringify(raw.schemaVersion)}）`],
    }
  }
  const entries = []
  const seen = new Set()
  for (const [position, row] of (Array.isArray(raw.entries) ? raw.entries : []).slice(0, limits.entries).entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      problems.push(`第 ${position + 1} 条不是对象`)
      continue
    }
    const id = text(row.id, limits.id)
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) {
      problems.push(`第 ${position + 1} 条的 id "${id}" 无效`)
      continue
    }
    if (seen.has(id)) {
      problems.push(`id ${id} 重复`)
      continue
    }
    const kind = text(row.kind, 10)
    if (!KINDS.has(kind)) {
      problems.push(`${id} 的 kind 必须是 native 或 mcp`)
      continue
    }
    const spec = text(row.spec, limits.spec)
    if (!spec) {
      problems.push(`${id} 缺少 spec`)
      continue
    }
    const builtin = row.builtin === true
    const parsed = tryParsePluginSpec(spec)
    // A built-in entry is not installable; anything else must be a spec the
    // installer accepts, or the card has no Install button at all.
    const installable = !builtin && parsed.ok && parsed.spec.kind !== 'builtin'
    if (!builtin && !parsed.ok) problems.push(`${id} 的 spec 无法解析：${parsed.error}`)
    if (builtin && !/^builtin:[a-z0-9-]+$/.test(spec)) {
      problems.push(`${id} 标记为内置，spec 必须是 builtin:<id>`)
      continue
    }
    const homepage = text(row.homepage, limits.homepage)
    const homepageSafe = /^https?:\/\//i.test(homepage) ? homepage : ''
    if (homepage && !homepageSafe) problems.push(`${id} 的 homepage 必须是 http(s) 地址`)
    const brokers = (Array.isArray(row.brokers) ? row.brokers : [])
      .map((broker) => text(broker, limits.broker))
      .filter(Boolean)
      .slice(0, limits.brokers)
    seen.add(id)
    entries.push({
      id,
      name: text(row.name, limits.name) || id,
      kind,
      spec,
      description: text(row.description, limits.description),
      author: text(row.author, limits.author),
      homepage: homepageSafe,
      brokers,
      builtin,
      installable,
      // Only a spec that parsed is echoed back as structured data; the UI uses
      // this to decide whether the Install button exists.
      ...(parsed.ok ? { specType: parsed.spec.kind, specPinned: parsed.spec.pinned === true } : {}),
    })
  }
  return {
    schemaVersion: INDEX_SCHEMA_VERSION,
    ...(text(raw.updatedAt, 40) ? { updatedAt: text(raw.updatedAt, 40) } : {}),
    entries,
    problems,
  }
}

function readBundled() {
  try {
    return JSON.parse(readFileSync(BUNDLED_INDEX_PATH, 'utf8'))
  } catch (error) {
    return { schemaVersion: INDEX_SCHEMA_VERSION, entries: [], entriesError: String(error?.message || error) }
  }
}

/**
 * Load the index from the configured source.
 * Never throws: a broken source degrades to the bundled copy with a warning.
 */
export async function loadPluginIndex({ env = process.env, demo = false, fetchImpl = globalThis.fetch, now = () => Date.now(), cache = null } = {}) {
  const configured = String(env[INDEX_ENV] || '').trim()
  const bundled = normalizeIndex(readBundled())

  // Demo mode is deliberately offline: only the copy that ships in the repo.
  if (demo || !configured) {
    return {
      ...bundled,
      source: 'bundled',
      bundled: true,
      warnings: bundled.problems.slice(0, 5),
    }
  }

  if (/^https?:\/\//i.test(configured)) {
    // Short cache: one fetch per hour, and a stale copy is better than a blank page.
    if (cache && cache.url === configured && now() - cache.at < CACHE_TTL_MS) {
      return { ...cache.value, source: 'remote', cached: true, warnings: [] }
    }
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('timeout')), FETCH_TIMEOUT_MS)
      let response
      try {
        response = await fetchImpl(configured, { signal: controller.signal, headers: { accept: 'application/json' } })
      } finally {
        clearTimeout(timer)
      }
      if (!response?.ok) throw new Error(`HTTP ${response?.status}`)
      const parsed = normalizeIndex(await response.json())
      if (cache) { cache.url = configured; cache.at = now(); cache.value = parsed }
      return { ...parsed, source: 'remote', warnings: parsed.problems.slice(0, 5) }
    } catch (error) {
      return {
        ...bundled,
        source: 'bundled',
        bundled: true,
        warnings: [`无法读取 ${configured}（${String(error?.message || error)}），已用仓库内置副本`, ...bundled.problems.slice(0, 4)],
      }
    }
  }

  // A local file. A missing or broken file is a configuration mistake worth
  // showing, but the page still renders the bundled copy underneath.
  const file = resolve(configured.replace(/^file:\/\//i, ''))
  if (!existsSync(file)) {
    return {
      ...bundled,
      source: 'bundled',
      bundled: true,
      warnings: [`${INDEX_ENV}=${configured} 指向的文件不存在，已用仓库内置副本`, ...bundled.problems.slice(0, 4)],
    }
  }
  try {
    const parsed = normalizeIndex(JSON.parse(readFileSync(file, 'utf8')))
    return { ...parsed, source: 'file', path: file, warnings: parsed.problems.slice(0, 5) }
  } catch (error) {
    return {
      ...bundled,
      source: 'bundled',
      bundled: true,
      warnings: [`${configured} 不是合法索引（${String(error?.message || error)}），已用仓库内置副本`],
    }
  }
}
