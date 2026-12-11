#!/usr/bin/env node
// open-broker — plugin-based broker aggregation + read-only MCP stdio server.
//
// Tool surface (read-only; there is no order path anywhere in this repo):
//  - ledger:   state / summary / analysis / digest — unchanged names and
//              parameters, reading ledger.json inside the data directory.
//  - brokers:  list_connectors / list_accounts / fetch_snapshot — go straight to
//              each broker's official channel through the plugin registry.
//  - aggregate: list_plugins / get_accounts_overview / get_positions — across
//              every configured account.
//  - passthrough: `<pluginId>__<tool>` from MCP plugins, forwarded to the
//              upstream server and logged like any other call.
//
// Credentials come from the environment only (see SECRET_ENV and README): tool
// arguments accept non-secret configuration fields exclusively, and any other
// key is rejected before it reaches an adapter.
//
// Every tools/call appends one masked line to mcp-requests.jsonl
// (mcp-request-log.mjs); a failed write never fails the call.
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { BrokerGateway } from './gateway-tools.mjs'
import { loadPlugins } from './plugin-registry.mjs'
import { loadConfig } from './plugin-config.mjs'
import { SECRET_ENV, secretsFor } from './secrets.mjs'
import { DATA_DIR } from './store.mjs'

const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return '0.0.0' }
})()

export { SECRET_ENV, secretsFor }

/** Build a gateway with the default discovery sources. */
export async function createGateway({ dataDir = DATA_DIR, env = process.env, logger = (line) => process.stderr.write(line + '\n') } = {}) {
  const config = loadConfig(dataDir)
  const registry = await loadPlugins({ dataDir, env, config })
  const gateway = new BrokerGateway({ registry, config, dataDir, env, logger })
  gateway.version = VERSION
  return gateway
}

/** Kept for callers that import the old helper: one message in, one out. */
let defaultGateway = null
async function gatewayFor(message) {
  if (!defaultGateway) defaultGateway = await createGateway()
  return defaultGateway.handleMessage(message)
}

export async function handleMessage(msg) {
  return gatewayFor(msg)
}

export async function runStdioServer({ input = process.stdin, output = process.stdout, gateway = null } = {}) {
  const active = gateway || await createGateway()
  const rl = createInterface({ input, crlfDelay: Infinity })
  for await (const line of rl) {
    const text = line.trim()
    if (!text) continue
    let msg
    try { msg = JSON.parse(text) } catch {
      output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n')
      continue
    }
    const response = await active.handleMessage(msg)
    if (response) output.write(JSON.stringify(response) + '\n')
  }
  await active.registry.closeUpstreams()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runStdioServer().catch((error) => {
    process.stderr.write('open-broker mcp-server failed: ' + String(error?.message || error) + '\n')
    process.exitCode = 1
  })
}
