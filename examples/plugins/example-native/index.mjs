// Example native plugin: the smallest thing that satisfies the contract.
//
// Copy this directory, rename the id in plugin.json and below, and replace the
// two transport functions with calls to your broker. Nothing here touches the
// network — the numbers are fixed so the shape is easy to read.
//
// Rules the loader enforces are in docs/PLUGINS.md: the id must match the
// manifest, at least one transport, each with listAccounts or fetchSnapshot.
export default {
  id: 'example-native',
  label: '示例原生插件',
  name: '示例原生插件',
  description: '样板插件：固定的假持仓，不发网络请求。',
  defaultTransport: 'native',
  accountIdField: 'brokerAccountId',

  transports: {
    native: {
      // Return the accounts this credential can see. Never return a secret.
      async listAccounts() {
        return { accounts: [{ id: 'example-main', name: '示例账户', currency: 'CNY' }], warnings: [] }
      },

      // Return a raw snapshot; the gateway normalizes and validates it.
      // Do not sum different currencies, and mark cash as assetClass 'cash'.
      async fetchSnapshot() {
        return {
          complete: true,
          queriedAt: new Date().toISOString(),
          warnings: ['这是示例数据，不是真实持仓。'],
          holdings: [
            { symbol: '600519', name: '贵州茅台', market: 'CN', assetClass: 'stock', currency: 'CNY', qty: 10, avgCost: 1500, manualPrice: 1600 },
            { symbol: 'CASH:CNY', name: '人民币现金', market: 'CASH', assetClass: 'cash', currency: 'CNY', qty: 25000, avgCost: 1, manualPrice: 1 },
          ],
        }
      },
    },
  },
}
