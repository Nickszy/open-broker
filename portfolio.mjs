// Cross-account aggregation: accounts → snapshots → one ledger view.
//
// Everything here is read-only and derived from `fetch_snapshot` calls made
// through the plugin registry. Amounts in different currencies are never added
// together: totals are reported per currency, plus one optional converted total
// when the user configured FX rates in openbroker.config.json.
import { normalizeSnapshot } from './snapshot-schema.mjs'
import { isAuthFailure } from './auth-errors.mjs'
import { secretsFor } from './secrets.mjs'
import { applySourceDefaults, resolveTransport } from './source-defaults.mjs'

const CASH_MARKETS = new Set(['CASH'])
const round2 = (n) => Math.round(n * 100) / 100

export const isCash = (holding) => CASH_MARKETS.has(String(holding?.market || '').toUpperCase())
  || String(holding?.assetClass || '').toLowerCase() === 'cash'

/**
 * Value one holding in its own currency.
 * Price precedence mirrors quotes.valuationPrice: broker price first, then cost.
 * `priced` says whether the market value is a real quote or a cost estimate —
 * the UI must not pretend a cost estimate is a live mark.
 */
export function valueHolding(holding) {
  const qty = Number(holding?.qty)
  if (!Number.isFinite(qty)) return { price: null, marketValue: null, priced: false }
  if (isCash(holding)) {
    return { price: 1, marketValue: qty, priced: false }
  }
  // `Number(null)` is 0, so a missing price must be rejected before coercion:
  // treating null as 0 would quietly value every unpriced holding at zero.
  const pick = (value) => {
    if (value === null || value === undefined || value === '') return null
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  const quoted = pick(holding?.manualPrice)
  const cost = pick(holding?.avgCost)
  const price = quoted ?? cost
  if (price === null) return { price: null, marketValue: null, priced: false }
  return {
    price,
    marketValue: round2(qty * price),
    priced: quoted !== null,
  }
}

function accountKey(connectorId, source, index) {
  const accountId = source?.brokerAccountId || source?.portfolioId
  return accountId ? `${connectorId}:${accountId}` : `${connectorId}:${index + 1}`
}

/**
 * Fetch every configured account. Each entry resolves independently: one failing
 * broker never hides the rest, and an auth failure is labelled as such.
 */
export async function fetchAccounts({ registry, config, env = process.env, logger = () => {} }) {
  const configured = Array.isArray(config?.accounts) ? config.accounts : []
  const results = []
  for (const [index, account] of configured.entries()) {
    const started = Date.now()
    const connectorId = account.connector
    const connector = registry.getConnector(connectorId)
    const base = {
      id: account.id || accountKey(connectorId, account.source, index),
      connector: connectorId,
      connectorName: connector?.name || connectorId,
      label: account.label || connector?.label || connectorId,
      transport: account.transport || connector?.defaultTransport || null,
      currency: account.source?.currency || null,
    }
    if (!connector) {
      results.push({ ...base, ok: false, error: { code: 'unknown-connector', message: `连接器 ${connectorId} 未启用或不存在` }, holdings: [] })
      continue
    }
    const transportId = account.transport && connector.transports[account.transport]
      ? account.transport
      : connector.defaultTransport
    const transport = connector.transports[transportId]
    if (!transport || typeof transport.fetchSnapshot !== 'function') {
      results.push({ ...base, ok: false, error: { code: 'unsupported-operation', message: `${connectorId}/${transportId} 不支持取快照` }, holdings: [] })
      continue
    }
    try {
      const source = applySourceDefaults(connectorId, transportId, account.source || {})
      const secrets = secretsFor(connectorId, env, connector.secretEnv || null)
      const raw = await transport.fetchSnapshot(source, secrets)
      const snapshot = normalizeSnapshot(raw)
      results.push({
        ...base,
        ok: true,
        transport: transportId,
        queriedAt: snapshot.queriedAt,
        complete: snapshot.complete,
        warnings: snapshot.warnings,
        sourceTotals: snapshot.sourceTotals || null,
        currency: account.source?.currency || snapshot.sourceTotals?.currency || null,
        holdings: snapshot.holdings,
        durationMs: Date.now() - started,
      })
    } catch (error) {
      const message = String(error?.message || error).slice(0, 400)
      logger(`${connectorId}: ${message}`)
      results.push({
        ...base,
        ok: false,
        transport: transportId,
        error: {
          code: String(error?.code || (isAuthFailure(message) ? 'auth-failure' : 'broker-error')),
          message,
        },
        holdings: [],
        durationMs: Date.now() - started,
      })
    }
  }
  return results
}

/** Sum cash per currency across accounts. Never adds across currencies. */
export function cashByCurrency(accounts) {
  const totals = {}
  for (const account of accounts) {
    for (const holding of account.holdings || []) {
      if (!isCash(holding)) continue
      const currency = String(holding.currency || 'CNY').toUpperCase()
      totals[currency] = (totals[currency] || 0) + Number(holding.qty || 0)
    }
  }
  for (const key of Object.keys(totals)) totals[key] = round2(totals[key])
  return totals
}

/** Market value per currency across accounts (cash included). */
export function valueByCurrency(accounts) {
  const totals = {}
  for (const account of accounts) {
    for (const holding of account.holdings || []) {
      const { marketValue } = valueHolding(holding)
      if (marketValue === null) continue
      const currency = String(holding.currency || 'CNY').toUpperCase()
      totals[currency] = (totals[currency] || 0) + marketValue
    }
  }
  for (const key of Object.keys(totals)) totals[key] = round2(totals[key])
  return totals
}

/**
 * Convert per-currency totals to the base currency. Currencies with no
 * configured rate stay unconverted and are listed in `missingRates` — the caller
 * must show them rather than quietly dropping the amount.
 */
export function convertTotals(byCurrency, { baseCurrency = 'CNY', fx = {} } = {}) {
  const rates = { ...fx, [baseCurrency]: 1 }
  let total = 0
  const converted = {}
  const missingRates = []
  for (const [currency, amount] of Object.entries(byCurrency)) {
    const rate = Number(rates[currency])
    if (!Number.isFinite(rate) || rate <= 0) {
      missingRates.push(currency)
      continue
    }
    converted[currency] = { amount, rate, base: round2(amount * rate) }
    total += amount * rate
  }
  return {
    baseCurrency,
    total: round2(total),
    byCurrency: converted,
    missingRates: missingRates.sort(),
    complete: missingRates.length === 0,
  }
}

/**
 * Merge holdings across accounts by (market, symbol, currency) so the same stock
 * held in two brokers is one row that still names both accounts.
 */
export function mergePositions(accounts, { includeCash = false } = {}) {
  const rows = new Map()
  for (const account of accounts) {
    for (const holding of account.holdings || []) {
      const cash = isCash(holding)
      if (cash && !includeCash) continue
      const currency = String(holding.currency || 'CNY').toUpperCase()
      const key = `${holding.market}|${holding.symbol}|${currency}`
      const { price, marketValue, priced } = valueHolding(holding)
      const existing = rows.get(key)
      if (existing) {
        existing.qty = round2(existing.qty + Number(holding.qty || 0))
        existing.marketValue = existing.marketValue === null || marketValue === null
          ? null
          : round2(existing.marketValue + marketValue)
        if (!existing.accounts.some((a) => a.id === account.id)) {
          existing.accounts.push({ id: account.id, label: account.label, connector: account.connector })
        }
        // A row is only "live priced" if at least one leg was broker-priced.
        existing.priced = existing.priced || priced
        continue
      }
      rows.set(key, {
        symbol: holding.symbol,
        name: holding.name,
        market: holding.market,
        assetClass: holding.assetClass,
        currency,
        qty: round2(Number(holding.qty || 0)),
        price,
        marketValue,
        priced,
        accounts: [{ id: account.id, label: account.label, connector: account.connector }],
      })
    }
  }
  return [...rows.values()].sort(comparePositions)
}

function comparePositions(a, b) {
  const av = a.marketValue ?? -Infinity
  const bv = b.marketValue ?? -Infinity
  if (bv !== av) return bv - av
  return String(a.symbol).localeCompare(String(b.symbol))
}

/** The overview the hub renders and `get_accounts_overview` returns. */
export function buildOverview({ accounts, config = {}, fetchedAt = new Date().toISOString() }) {
  const cash = cashByCurrency(accounts)
  const value = valueByCurrency(accounts)
  const conversion = convertTotals(value, { baseCurrency: config.baseCurrency || 'CNY', fx: config.fx || {} })
  const positions = mergePositions(accounts, { includeCash: false })
  const errors = accounts.filter((a) => !a.ok).map((a) => ({
    account: a.id, connector: a.connector, code: a.error?.code, message: a.error?.message,
  }))
  return {
    fetchedAt,
    baseCurrency: conversion.baseCurrency,
    totalValue: conversion.total,
    totalComplete: conversion.complete,
    missingRates: conversion.missingRates,
    valueByCurrency: conversion.byCurrency,
    cashByCurrency: cash,
    positions,
    accountCount: accounts.length,
    connectedCount: accounts.filter((a) => a.ok).length,
    positionCount: positions.length,
    errors,
  }
}
