// Turn a parsed plugin spec into a plugin directory inside the data directory.
//
// Two rules shape this file:
//  1. Nothing is written into the repo. Installs land in
//     `<dataDir>/plugins/<kind>/…` and only the config entry points at them.
//  2. A failed install leaves no half-written plugin: every install happens in
//     a temp directory next to the destination and is renamed into place only
//     after it is complete and its manifest validates.
//
// Pinning: a bare package (or one with an exact version) is resolved once and
// recorded with that version; `name@tag` and `github:owner/repo#ref` record the
// ref they follow and are re-resolved only by an explicit update. Both facts are
// written into `openbroker.config.json` as `source` (what the user typed) and
// `resolved` (what it points at right now).
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join, resolve, sep } from 'node:path'
import { parsePluginSpec, describeSpec } from './plugin-spec.mjs'
import { readPluginManifest } from './plugin-manifest.mjs'

const NPM_TIMEOUT_MS = 180000
const GIT_TIMEOUT_MS = 180000
const INSTALL_ROOT = 'plugins'
const TMP_PREFIX = '.install-'

export class InstallError extends Error {
  constructor(code, message, { detail = null } = {}) {
    super(message)
    this.name = 'InstallError'
    this.code = code
    if (detail) this.detail = String(detail).slice(0, 2000)
  }
}

const run = (command, args, { cwd, env, timeout = NPM_TIMEOUT_MS } = {}) => new Promise((resolvePromise, reject) => {
  execFile(command, args, {
    cwd,
    timeout,
    env,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    shell: process.platform === 'win32' && /^(npm|npx)$/i.test(command),
  }, (error, stdout, stderr) => {
    if (error) {
      const detail = `${String(stdout || '').trim()}\n${String(stderr || '').trim()}`.trim()
      reject(new InstallError('install-failed', `${command} ${args[0] || ''} 失败：${String(error.message || error).slice(0, 300)}`, { detail }))
      return
    }
    resolvePromise({ stdout: String(stdout || ''), stderr: String(stderr || '') })
  })
})

const sanitize = (value) => String(value).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 80) || 'plugin'
const shortCommit = (sha) => String(sha || '').trim().slice(0, 7)

/** `<dataDir>/plugins`, created on demand. */
export function installRoot(dataDir) {
  const root = join(dataDir, INSTALL_ROOT)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}

