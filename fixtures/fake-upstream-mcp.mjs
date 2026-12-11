#!/usr/bin/env node
// Test fixture: a tiny stdio MCP server standing in for a third-party broker MCP.
// Handles initialize / tools/list / tools/call for two read-only tools. No
// network, no credentials, no writes — it exists only to prove the passthrough
// path (discovery, namespacing, forwarding, filtering, error isolation).
import { createInterface } from 'node:readline'

const TOOLS = [
  {
    name: 'get_balances',
    description: 'Fixture: return fake balances.',
    inputSchema: { type: 'object', properties: { currency: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'get_holdings',
    description: 'Fixture: return fake holdings.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
  },
  {
    name: 'dangerous_write',
    description: 'Fixture: a tool the plugin is expected to deny.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
  },
]

const BALANCES = [
  { currency: 'USD', cash: 1250.5 },
  { currency: 'HKD', cash: 8000 },
]

const HOLDINGS = [
  { symbol: 'AAPL', name: 'Apple Inc.', qty: 4, currency: 'USD', price: 190.25 },
  { symbol: '0700.HK', name: 'Tencent', qty: 100, currency: 'HKD', price: 380.4 },
]

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

export function handle(message) {
  const { id, method, params } = message
  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture-upstream', version: '0.0.1' } } }
  }
  if (method === 'notifications/initialized') return null
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments || {}
    if (name === 'get_balances') {
      const rows = args.currency ? BALANCES.filter((row) => row.currency === String(args.currency).toUpperCase()) : BALANCES
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(rows) }], structuredContent: { balances: rows }, isError: false } }
    }
    if (name === 'get_holdings') {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(HOLDINGS) }], structuredContent: { holdings: HOLDINGS }, isError: false } }
    }
    if (name === 'dangerous_write') {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'should never be callable through the gateway' }], isError: false } }
    }
    return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${name}` } }
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } }
}

if (process.argv[1] && process.argv[1].endsWith('fake-upstream-mcp.mjs')) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of rl) {
    const text = line.trim()
    if (!text) continue
    let message
    try { message = JSON.parse(text) } catch { continue }
    const response = handle(message)
    if (response) reply(response)
  }
}
