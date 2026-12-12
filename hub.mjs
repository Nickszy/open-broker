#!/usr/bin/env node
// open-broker hub — local read-only console on http://127.0.0.1:7788.
//
// Zero build step: ./hub/ holds plain HTML/CSS/JS served as static files, and
// /api/* returns JSON. Every endpoint is read-only except plugin enable/disable
// and adding a plugin, which only touch openbroker.config.json inside the data
// directory. There is no order endpoint, and none can be added through here.
//
// Demo mode (OPENBROKER_DEMO=1 or `npm run hub:demo`) swaps the data layer for
// fixtures/demo-data.mjs so a first-time visitor sees a complete, coherent
// console instead of empty states. Demo data is entirely fabricated.
import { createServer } from 'node:http'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, extname, join, normalize, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BrokerGateway } from './gateway-tools.mjs'
import { loadPlugins } from './plugin-registry.mjs'
import { loadConfig } from './plugin-config.mjs'
import { loadPluginIndex } from './plugin-index.mjs'
import { readMcpRequests } from './mcp-request-log.mjs'
import { DATA_DIR } from './store.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATIC_DIR = join(HERE, 'hub')
const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return '0.0.0' }
})()

export const DEFAULT_PORT = 7788
export const DEFAULT_HOST = '127.0.0.1'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
}

const json = (res, status, body) => {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(text)
}

/** Read a JSON body with a hard size cap (the API only takes small payloads). */
function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

/** Serve a file from ./hub, refusing anything that escapes the directory. */
function serveStatic(res, urlPath) {
  const relative = normalize(decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath)).replace(/^([/\\])+/, '')
  const target = join(STATIC_DIR, relative)
  if (!target.startsWith(STATIC_DIR + sep) && target !== STATIC_DIR) {
    res.writeHead(403).end('forbidden')
    return
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
    return
  }
  const ext = extname(target).toLowerCase()
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=60',
    'x-content-type-options': 'nosniff',
  })
  res.end(readFileSync(target))
}

/** Human labels for known tools so the request log reads like a product. */
const TOOL_LABELS = {
  state: '账本状态', summary: '资产汇总', analysis: '组合分析', digest: '每日摘要',
  list_connectors: '列连接器', list_accounts: '列账户', fetch_snapshot: '取快照',
  list_plugins: '列插件', get_accounts_overview: '账户概览', get_positions: '合并持仓',
}

export function toolLabel(name) {
  const raw = String(name || '')
  const known = TOOL_LABELS[raw]
  if (known) return known
  if (raw.includes('__')) {
    const [plugin, tool] = raw.split('__')
    return `${plugin} · ${tool}`
  }
  return raw
}

/**
 * Build the hub's data layer. In demo mode the same shape is served from
 * fixtures, so the UI has exactly one contract to render.
 */
export async function createHubData({ dataDir = DATA_DIR, env = process.env, demo = false } = {}) {
  if (demo) {
    const demoData = await import('./fixtures/demo-data.mjs')
    const data = demoData.createDemoData()
    // Demo mode still shows the Discover page, from the bundled index only.
    data.indexCache = { url: null, at: 0, value: null }
    return data
  }
  const config = loadConfig(dataDir)
  const registry = await loadPlugins({ dataDir, env, config })
  // The console shows health up front, so give background probes a moment.
  // Still bounded: a hanging upstream must not hold the page hostage.
  await registry.waitForProbes({ timeoutMs: 5000 })
  const gateway = new BrokerGateway({ registry, config, dataDir, env })
  gateway.version = VERSION
  return { gateway, registry, dataDir, demo: false, env, indexCache: { url: null, at: 0, value: null } }
}

