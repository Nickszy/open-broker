// Minimal MCP client for upstream servers used by passthrough plugins.
//
// Two transports:
//  - stdio: spawn `command args...`, newline-delimited JSON-RPC on stdin/stdout.
//  - http:  Streamable HTTP POST, accepting either a JSON body or an SSE stream.
//
// Only three operations are ever issued: initialize (handshake), tools/list and
// tools/call. There is no way to reach a write method through this client — the
// tool list is filtered by the caller, and the client itself only forwards what
// it was handed. Every request carries a timeout and every child process is
// reaped by close().
import { spawn } from 'node:child_process'

const PROTOCOL_VERSION = '2025-06-18'
const DEFAULT_LIST_TIMEOUT = 20000
const DEFAULT_CALL_TIMEOUT = 60000
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

export class UpstreamError extends Error {
  constructor(code, message, { detail = null } = {}) {
    super(message)
    this.name = 'UpstreamError'
    this.code = code
    if (detail) this.detail = detail
  }
}

function rpcError(error) {
  const message = String(error?.message || 'upstream error')
  const code = error?.code === -32601 ? 'unsupported-operation' : 'upstream-error'
  return new UpstreamError(code, message, { detail: error?.data })
}

/** Base client: id correlation, handshake bookkeeping, timeout plumbing. */
class JsonRpcMcpClient {
  constructor({ name, timeoutMs = { list: DEFAULT_LIST_TIMEOUT, call: DEFAULT_CALL_TIMEOUT } }) {
    this.name = name
    this.timeoutMs = timeoutMs
    this.nextId = 1
    this.pending = new Map()
    this.initialized = false
    this.serverInfo = null
    this.closed = false
  }

  async connect() {
    if (this.initialized) return this.serverInfo
    const result = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      clientInfo: { name: 'open-broker', version: '1' },
    }, this.timeoutMs.list)
    this.serverInfo = result?.serverInfo || null
    this.initialized = true
    // Best effort: the spec wants this notification, and a failed write must not
    // fail the plugin — the upstream is already usable after initialize.
    try { await this.notify('notifications/initialized', {}) } catch { /* optional */ }
    return this.serverInfo
  }

  async listTools() {
    await this.connect()
    const result = await this.request('tools/list', {}, this.timeoutMs.list)
    const tools = Array.isArray(result?.tools) ? result.tools : []
    return tools.filter((tool) => tool && typeof tool.name === 'string' && tool.name.trim())
  }

  async callTool(name, args = {}) {
    await this.connect()
    return this.request('tools/call', { name, arguments: args }, this.timeoutMs.call)
  }

  request(method, params, timeoutMs) {
    if (this.closed) return Promise.reject(new UpstreamError('unavailable', `上游 MCP ${this.name} 已关闭`))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new UpstreamError('timeout', `上游 MCP ${this.name} 在 ${timeoutMs}ms 内没有响应 ${method}`))
      }, Math.max(1000, Number(timeoutMs) || DEFAULT_LIST_TIMEOUT))
      if (typeof timer.unref === 'function') timer.unref()
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params })
    return Promise.resolve()
  }

  handleMessage(message) {
    if (!message || typeof message !== 'object') return
    if (message.id === undefined || message.id === null) return // notification from upstream
    const entry = this.pending.get(message.id)
    if (!entry) return
    this.pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error) entry.reject(rpcError(message.error))
    else entry.resolve(message.result)
  }

  failAll(error) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(error)
    }
  }

  // implemented by transports
  send() { throw new UpstreamError('unsupported-operation', 'transport 未实现') }
  async close() { this.closed = true }
}

/** stdio transport: one child process per upstream server, lazily spawned. */
export class StdioMcpClient extends JsonRpcMcpClient {
  constructor({ name, command, args = [], cwd, env = {}, timeoutMs }) {
    super({ name, timeoutMs })
    this.command = command
    this.args = args
    this.cwd = cwd
    this.env = env
    this.child = null
    this.stderr = ''
    this.buffer = ''
  }

