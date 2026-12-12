// Hot reload for plugin directories.
//
// Strategy: watch the plugins root and every loaded plugin directory with
// `fs.watch({ recursive: true })` (Node >= 20, every supported platform).
// Events are debounced (default 400 ms of quiet, capped at 2 s) and handed to
// the caller as one batch of absolute paths, so editing a file through an
// editor that writes-then-renames produces one reload, not five.
//
// Two failure modes are load-bearing:
//  - `fs.watch` can fail outright on network volumes (EPERM/EBUSY/ENOSPC).
//    Then the watcher falls back to a low-frequency stat() poll (5 s default).
//  - Anything a watcher callback throws must never reach the process. Every
//    entry point is wrapped; errors are reported and watching continues.
//
// This file owns no plugin knowledge: it reports paths, plugin-registry.mjs
// decides which plugin owns them.
import { watch, statSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const DEFAULT_DEBOUNCE_MS = 400
const DEFAULT_MAX_WAIT_MS = 2000
const DEFAULT_POLL_MS = 5000
const MAX_PENDING_PATHS = 200

const never = () => {}

export class PluginWatcher {
  /**
   * @param {object} options
   * @param {string[]} options.dirs        directories to watch (recursive)
   * @param {(paths: string[]) => any} options.onChange  debounced batch handler
   * @param {(error: Error) => void} [options.onError]    never throws outward
   */
  constructor({ dirs = [], onChange, onError = never, debounceMs = DEFAULT_DEBOUNCE_MS, maxWaitMs = DEFAULT_MAX_WAIT_MS, pollMs = DEFAULT_POLL_MS, watchImpl = watch } = {}) {
    this.dirs = [...new Set(dirs.filter(Boolean))]
    this.onChange = onChange
    this.onError = onError
    this.debounceMs = debounceMs
    this.maxWaitMs = maxWaitMs
    this.pollMs = pollMs
    this.watchImpl = watchImpl
    this.watchers = []
    this.mode = 'idle' // 'watch' | 'poll' | 'closed'
    this.pending = new Set()
    this.timer = null
    this.firstEventAt = 0
    this.pollTimer = null
    this.snapshot = new Map()
    this.active = false
    this.errors = []
  }

  start() {
    if (this.mode !== 'idle') return this
    if (!this.dirs.length) {
      this.mode = 'closed'
      return this
    }
    let failures = 0
    for (const dir of this.dirs) {
      try {
        const watcher = this.watchImpl(dir, { recursive: true }, (eventType, filename) => {
          this.enqueue(dir, filename)
        })
        // A watcher must never keep the process alive on its own: the host
        // decides when it exits, not an idle fs handle.
        watcher.unref?.()
        watcher.on('error', (error) => {
          // A watcher can die mid-run (volume unmounted, permissions changed).
          this.noteError(error)
          this.stopWatchers()
          this.startPolling()
        })
        this.watchers.push(watcher)
      } catch (error) {
        failures += 1
        this.noteError(error)
      }
    }
    if (!this.watchers.length || failures === this.dirs.length) {
      // Nothing could be watched: poll instead. Degraded, never dead.
      this.startPolling()
    } else {
      this.mode = 'watch'
      this.active = true
      if (failures) this.startPolling({ alongside: true })
    }
    return this
  }

  enqueue(dir, filename) {
    try {
      if (this.mode === 'closed') return
      const name = filename === null || filename === undefined ? '' : String(filename)
      this.pending.add(name ? joinPath(dir, name) : dir)
      if (this.pending.size > MAX_PENDING_PATHS) {
        const keep = [...this.pending].slice(-MAX_PENDING_PATHS)
        this.pending = new Set(keep)
      }
      const now = Date.now()
      if (!this.firstEventAt) this.firstEventAt = now
      if (this.timer) clearTimeout(this.timer)
      const waited = now - this.firstEventAt
      const delay = Math.max(0, Math.min(this.debounceMs, this.maxWaitMs - waited))
      this.timer = setTimeout(() => this.flush(), delay)
      if (typeof this.timer.unref === 'function') this.timer.unref()
    } catch (error) {
      this.noteError(error)
    }
  }

  flush() {
    this.timer = null
    this.firstEventAt = 0
    const paths = [...this.pending]
    this.pending.clear()
    if (!paths.length || this.mode === 'closed') return
    try {
      const result = this.onChange(paths)
      if (result && typeof result.catch === 'function') result.catch((error) => this.noteError(error))
    } catch (error) {
      this.noteError(error)
    }
  }

  /** Low-frequency fallback: compare recursive mtimes and emit what moved. */
  startPolling({ alongside = false } = {}) {
    if (this.pollTimer) return
    if (!alongside) {
      this.mode = 'poll'
      this.active = true
    }
    this.snapshot = this.takeSnapshot()
    this.pollTimer = setInterval(() => {
      try {
        const next = this.takeSnapshot()
        const changed = []
        for (const [file, stamp] of next) {
          if (this.snapshot.get(file) !== stamp) changed.push(file)
        }
        for (const file of this.snapshot.keys()) {
          if (!next.has(file)) changed.push(file)
        }
        this.snapshot = next
        if (!changed.length) return
        for (const file of changed) this.pending.add(file)
        this.flush()
      } catch (error) {
        this.noteError(error)
      }
    }, this.pollMs)
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref()
  }

  takeSnapshot() {
    const out = new Map()
    const walk = (dir, depth = 0) => {
      if (depth > 8) return
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.install-')) continue
        const file = joinPath(dir, entry.name)
        try {
          const stat = statSync(file)
          out.set(file, `${stat.mtimeMs}:${stat.size}`)
          if (entry.isDirectory()) walk(file, depth + 1)
        } catch { /* raced with a delete */ }
      }
    }
    for (const dir of this.dirs) walk(dir)
    return out
  }

  noteError(error) {
    const message = String(error?.message || error || 'watch error').slice(0, 300)
    this.errors = [...this.errors.slice(-9), message]
    try { this.onError(error) } catch { /* the error sink must not throw */ }
  }

  stopWatchers() {
    for (const watcher of this.watchers) {
      try { watcher.close() } catch { /* already gone */ }
    }
    this.watchers = []
  }

  updateDirs(dirs) {
    const next = [...new Set((dirs || []).filter(Boolean))]
    const same = next.length === this.dirs.length && next.every((dir, index) => dir === this.dirs[index])
    if (same || this.mode === 'closed') return false
    this.stop()
    this.dirs = next
    this.mode = 'idle'
    this.start()
    return true
  }

  stop() {
    this.mode = 'closed'
    this.active = false
    if (this.timer) clearTimeout(this.timer)
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.timer = null
    this.pollTimer = null
    this.pending.clear()
    this.stopWatchers()
  }
}

/** Absolute path for a watcher event; `filename` is relative on every platform. */
function joinPath(dir, name) {
  return name ? resolve(join(dir, String(name))) : resolve(dir)
}
