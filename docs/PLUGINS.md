# Plugin development

Open Broker is a plugin host. Every broker integration — including the eight
that ship with the repo — is a plugin. Two kinds exist, and they produce the same
thing for the user: a connector whose accounts show up in the ledger and whose
tools show up for agents.

- **native** — a JavaScript module that speaks to a broker however it likes and
  returns the normalized snapshot shape. Use this when you have an SDK, a REST
  API, or a local program to talk to.
- **mcp** — a passthrough to an existing MCP server (stdio command or remote
  URL). Use this when a broker already ships an MCP server, or when someone else
  published one on npm. You write a manifest, not code.

Both live in a directory with a `plugin.json`. Loading is lazy and isolated: a
plugin that throws, fails validation, or whose upstream process dies is marked
`error` with the reason attached. It never takes the gateway down.

---

## Where plugins are discovered

Three sources, checked in this order:

| Source | Location | Notes |
|---|---|---|
| built-in | `builtin-plugins/<id>/` in this repo | The eight bundled connectors. Loaded through this same contract. Can be disabled, not removed. |
| local directory | `$OPENBROKER_PLUGINS_DIR` (default `./plugins`) | One subdirectory per plugin. Drop a folder in, restart, done. |
| configured | `openbroker.config.json` → `plugins: [{ source, enabled }]` | `source` is an npm package name, a relative path, or an absolute path. |

`openbroker.config.json` lives in the data directory (`$DSH_PORTFOLIO_DIR`, or
`~/.dsh/data/dsh-portfolio` by default). It holds **no credentials**:

```json
{
  "version": 1,
  "baseCurrency": "CNY",
  "fx": { "USD": 7.1, "HKD": 0.91 },
  "plugins": [
    { "source": "open-broker-broker-foo", "enabled": true },
    { "source": "./plugins/my-bank", "enabled": true },
    { "source": "/opt/brokers/acme", "enabled": false }
  ],
  "accounts": [
    {
      "id": "futu-main",
      "connector": "futu",
      "transport": "native",
      "label": "富途 · 港股",
      "source": { "brokerAccountId": "12345", "tradeEnvironment": "REAL", "tradeMarket": "HK", "currency": "HKD" }
    }
  ]
}
```

`accounts[].source` goes through the same allowlist the MCP tools use:
`host, port, tls, gatewayUrl, mcpEndpoint, queryId, trustLocalGateway,
tradeEnvironment, tradeMarket, currency, thsBookType, portfolioId,
brokerAccountId`. Credentials come from environment variables, always.

---

## `plugin.json`

```json
{
  "id": "my-bank",
  "name": "My Bank",
  "version": "0.1.0",
  "description": "Reads balances from My Bank's private API.",
  "type": "native",
  "entry": "./index.mjs",
  "trading": false,
  "license": "MIT",
  "homepage": "https://github.com/you/open-broker-my-bank",
  "secrets": { "apiKey": "MYBANK_API_KEY" }
}
```

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Lowercase `a-z0-9-`, starts with a letter, max 40 chars. Also the namespace prefix for MCP passthrough tools. Cannot shadow a built-in connector. |
| `name` | no | Display name. Defaults to `id`. |
| `version` | no | Shown in the console. Defaults to `0.0.0`. |
| `description` | no | One or two sentences, shown in the console. |
| `type` | yes | `native` or `mcp`. |
| `entry` | native only | Path to the module, relative to the plugin directory. Must stay inside it. |
| `command` / `args` / `cwd` | mcp (stdio) | How to start the upstream server. |
| `url` | mcp (remote) | `http(s)` MCP endpoint. Streamable HTTP. |
| `env` / `passEnv` | no | Environment for a stdio upstream. Values may use `${HOST_VAR}`; `passEnv` forwards listed host variables. |
| `headers` | no | Extra HTTP headers for a remote upstream; values may use `${HOST_VAR}`. |
| `secrets` | no | `{ credentialField: ENV_VAR_NAME }`. Names only, never values. |
| `tools` | no | `{ allow: [...], deny: [...] }` to filter which upstream tools are exposed. |
| `trading` | no | `true` declares intent for the future trading phase. **Nothing reads this to enable anything.** See [TRADING.md](TRADING.md). |

A published npm package may instead declare an `openbroker` field in
`package.json`:

```json
{
  "name": "open-broker-broker-foo",
  "version": "1.2.0",
  "openbroker": { "type": "native", "entry": "./index.mjs" }
}
```

Packages without the field are still loadable: their default entry (`main`, or
`./index.mjs`) is treated as a native plugin, and the package name becomes the id.

---

## Native plugins

The entry module default-exports a connector definition with the same shape the
built-ins use (`connector-registry.mjs`):