  ensureChild() {
    if (this.child) return
    if (this.closed) throw new UpstreamError('unavailable', `上游 MCP ${this.name} 已关闭`)
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this.onData(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      // Keep the tail only: enough for a health message, bounded in memory.
      this.stderr = (this.stderr + chunk).slice(-4000)
    })
    child.on('error', (error) => {
      this.failAll(new UpstreamError('unavailable', `无法启动上游 MCP ${this.name}：${error.message}`))
    })
    child.on('close', (code) => {
      const tail = this.stderr.trim().split('\n').slice(-3).join(' | ')
      this.failAll(new UpstreamError('unavailable', `上游 MCP ${this.name} 退出（code ${code}）${tail ? '：' + tail : ''}`))
      this.child = null
    })
    child.stdin.on('error', () => { /* EPIPE after a crash: surfaced by close() */ })
  }

  onData(chunk) {
    this.buffer += chunk
    if (this.buffer.length > MAX_RESPONSE_BYTES) {
      this.buffer = ''
      this.failAll(new UpstreamError('upstream-error', `上游 MCP ${this.name} 输出超过 ${MAX_RESPONSE_BYTES} 字节`))
      return
    }
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue } // non-JSON stdout noise is ignored
      this.handleMessage(message)
    }
  }

  send(message) {
    this.ensureChild()
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }

  async close() {
    this.closed = true
    const child = this.child
    this.child = null
    if (!child) return
    this.failAll(new UpstreamError('unavailable', `上游 MCP ${this.name} 已关闭`))
    // Tear the pipes down explicitly: killing alone leaves the stdio sockets
    // registered, which keeps a host process (and the test runner) alive.
    try { child.stdin?.end() } catch { /* already gone */ }
    try { child.kill() } catch { /* already gone */ }
    try { child.stdin?.destroy() } catch { /* already gone */ }
    try { child.stdout?.destroy() } catch { /* already gone */ }
    try { child.stderr?.destroy() } catch { /* already gone */ }
    try { child.unref() } catch { /* already gone */ }
  }
}

/** Streamable HTTP transport: stateless POSTs, session id echoed when supplied. */
export class HttpMcpClient extends JsonRpcMcpClient {
  constructor({ name, url, headers = {}, timeoutMs, fetchImpl = globalThis.fetch }) {
    super({ name, timeoutMs })
    this.url = url
    this.headers = headers
    this.fetchImpl = fetchImpl
    this.sessionId = null
  }

  async send(message) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.headers,
    }
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs.call || DEFAULT_CALL_TIMEOUT)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        signal: controller.signal,
      })
      const session = response.headers?.get?.('mcp-session-id')
      if (session) this.sessionId = session
      if (!response.ok) {
        const text = await safeText(response)
        throw new UpstreamError('upstream-error', `上游 MCP ${this.name} 返回 HTTP ${response.status}${text ? '：' + text.slice(0, 200) : ''}`)
      }
      const type = String(response.headers?.get?.('content-type') || '')
      if (type.includes('text/event-stream') && response.body) {
        for await (const message of readSse(response.body)) this.handleMessage(message)
      } else {
        const text = await response.text()
        if (text.trim()) {
          const parsed = JSON.parse(text)
          if (Array.isArray(parsed)) parsed.forEach((item) => this.handleMessage(item))
          else this.handleMessage(parsed)
        }
      }
    } catch (error) {
      if (error instanceof UpstreamError) throw error
      throw new UpstreamError('upstream-error', `上游 MCP ${this.name} 请求失败：${String(error?.message || error).slice(0, 200)}`)
    } finally {
      clearTimeout(timer)
    }
  }

  async close() { this.closed = true }
}

async function safeText(response) {
  try { return await response.text() } catch { return '' }
}

async function* readSse(body) {
  const decoder = new TextDecoder()
  let buffer = ''
  const chunks = typeof body[Symbol.asyncIterator] === 'function' ? body : null
  if (!chunks) return
  for await (const chunk of chunks) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let index
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      const data = block.split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
      if (!data || data === '[DONE]') continue
      try { yield JSON.parse(data) } catch { /* ignore malformed frames */ }
    }
  }
}

/** Build a client from a normalised mcp manifest. */
export function createUpstreamClient(manifest, { env = {}, timeoutMs } = {}) {
  const name = manifest.id
  if (manifest.url) {
    const headers = {}
    for (const [key, value] of Object.entries(manifest.headers || {})) headers[key] = expand(value, env)
    return new HttpMcpClient({ name, url: manifest.url, headers, timeoutMs })
  }
  const childEnv = {}
  for (const [key, value] of Object.entries(manifest.env || {})) childEnv[key] = expand(value, env)
  // allowlisted pass-through of host variables, so a plugin can be handed a
  // token through the environment without ever writing it into the manifest.
  for (const key of manifest.passEnv || []) {
    const value = env[key] ?? process.env[key]
    if (value !== undefined) childEnv[key] = String(value)
  }
  return new StdioMcpClient({
    name,
    command: manifest.command,
    args: manifest.args || [],
    cwd: manifest.cwd,
    env: childEnv,
    timeoutMs,
  })
}

function expand(value, env) {
  return String(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key) => String(env[key] ?? process.env[key] ?? ''))
}