function tempDirNear(root) {
  const dir = join(root, `${TMP_PREFIX}${process.pid}-${randomBytes(4).toString('hex')}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** Move a finished temp directory into place; never overwrite a different install. */
function promote(tempDir, target) {
  mkdirSync(resolve(target, '..'), { recursive: true, mode: 0o700 })
  if (existsSync(target)) {
    // Same version reinstalled on purpose (explicit update): swap, don't merge.
    const old = `${target}${TMP_PREFIX}old-${randomBytes(3).toString('hex')}`
    renameSync(target, old)
    try { renameSync(tempDir, target) } catch (error) {
      renameSync(old, target)
      throw error
    }
    rmSync(old, { recursive: true, force: true })
    return target
  }
  renameSync(tempDir, target)
  return target
}

/** True when `dir` is an install we own (so remove may delete it). */
export function isManagedInstall(dir, dataDir) {
  if (!dir) return false
  const root = join(dataDir, INSTALL_ROOT) + sep
  return resolve(dir).startsWith(resolve(root))
}

// ── npm ─────────────────────────────────────────────────────────────────────

/**
 * Resolve an npm spec to one concrete version.
 * `npmResolve` is injectable so tests never touch a registry.
 */
export async function resolveNpm(spec, { env = process.env, npmResolve = defaultNpmResolve } = {}) {
  const target = spec.selector && spec.selector.type === 'version' ? `${spec.name}@${spec.selector.value}` : spec.name
  const result = await npmResolve({ name: spec.name, selector: spec.selector, target, env })
  const version = String(result?.version || '').trim()
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.test(version)) {
    throw new InstallError('resolve-failed', `无法解析 ${spec.display} 的版本（npm 返回 "${version}"）`)
  }
  return { version, tarball: result?.tarball ? String(result.tarball) : null }
}

/** Default npm resolution: `npm view <target> version --json`, user registry untouched. */
export async function defaultNpmResolve({ target, env }) {
  const { stdout } = await run('npm', ['view', target, 'version', '--json'], { env: { ...env, npm_config_update_notifier: 'false' } })
  const text = String(stdout).trim()
  if (!text) return { version: '' }
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = text.replace(/"/g, '').trim() }
  // `npm view` answers with an array when a range matches several versions.
  const version = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed
  return { version: String(version || '') }
}

/**
 * Environment every npm install runs under. `--ignore-scripts` is not optional:
 * a plugin is data, not a build. Exported so the rule is testable on its own.
 */
export function npmInstallEnv(env = process.env) {
  return {
    ...env,
    npm_config_ignore_scripts: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    npm_config_progress: 'false',
    // devDependencies are neither needed nor wanted for a plugin.
    npm_config_omit: 'dev',
  }
}

/**
 * Install one npm package at an exact version.
 * The package is fetched into its own directory (its own dependencies included),
 * validated, and only then renamed into place.
 */
export async function installNpm(spec, { root, env = process.env, version, npmInstall = defaultNpmInstall, validate = null } = {}) {
  const temp = tempDirNear(root)
  try {
    const installEnv = npmInstallEnv(env)
    // The throwaway root package is what makes `npm install` put the plugin and
    // its dependencies under this temp dir, never anywhere global.
    writeFileSync(join(temp, 'package.json'), JSON.stringify({
      name: 'openbroker-plugin-install',
      private: true,
      version: '0.0.0',
      dependencies: { [spec.name]: version },
    }, null, 2) + '\n')
    await npmInstall({ name: spec.name, version, dir: temp, env: installEnv })
    const packageDir = join(temp, 'node_modules', ...spec.name.split('/'))
    if (!existsSync(packageDir)) {
      throw new InstallError('install-failed', `npm 装完却找不到 ${spec.name}（${packageDir}）`)
    }
    // Validate before the rename: a broken manifest never reaches the target.
    if (validate) await validate(packageDir)
    const target = join(root, 'npm', sanitize(spec.name), sanitize(version))
    promote(temp, target)
    return join(target, 'node_modules', ...spec.name.split('/'))
  } catch (error) {
    rmSync(temp, { recursive: true, force: true })
    throw error instanceof InstallError ? error : new InstallError('install-failed', String(error?.message || error))
  }
}

/** Default npm install: `npm install --ignore-scripts` inside the temp root. */
export async function defaultNpmInstall({ dir, env }) {
  await run('npm', ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], { cwd: dir, env })
}

// ── git ─────────────────────────────────────────────────────────────────────

/** Resolve a git spec to the commit it currently points at. */
export async function resolveGit(spec, { env = process.env, git = defaultGit } = {}) {
  const ref = spec.ref || 'HEAD'
  // A ref that is already a full commit id pins itself; nothing to look up.
  if (/^[0-9a-f]{40}$/i.test(ref)) return { commit: ref.toLowerCase() }
  const { stdout } = await git(['ls-remote', spec.url, ref, `${ref}^{}`], { env })
  const lines = String(stdout).trim().split('\n').filter(Boolean)
  // An annotated tag appears twice: the tag object and its peeled commit.
  const peeled = lines.find((line) => line.endsWith(`${ref}^{}`))
  const direct = lines.find((line) => line.split('\t')[1] === ref)
  const sha = (peeled || direct || lines[0] || '').split('\t')[0]
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    throw new InstallError('resolve-failed', `无法解析 ${spec.display} 的提交（git ls-remote ${ref} 没有结果）`)
  }
  return { commit: sha.toLowerCase() }
}

export async function installGit(spec, { root, env = process.env, commit, git = defaultGit, validate = null } = {}) {
  const temp = tempDirNear(root)
  try {
    const ref = spec.ref || commit
    // Shallow clone of exactly the ref (or commit) requested; no history needed.
    await git(['clone', '--quiet', '--depth', '1', '--branch', ref, spec.url, temp], { env, timeout: GIT_TIMEOUT_MS }).catch(async (error) => {
      // A raw commit is not a branch: fall back to init + fetch <sha>.
      if (!commit || error?.code !== 'install-failed') throw error
      rmSync(temp, { recursive: true, force: true })
      mkdirSync(temp, { recursive: true })
      await git(['init', '--quiet'], { cwd: temp, env })
      await git(['fetch', '--quiet', '--depth', '1', spec.url, commit], { cwd: temp, env, timeout: GIT_TIMEOUT_MS })
      await git(['checkout', '--quiet', 'FETCH_HEAD'], { cwd: temp, env })
    })
    rmSync(join(temp, '.git'), { recursive: true, force: true })
    if (validate) await validate(temp)
    const slug = sanitize(gitSlug(spec.url))
    const target = join(root, 'git', slug, shortCommit(commit) || 'head')
    promote(temp, target)
    return target
  } catch (error) {
    rmSync(temp, { recursive: true, force: true })
    throw error instanceof InstallError ? error : new InstallError('install-failed', String(error?.message || error))
  }
}

function gitSlug(url) {
  const cleaned = String(url).replace(/^git\+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
  const parts = cleaned.split(/[/:]/).filter(Boolean)
  return parts.slice(-2).join('-') || 'repo'
}

/** Default git runner: real `git`, works the same for https, ssh and file://. */
export async function defaultGit(args, { cwd, env = process.env, timeout = NPM_TIMEOUT_MS } = {}) {
  return run('git', args, { cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeout })
}

// ── entry point ─────────────────────────────────────────────────────────────

/**
 * Install (or adopt) one plugin spec.
 *
 * Returns `{ dir, resolved, manifest }` where `resolved` is exactly what gets
 * written into `openbroker.config.json`. Local paths are returned in place —
 * they are never copied.
 */
export async function installPluginSpec(input, {
  dataDir,
  env = process.env,
  spec = null,
  npmResolve = defaultNpmResolve,
  npmInstall = defaultNpmInstall,
  git = defaultGit,
  now = () => new Date(),
} = {}) {
  const parsed = spec || parsePluginSpec(input)
  const root = installRoot(dataDir)
  const at = now().toISOString()

  if (parsed.kind === 'builtin') {
    throw new InstallError('bad-spec', '内置插件随仓库发布，不需要安装；可以停用或启用')
  }

  if (parsed.kind === 'path') {
    const dir = resolve(parsed.path)
    if (!existsSync(dir)) throw new InstallError('not-found', `找不到插件来源：${parsed.path}`)
    const target = statSync(dir).isDirectory() ? dir : dirname(dir)
    const { manifest } = readPluginManifest(target)
    return {
      dir: target,
      manifest,
      resolved: { ...describeSpec(parsed), dir: target, at },
    }
  }

  if (parsed.kind === 'npm') {
    const { version } = await resolveNpm(parsed, { env, npmResolve })
    // The manifest is read once, inside the temp dir, so a package that is not a
    // plugin at all never lands under plugins/.
    let manifest = null
    const dir = await installNpm(parsed, {
      root,
      env,
      version,
      npmInstall,
      validate: (packageDir) => { manifest = readPluginManifest(packageDir).manifest },
    })
    if (!manifest) manifest = readPluginManifest(dir).manifest
    return {
      dir,
      manifest,
      // A bare package or an exact version is pinned to what was resolved now;
      // a dist-tag keeps following that tag (explicit update only).
      resolved: { type: 'npm', package: parsed.name, version, pinned: !parsed.tag, ...(parsed.tag ? { tag: parsed.tag } : {}), dir, at },
    }
  }

  if (parsed.kind === 'git') {
    const { commit } = await resolveGit(parsed, { env, git })
    let manifest = null
    const dir = await installGit(parsed, {
      root,
      env,
      commit,
      git,
      validate: (packageDir) => { manifest = readPluginManifest(packageDir).manifest },
    })
    if (!manifest) manifest = readPluginManifest(dir).manifest
    // A repo with no ref, or a ref that is already a full commit id, is pinned
    // to the commit it resolved to. Any other ref is recorded and followed, but
    // only when the user asks for an update.
    const refIsCommit = Boolean(parsed.ref) && /^[0-9a-f]{40}$/i.test(parsed.ref)
    const tracking = Boolean(parsed.ref) && !refIsCommit
    return {
      dir,
      manifest,
      resolved: { type: 'git', url: parsed.url, commit, ...(tracking ? { ref: parsed.ref } : {}), pinned: !tracking, dir, at },
    }
  }

  throw new InstallError('bad-spec', `不支持的安装来源：${parsed.display}`)
}

/** Human line for a card: "钉在 1.2.3" / "钉在 commit 6f2c1ab" / "跟随 main". */
export function describeResolved(resolved) {
  if (!resolved || typeof resolved !== 'object') return null
  const parts = []
  if (resolved.type === 'npm') {
    if (resolved.version) parts.push(resolved.pinned ? `钉在 ${resolved.version}` : `跟随 ${resolved.tag || 'tag'} → ${resolved.version}`)
  } else if (resolved.type === 'git') {
    if (resolved.commit) parts.push(resolved.pinned ? `钉在 commit ${shortCommit(resolved.commit)}` : `跟随 ${resolved.ref || '分支'} → ${shortCommit(resolved.commit)}`)
  } else if (resolved.type === 'path') {
    parts.push('就地加载')
  } else if (resolved.type === 'builtin') {
    parts.push('内置')
  }
  return {
    text: parts.join(' · '),
    pinned: resolved.pinned === true,
    updateable: resolved.type === 'git' ? Boolean(resolved.ref) : resolved.type === 'npm' ? Boolean(resolved.tag) : false,
    version: resolved.version || null,
    commit: resolved.commit || null,
    ref: resolved.ref || null,
    tag: resolved.tag || null,
    type: resolved.type || null,
  }
}