```js
// my-bank/index.mjs
export default {
  id: 'my-bank',
  label: 'My Bank',
  name: 'My Bank',
  description: 'Read-only balances.',
  defaultTransport: 'native',
  accountIdField: 'brokerAccountId',

  transports: {
    native: {
      // List the accounts this credential can see. No secrets in the output.
      async listAccounts(source, secrets, signal) {
        return { accounts: [{ id: 'main', name: 'Main', currency: 'USD' }], warnings: [] }
      },

      // Return a raw snapshot; the gateway normalizes and validates it.
      async fetchSnapshot(source, secrets, signal) {
        return {
          complete: true,
          queriedAt: new Date().toISOString(),
          warnings: [],
          holdings: [
            { symbol: 'AAPL', name: 'Apple Inc.', market: 'US', assetClass: 'stock',
              currency: 'USD', qty: 10, avgCost: 150, manualPrice: 191.4 },
            { symbol: 'CASH:USD', name: 'USD cash', market: 'CASH', assetClass: 'cash',
              currency: 'USD', qty: 2500, avgCost: 1, manualPrice: 1 },
          ],
        }
      },
    },
  },
}
```

Rules the loader enforces:

- `id` in the definition must equal the manifest `id`.
- At least one transport, each with `listAccounts` or `fetchSnapshot`.
- `defaultTransport` must be one of the declared transports.

Rules the snapshot normalizer enforces (see `snapshot-schema.mjs`):

- `holdings` is an array; each row needs `symbol, name, market, assetClass,
  currency, qty, avgCost`.
- `currency` is a three-letter code; `assetClass` is one of
  `stock, fund, etf, cash, bond, crypto, other`.
- No duplicate `market/symbol/currency` triples.
- Amounts in different currencies are never summed. Cash is a holding with
  `assetClass: 'cash'` and `market: 'CASH'`.

`secrets` in the manifest maps your credential field names to environment
variables. The gateway reads them and passes the resulting object as the second
argument. A plugin never sees `process.env` directly for credentials it did not
declare.

---

## MCP passthrough plugins

### stdio upstream

```json
{
  "id": "acme",
  "name": "Acme Broker",
  "version": "1.0.0",
  "type": "mcp",
  "command": "npx",
  "args": ["-y", "acme-broker-mcp"],
  "env": { "ACME_TOKEN": "${ACME_TOKEN}" },
  "passEnv": ["HTTPS_PROXY"]
}
```

### remote upstream

```json
{
  "id": "acme-cloud",
  "name": "Acme Cloud",
  "version": "1.0.0",
  "type": "mcp",
  "url": "https://mcp.acme.example/mcp",
  "headers": { "Authorization": "Bearer ${ACME_REMOTE_TOKEN}" }
}
```

The manifest holds the variable reference, not the value. Keeping the token in
your shell environment is what makes the plugin safe to commit.

### Namespacing

An upstream tool named `get_balances` in plugin `acme` appears to agents as:

```
acme__get_balances
```

The prefix is the plugin id plus two underscores. Calls are forwarded verbatim,
results come back unchanged, and each call is logged to `mcp-requests.jsonl` like
any built-in tool. When a plugin is disabled or its upstream is unreachable, its
tools disappear from `tools/list` and other plugins keep working.

Only `tools/list` and `tools/call` are ever issued to an upstream. There is no
code path that forwards anything else.

### Filtering tools

```json
{ "tools": { "allow": ["get_balances", "get_holdings"], "deny": ["execute_transfer"] } }
```

`deny` always wins. Use it to keep a noisy or write-capable upstream tool out of
the agent's tool list entirely.

---

## Testing your plugin

```sh
# point the loader at your plugin directory
OPENBROKER_PLUGINS_DIR=/path/to/my-plugins npm run hub
```

Open the console, go to **连接器**, and check the card: type badge, health dot,
and the last error message. Or ask the MCP server directly:

```sh
echo '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_plugins","arguments":{}}}' \
  | OPENBROKER_PLUGINS_DIR=/path/to/my-plugins node mcp-server.mjs
```

The repo's own tests show the fixtures used for this:
`fixtures/plugin-fixtures.mjs` builds throwaway native and MCP plugins, and
`fixtures/fake-upstream-mcp.mjs` is a tiny stdio MCP server used to exercise the
passthrough path. Nothing in that setup touches the network.

---

## Checklist before publishing

- [ ] `plugin.json` (or the `package.json` `openbroker` field) validates.
- [ ] No credentials, tokens, account numbers, or `.env` contents in the repo.
- [ ] `secrets` lists environment variable **names**, never values.
- [ ] `fetchSnapshot` never sums different currencies.
- [ ] A failing upstream leaves `health.status = 'error'` with a readable message.
- [ ] The plugin declares `trading: false` unless you are building for the future
      trading phase — and even then, nothing is enabled by it yet.