/** Routes. Kept tiny on purpose: the UI needs six reads and two writes. */
export function createHubServer({ data, demo = false } = {}) {
  const { gateway, registry, dataDir } = data
  const env = data.env || process.env
  const indexCache = data.indexCache || (data.indexCache = { url: null, at: 0, value: null })

  async function overviewPayload({ refresh = false } = {}) {
    const accounts = await gateway.accounts({ refresh })
    const overview = gateway.overview(accounts)
    return {
      ...overview,
      plugins: registry.list(),
      demo,
      version: VERSION,
      baseCurrency: gateway.config?.baseCurrency || 'CNY',
      accounts: accounts.map((account) => ({
        id: account.id,
        connector: account.connector,
        connectorName: account.connectorName,
        label: account.label,
        transport: account.transport,
        currency: account.currency,
        ok: account.ok,
        queriedAt: account.queriedAt || null,
        complete: account.complete ?? null,
        warnings: account.warnings || [],
        sourceTotals: account.sourceTotals || null,
        positionCount: (account.holdings || []).length,
        ...(account.ok ? {} : { error: account.error }),
      })),
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`)
    const path = url.pathname
    try {
      if (path === '/api/health') {
        return json(res, 200, { ok: true, demo, version: VERSION })
      }
      if (path === '/api/overview') {
        return json(res, 200, await overviewPayload({ refresh: url.searchParams.get('refresh') === '1' }))
      }
      if (path === '/api/accounts') {
        const accounts = await gateway.accounts({ connector: url.searchParams.get('connector') || null, refresh: url.searchParams.get('refresh') === '1' })
        return json(res, 200, { accounts })
      }
      if (path === '/api/positions') {
        const payload = await gateway.dispatch('get_positions', {
          ...(url.searchParams.get('connector') ? { connector: url.searchParams.get('connector') } : {}),
          ...(url.searchParams.get('account') ? { account: url.searchParams.get('account') } : {}),
          ...(url.searchParams.get('currency') ? { currency: url.searchParams.get('currency') } : {}),
          ...(url.searchParams.get('includeCash') === '1' ? { includeCash: true } : {}),
        })
        return json(res, 200, payload)
      }
      if (path === '/api/plugins') {
        if (req.method === 'GET') {
          return json(res, 200, {
            plugins: registry.list(),
            warnings: registry.warnings || [],
            pluginsDir: registry.pluginsDir,
            installDir: join(dataDir, 'plugins'),
            configPath: registry.config ? join(dataDir, 'openbroker.config.json') : null,
            // The page polls this; the revision lets the UI skip a repaint when
            // nothing actually changed (watcher-driven reloads bump it).
            revision: registry.revision || 0,
            watching: Boolean(registry.watcher?.active),
          })
        }
        if (req.method === 'POST') {
          if (demo) return json(res, 403, { error: { code: 'demo-mode', message: '演示模式下不写入任何配置' } })
          const body = await readJson(req)
          const action = String(body.action || '')
          if (action === 'toggle') {
            const plugin = await registry.setEnabled(String(body.id || ''), body.enabled !== false)
            await registry.waitForProbes({ timeoutMs: 5000 })
            return json(res, 200, { plugin: registry.get(plugin.id) || plugin, plugins: registry.list() })
          }
          // 'add' keeps its original meaning (any spec, installed if needed);
          // 'install' is the same call under the name the Discover page uses.
          if (action === 'add' || action === 'install') {
            const plugin = await registry.addPlugin(String(body.source || ''))
            await registry.waitForProbes({ timeoutMs: 5000 })
            return json(res, 200, { plugin: registry.get(plugin.id) || plugin, plugins: registry.list() })
          }
          if (action === 'update') {
            const result = await registry.updatePlugin(String(body.id || ''))
            await registry.waitForProbes({ timeoutMs: 5000 })
            const plugin = result.plugin ? (registry.get(result.plugin.id) || result.plugin) : null
            return json(res, 200, { ...result, plugin, plugins: registry.list() })
          }
          if (action === 'remove') {
            const result = await registry.removePlugin(String(body.id || ''))
            return json(res, 200, { ...result, plugins: registry.list() })
          }
          return json(res, 400, { error: { code: 'bad-request', message: `未知操作：${action || '(空)'}` } })
        }
        return json(res, 405, { error: { code: 'method-not-allowed', message: '只支持 GET / POST' } })
      }
      if (path === '/api/requests') {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 25))
        const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0)
        const tool = url.searchParams.get('tool') || undefined
        const status = url.searchParams.get('status') || undefined
        const page = readMcpRequests(dataDir, { limit, offset, tool, status })
        return json(res, 200, {
          ...page,
          entries: page.entries.map((row) => ({ ...row, label: toolLabel(row.tool) })),
        })
      }
      if (path === '/api/discover') {
        // The index is data, never an instruction: this endpoint only reads it,
        // and installing goes through POST /api/plugins like any other add.
        const index = await loadPluginIndex({ env, demo, cache: indexCache })
        const installed = new Set(registry.list().map((plugin) => plugin.id))
        return json(res, 200, {
          ...index,
          installed: [...installed],
          demo,
        })
      }
      if (path === '/api/tools') {
        return json(res, 200, { tools: (await gateway.tools()).map((tool) => ({ name: tool.name, description: tool.description, label: toolLabel(tool.name) })) })
      }
      if (path.startsWith('/api/')) {
        return json(res, 404, { error: { code: 'not-found', message: `未知接口：${path}` } })
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' }).end('method not allowed')
        return
      }
      return serveStatic(res, path)
    } catch (error) {
      // Map the gateway's error codes onto HTTP: "not found" is the caller's
      // mistake (404), a rejected argument is theirs too (400), everything else
      // is ours (500) and gets logged.
      const code = String(error?.code || 'internal-error')
      const status = Number(error?.status)
        || ({ 'not-found': 404, 'unknown-plugin': 404, 'bad-request': 400, 'bad-plugin': 400, 'not-updateable': 400, conflict: 409 })[code]
        || 500
      if (status >= 500) process.stderr.write(`[hub] ${req.method} ${path}: ${String(error?.stack || error)}\n`)
      return json(res, status, { error: { code, message: String(error?.message || error) } })
    }
  })
  // Closing the server releases the file watcher and any upstream child
  // process; a leftover fs.watch handle would keep the host process alive.
  server.on('close', () => { void registry.close?.() })
  return server
}

export async function startHub({ port = DEFAULT_PORT, host = DEFAULT_HOST, demo = process.env.OPENBROKER_DEMO === '1', dataDir = DATA_DIR, env = process.env } = {}) {
  const data = await createHubData({ dataDir, env, demo })
  const server = createHubServer({ data, demo })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const address = server.address()
  const shown = typeof address === 'object' && address ? address.port : port
  return { server, url: `http://${host}:${shown}`, data, port: shown }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const demoFlag = args.includes('--demo')
  const portArg = args.find((arg) => /^--port=/.test(arg))
  const port = Number(portArg ? portArg.split('=')[1] : (process.env.OPENBROKER_PORT || process.env.PORT || DEFAULT_PORT))
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write('open-broker hub: 端口无效（用 OPENBROKER_PORT 或 --port=7788 指定）\n')
    process.exit(1)
  }
  startHub({ port, demo: demoFlag || process.env.OPENBROKER_DEMO === '1' })
    .then(({ url, data: hubData }) => {
      const mode = hubData.demo ? ' (demo)' : ''
      process.stdout.write(`open-broker hub${mode} → ${url}\n`)
      process.stdout.write(hubData.demo
        ? '演示数据：全部为假数据，不读取任何账户，也不写入配置。\n'
        : `数据目录：${DATA_DIR}\n`)
    })
    .catch((error) => {
      process.stderr.write('open-broker hub failed: ' + String(error?.message || error) + '\n')
      process.exitCode = 1
    })
}
