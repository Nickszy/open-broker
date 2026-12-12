// Example MCP upstream: a minimal stdio MCP server the example-mcp plugin
// points at. It answers initialize / tools/list / tools/call for one read-only
// tool with fixed data — no network, no credentials, no writes.
//
// A real plugin would replace `command`/`args` in plugin.json with its own
// server (`npx -y some-broker-mcp`) or switch to a remote `url`.
import { createInterface } from 'node:readline'

const TOOLS = [
  {
    name: 'get_balances',
    description: '示例：返回固定余额（只读）。',
    inputSchema: { type: 'object', properties: { currency: { type: 'string' } }, additionalProperties: false },
  },
]

const BALANCES = [
  { currency: 'CNY', cash: 12000 },
  { currency: 'USD', cash: 1800 },
]

const reply = (message) => { process.stdout.write(JSON.stringify(message) + '\n') }

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  let message
  try { message = JSON.parse(text) } catch { return }
  const { id, method, params } = message
  if (method === 'initialize') {
    reply({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'example-mcp-upstream', version: '0.1.0' } } })
    return
  }
  if (method === 'notifications/initialized') return
  if (method === 'tools/list') {
    reply({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    return
  }
  if (method === 'tools/call') {
    const name = params?.name
    if (name !== 'get_balances') {
      reply({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${name}` } })
      return
    }
    const currency = params?.arguments?.currency ? String(params.arguments.currency).toUpperCase() : null
    const rows = currency ? BALANCES.filter((row) => row.currency === currency) : BALANCES
    reply({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(rows) }], structuredContent: { balances: rows }, isError: false } })
    return
  }
  reply({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } })
})
