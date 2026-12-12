// Plugin spec grammar — one parser shared by the hub, the MCP server and the
// plugin index, so "what the user typed" means exactly one thing everywhere.
//
// Accepted forms (see docs/PLUGINS.md for the user-facing table):
//
//   name / @scope/name          npm package, resolved once and pinned
//   name@1.2.3                  npm exact version, pinned
//   name@latest / name@next     npm dist-tag, follows the tag (explicit update only)
//   github:owner/repo           GitHub repo, pinned to the resolved commit
//   github:owner/repo#ref       GitHub branch/tag, follows the ref
//   https://host/repo.git       git URL (git+ prefix allowed); #ref follows the ref
//   ./dir  ../dir  /dir  C:\dir local path, loaded in place (never copied)
//
// Pinned vs tracking is the whole point: a pinned spec never changes what it
// points at, and a tracking spec only re-resolves when the user asks for an
// update. Nothing here touches the network; resolution happens in
// plugin-installer.mjs.
import { isAbsolute } from 'node:path'

export const SPEC_MAX_LENGTH = 300

const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,99}$/
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const DIST_TAG = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/
const GITHUB_REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
const GIT_REF = /^[A-Za-z0-9_.][A-Za-z0-9._/-]{0,99}$/
const GIT_URL = /^(?:git\+)?(?:https?|ssh|git|file):\/\/[^\s"'<>]+$/i

export class PluginSpecError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'PluginSpecError'
    this.code = code
  }
}

const fail = (message) => { throw new PluginSpecError('bad-spec', message) }
const trim = (value) => String(value ?? '').trim()
const stripGitPlus = (url) => url.replace(/^git\+/i, '')

/** A local filesystem path, in the same shapes the loader already accepts. */
export function isLocalPath(value) {
  const spec = trim(value)
  if (!spec) return false
  return isAbsolute(spec)
    || spec.startsWith('./')
    || spec.startsWith('../')
    || spec.startsWith('.\\')
    || spec.startsWith('..\\')
    || /^[A-Za-z]:[\\/]/.test(spec)
}

function parseRef(ref, what) {
  const value = trim(ref)
  if (!value) fail(`${what} 的 #ref 不能为空`)
  if (!GIT_REF.test(value) || value.includes('..') || value.includes('//')) {
    fail(`${what} 的分支/标签 "${value}" 无效`)
  }
  return value
}

/** Split `<url>#<ref>`; a fragment is a ref, never part of the URL. */
function splitRef(value) {
  const index = value.indexOf('#')
  if (index < 0) return { url: value, ref: null }
  return { url: value.slice(0, index), ref: parseRef(value.slice(index + 1), value.slice(0, index)) }
}

function npmSpec(spec) {
  // The version separator is the last `@`, but never the leading one of a scope.
  const at = spec.lastIndexOf('@')
  const hasSelector = at > 0
  const name = hasSelector ? spec.slice(0, at) : spec
  const selector = hasSelector ? spec.slice(at + 1) : ''
  if (!NPM_NAME.test(name)) fail(`"${name}" 不是合法的 npm 包名`)
  if (!hasSelector) {
    // Bare package: resolved to the latest version at install time, then pinned.
    return { kind: 'npm', name, selector: null, tracking: false, pinned: false, display: name }
  }
  if (SEMVER.test(selector)) {
    return { kind: 'npm', name, selector: { type: 'version', value: selector }, tracking: false, pinned: true, version: selector, display: `${name}@${selector}` }
  }
  if (DIST_TAG.test(selector)) {
    return { kind: 'npm', name, selector: { type: 'tag', value: selector }, tracking: true, pinned: false, tag: selector, display: `${name}@${selector}` }
  }
  fail(`"${selector}" 既不是版本号也不是 dist-tag（例如 1.2.3 / latest / next）`)
}

function gitSpec(url, ref, display) {
  const clean = stripGitPlus(url)
  if (!GIT_URL.test(clean)) fail(`"${url}" 不是可识别的 git 地址`)
  return {
    kind: 'git',
    url: clean,
    ref,
    tracking: Boolean(ref),
    // A repo without a ref has no concrete commit yet, so it is pinned by the
    // installer once resolved; with a ref it follows that ref (never silently).
    pinned: false,
    ...(ref ? { follows: ref } : {}),
    display,
  }
}

/**
 * Parse one spec. Throws PluginSpecError (code `bad-spec`) on anything that
 * does not fit the grammar, so callers can show one readable message.
 */
export function parsePluginSpec(input) {
  const spec = trim(input)
  if (!spec) fail('请填写 npm 包名、github:owner/repo、git 地址或本地路径')
  if (spec.length > SPEC_MAX_LENGTH) fail(`安装来源过长（上限 ${SPEC_MAX_LENGTH} 字符）`)

  if (/^builtin:/i.test(spec)) {
    const id = spec.slice(8).trim().toLowerCase()
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) fail(`内置插件 id "${id}" 无效`)
    return { kind: 'builtin', id, tracking: false, pinned: true, display: `builtin:${id}` }
  }

  if (isLocalPath(spec)) {
    // In place, never copied: a path stays a path.
    return { kind: 'path', path: spec, tracking: false, pinned: true, display: spec }
  }

  if (/^github:/i.test(spec)) {
    const body = spec.slice(7).trim()
    const { url, ref } = splitRef(body)
    if (!GITHUB_REPO.test(url)) fail(`github: 后面应是 owner/repo，实际是 "${url}"`)
    const repository = `https://github.com/${url}`
    return { ...gitSpec(repository, ref, spec), github: url }
  }

  if (GIT_URL.test(spec) || /^git\+/i.test(spec)) {
    const { url, ref } = splitRef(spec)
    return gitSpec(url, ref, spec)
  }

  return npmSpec(spec)
}

/** Non-throwing parse: `{ ok, spec }` or `{ ok: false, error }`. */
export function tryParsePluginSpec(input) {
  try {
    return { ok: true, spec: parsePluginSpec(input) }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
}

/** True when the string is an installable spec — used to gate the index UI. */
export function isInstallableSpec(input) {
  const parsed = tryParsePluginSpec(input)
  return parsed.ok && parsed.spec.kind !== 'builtin'
}

/**
 * Apply an explicit user choice of version/tag on top of a parsed spec, used
 * by the update action (re-resolve the tag the user originally asked for).
 */
export function describeSpec(spec) {
  if (!spec) return null
  if (spec.kind === 'npm') {
    return {
      type: 'npm',
      package: spec.name,
      ...(spec.version ? { version: spec.version } : {}),
      ...(spec.tag ? { tag: spec.tag } : {}),
      pinned: spec.pinned === true,
    }
  }
  if (spec.kind === 'git') {
    return {
      type: 'git',
      url: spec.url,
      ...(spec.ref ? { ref: spec.ref } : {}),
      pinned: spec.pinned === true,
    }
  }
  if (spec.kind === 'path') return { type: 'path', path: spec.path, pinned: true }
  if (spec.kind === 'builtin') return { type: 'builtin', id: spec.id, pinned: true }
  return null
}
