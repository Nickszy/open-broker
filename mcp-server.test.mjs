// open-broker stdio server 冒烟：以子进程方式喂换行 JSON-RPC，
// 覆盖 initialize / tools/list / list_connectors / 参数拒绝 / 账本空状态 / 请求记录落盘。
// 不连真实券商：子进程环境指向临时数据目录，不设任何凭据变量。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const serverPath = join(here, 'mcp-server.mjs')

function runServer(messages, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), 'open-broker-test-'))
    const childEnv = { ...process.env, DSH_PORTFOLIO_DIR: dir, ...env }
    // 明确不带上游凭据与请求日志覆盖，保证用例环境干净
    for (const key of Object.keys(childEnv)) {
      if (/^(THS|FUTU|LONGBRIDGE|QIEMAN|TIGER|FOSUN|IB|SCHWAB)_/.test(key) || key === 'DSH_MCP_REQUESTS_FILE') delete childEnv[key]
    }
    Object.assign(childEnv, env)
    const child = spawn(process.execPath, [serverPath], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('server timeout\nstdout:\n' + stdout + '\nstderr:\n' + stderr)) }, 20000)
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (code) => {
      clearTimeout(timer)
      const lines = stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line))
      resolve({ lines, stderr, code, dir })
    })
    for (const message of messages) child.stdin.write(JSON.stringify(message) + '\n')
    child.stdin.end()
  })
}

test('stdio: initialize + tools/list 暴露账本四工具、连接器三工具与聚合三工具', async () => {
  const { lines, dir } = await runServer([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 3, method: 'ping' },
  ])
  try {
    assert.equal(lines.length, 3, '通知不应有响应')
    assert.equal(lines[0].result.serverInfo.name, 'open-broker')
    const names = lines[1].result.tools.map((t) => t.name).sort()
    // 既有工具名与参数保持不变；本轮新增聚合三工具（插件清单 / 账户概览 / 合并持仓）。
    for (const required of ['analysis', 'digest', 'fetch_snapshot', 'list_accounts', 'list_connectors', 'state', 'summary']) {
      assert.ok(names.includes(required), `缺少工具 ${required}`)
    }
    assert.deepEqual(names, ['analysis', 'digest', 'fetch_snapshot', 'get_accounts_overview', 'get_positions', 'list_accounts', 'list_connectors', 'list_plugins', 'state', 'summary'])
    assert.ok(!names.some((n) => /order|trade|buy|sell|place/i.test(n)), 'tools/list 不得出现交易工具')
    const listAccounts = lines[1].result.tools.find((t) => t.name === 'list_accounts')
    assert.deepEqual(listAccounts.inputSchema.required, ['connector'])
    assert.deepEqual(lines[2].result, {})
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('list_connectors 无凭据可读；凭据类参数被拒绝；未知工具报错', async () => {
  const { lines, dir } = await runServer([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_connectors', arguments: {} } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fetch_snapshot', arguments: { connector: 'futu', source: { brokerAccountId: '123', accessToken: 'should-be-rejected' } } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'no-such-tool', arguments: {} } },
  ])
  try {
    assert.equal(lines[0].result.isError, false)
    const connectors = lines[0].result.structuredContent.connectors
    assert.deepEqual(connectors.map((c) => c.id).sort(), ['fosun', 'futu', 'ib', 'longbridge', 'qieman', 'schwab', 'ths', 'tiger'])
    assert.equal(lines[1].result.isError, true)
    assert.match(lines[1].result.content[0].text, /环境变量/)
    assert.ok(!JSON.stringify(lines[1]).includes('should-be-rejected'), '传入的假令牌不得回显')
    assert.equal(lines[2].result.isError, true)
    assert.match(lines[2].result.content[0].text, /未知工具/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('账本 state 工具在空数据目录上返回空摘要，且请求记录落盘', async () => {
  const { lines, dir } = await runServer([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'state', arguments: {} } },
  ])
  try {
    assert.equal(lines[0].result.isError, false, JSON.stringify(lines[0]))
    const data = lines[0].result.structuredContent
    assert.deepEqual(data.holdings, [])
    assert.deepEqual(data.accountsBrief, [])
    assert.ok(data.summary && data.metrics)
    const logFile = join(dir, 'mcp-requests.jsonl')
    assert.ok(existsSync(logFile), '应写请求记录')
    const row = JSON.parse(readFileSync(logFile, 'utf8').trim().split('\n').at(-1))
    assert.equal(row.tool, 'state')
    assert.equal(row.ok, true)
    assert.equal(typeof row.durationMs, 'number')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
