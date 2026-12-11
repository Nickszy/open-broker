// Test fixture helpers: build throwaway plugin directories on disk.
//
// Nothing here touches the network or a real broker. The native fixture returns
// a fixed two-account, three-holding snapshot so aggregation math is checkable
// by hand; the MCP fixture points at fixtures/fake-upstream-mcp.mjs.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const FAKE_UPSTREAM = join(here, 'fake-upstream-mcp.mjs')

export function makeTempRoot(prefix = 'open-broker-plugins-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** A native plugin that needs no credentials and returns a fixed snapshot. */
export function writeNativePlugin(root, { id = 'demo-bank', name = 'Demo Bank', broken = false, trading = false } = {}) {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({
    id,
    name,
    version: '0.1.0',
    description: 'Fixture native connector (no network, fake data).',
    type: 'native',
    entry: './index.mjs',
    trading,
  }, null, 2))
  writeFileSync(join(dir, 'index.mjs'), broken
    ? `export default (() => { throw new Error('fixture exploded on purpose') })()\n`
    : `const SNAPSHOT = {
  complete: true,
  queriedAt: '2026-01-02T03:04:05.000Z',
  warnings: [],
  holdings: [
    { symbol: '600519', name: 'Kweichow Moutai', market: 'CN', assetClass: 'stock', currency: 'CNY', qty: 10, avgCost: 1500, manualPrice: 1600 },
    { symbol: '000001', name: 'Ping An Bank', market: 'CN', assetClass: 'stock', currency: 'CNY', qty: 200, avgCost: 10, manualPrice: 11 },
    { symbol: 'CASH:CNY', name: 'CNY cash', market: 'CASH', assetClass: 'cash', currency: 'CNY', qty: 25000, avgCost: 1, manualPrice: 1 },
  ],
}

export default {
  id: ${JSON.stringify(id)},
  label: ${JSON.stringify(name)},
  name: ${JSON.stringify(name)},
  description: 'Fixture native connector.',
  defaultTransport: 'native',
  accountIdField: 'brokerAccountId',
  connectCurrency: () => 'CNY',
  transports: {
    native: {
      async listAccounts() {
        return { accounts: [{ id: 'fixture-account', name: 'Fixture Account', currency: 'CNY' }], warnings: [] }
      },
      async fetchSnapshot() {
        return SNAPSHOT
      },
    },
  },
}
`)
  return dir
}

/** An MCP passthrough plugin pointing at the local fake upstream server. */
export function writeMcpPlugin(root, { id = 'fixture-mcp', deny = [], allow = [], brokenEntry = false } = {}) {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({
    id,
    name: 'Fixture Broker MCP',
    version: '0.1.0',
    description: 'Fixture MCP passthrough (local stdio server).',
    type: 'mcp',
    command: process.execPath,
    args: [brokenEntry ? join(here, 'does-not-exist.mjs') : FAKE_UPSTREAM],
    ...(deny.length || allow.length ? { tools: { ...(allow.length ? { allow } : {}), ...(deny.length ? { deny } : {}) } } : {}),
  }, null, 2))
  return dir
}

/** A directory whose manifest is invalid JSON — the "bad plugin" isolation case. */
export function writeBrokenPlugin(root, { id = 'broken-plugin' } = {}) {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), '{ "id": "broken-plugin", ')
  return dir
}

/** A manifest that is valid JSON but violates the schema (no entry). */
export function writeInvalidManifest(root, { id = 'invalid-manifest' } = {}) {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id, name: 'Invalid', type: 'native' }))
  return dir
}
