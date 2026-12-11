// Aggregation math: never add across currencies, keep every leg traceable.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  valueHolding, cashByCurrency, valueByCurrency, convertTotals, mergePositions, buildOverview,
} from './portfolio.mjs'

const cash = (currency, qty) => ({ symbol: `CASH:${currency}`, name: `${currency} cash`, market: 'CASH', assetClass: 'cash', currency, qty, avgCost: 1, manualPrice: 1 })
const stock = (symbol, currency, qty, price, extra = {}) => ({ symbol, name: symbol, market: 'US', assetClass: 'stock', currency, qty, avgCost: price, manualPrice: price, ...extra })

function account(id, holdings) {
  return { id, connector: 'demo', label: id, holdings, ok: true }
}

test('valueHolding：现金按原额计，股票用现价，缺现价回落成本并标记非报价', () => {
  assert.deepEqual(valueHolding(cash('USD', 100)), { price: 1, marketValue: 100, priced: false })
  assert.deepEqual(valueHolding(stock('AAPL', 'USD', 2, 190)), { price: 190, marketValue: 380, priced: true })
  const noPrice = valueHolding({ symbol: 'X', market: 'US', assetClass: 'stock', currency: 'USD', qty: 3, avgCost: 10, manualPrice: null })
  assert.deepEqual(noPrice, { price: 10, marketValue: 30, priced: false })
  assert.deepEqual(valueHolding({ symbol: 'X', market: 'US', assetClass: 'stock', currency: 'USD', qty: 3, avgCost: null, manualPrice: null }), { price: null, marketValue: null, priced: false })
})

test('cashByCurrency：同币种相加，不同币种各记一行', () => {
  const accounts = [
    account('a', [cash('USD', 100), cash('HKD', 500)]),
    account('b', [cash('USD', 50.5), cash('CNY', 1000)]),
  ]
  assert.deepEqual(cashByCurrency(accounts), { USD: 150.5, HKD: 500, CNY: 1000 })
})

test('valueByCurrency：市值含现金，跨账户按币种合计', () => {
  const accounts = [
    account('a', [stock('AAPL', 'USD', 2, 100), cash('USD', 25)]),
    account('b', [stock('AAPL', 'USD', 1, 100), stock('0700', 'HKD', 100, 3)]),
  ]
  assert.deepEqual(valueByCurrency(accounts), { USD: 325, HKD: 300 })
})

test('convertTotals：缺汇率的币种单列，绝不静默并入总额', () => {
  const result = convertTotals({ USD: 100, HKD: 100 }, { baseCurrency: 'CNY', fx: { USD: 7.1 } })
  assert.equal(result.baseCurrency, 'CNY')
  assert.equal(result.total, 710)
  assert.deepEqual(result.missingRates, ['HKD'])
  assert.equal(result.complete, false)
  // byCurrency 只收「已换算」的币种：没有汇率的 HKD 不进总额，也不伪装成已折算。
  assert.deepEqual(Object.keys(result.byCurrency), ['USD'])
  assert.equal(result.byCurrency.USD.base, 710)
  // 基准币种自身按 1 计
  const withBase = convertTotals({ CNY: 10, USD: 2 }, { baseCurrency: 'CNY', fx: { USD: 7 } })
  assert.equal(withBase.total, 24)
  assert.equal(withBase.complete, true)
})

test('mergePositions：同一证券跨账户合并，账户标记全部保留', () => {
  const accounts = [
    account('futu', [stock('AAPL', 'USD', 2, 100)]),
    account('lb', [stock('AAPL', 'USD', 3, 100), stock('MSFT', 'USD', 1, 400)]),
  ]
  const rows = mergePositions(accounts)
  assert.equal(rows.length, 2)
  const apple = rows.find((row) => row.symbol === 'AAPL')
  assert.equal(apple.qty, 5)
  assert.equal(apple.marketValue, 500)
  assert.deepEqual(apple.accounts.map((a) => a.id).sort(), ['futu', 'lb'])
  assert.equal(rows[0].symbol, 'AAPL', '按市值排序')
})

test('mergePositions：默认不含现金，includeCash 时才出现', () => {
  const accounts = [account('a', [stock('AAPL', 'USD', 1, 10), cash('USD', 5)])]
  assert.deepEqual(mergePositions(accounts).map((row) => row.symbol), ['AAPL'])
  assert.deepEqual(mergePositions(accounts, { includeCash: true }).map((row) => row.symbol).sort(), ['AAPL', 'CASH:USD'])
})

test('buildOverview：总额、缺失汇率、错误清单与账户计数一致', () => {
  const accounts = [
    account('good', [stock('AAPL', 'USD', 1, 10), cash('USD', 90)]),
    { id: 'bad', connector: 'ib', label: 'IB', ok: false, holdings: [], error: { code: 'auth-failure', message: 'token expired' } },
  ]
  const overview = buildOverview({ accounts, config: { baseCurrency: 'CNY', fx: { USD: 7 } }, fetchedAt: '2026-01-01T00:00:00.000Z' })
  assert.equal(overview.totalValue, 700)
  assert.equal(overview.totalComplete, true)
  assert.equal(overview.accountCount, 2)
  assert.equal(overview.connectedCount, 1)
  assert.equal(overview.positionCount, 1)
  assert.deepEqual(overview.errors, [{ account: 'bad', connector: 'ib', code: 'auth-failure', message: 'token expired' }])
  assert.deepEqual(overview.cashByCurrency, { USD: 90 })
})

test('buildOverview：没有账户时不报错，总额为 0', () => {
  const overview = buildOverview({ accounts: [], config: { baseCurrency: 'CNY', fx: {} } })
  assert.equal(overview.totalValue, 0)
  assert.equal(overview.accountCount, 0)
  assert.deepEqual(overview.positions, [])
  assert.deepEqual(overview.errors, [])
})
