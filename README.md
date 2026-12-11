# Open Broker

**All your brokers. One ledger. One MCP for agents.**

Connect the brokers you already use, see every position in one place, and let
your agent read it through a single MCP server. Read-only by design: there is no
code path in this repo that places an order.

[![License: MIT](https://img.shields.io/badge/license-MIT-C9A227.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-3FB68B.svg)](package.json)

English | [简体中文](#中文)

---

## Why

Every broker has its own app, its own export format, and its own idea of what a
position looks like. If you use two, you reconcile by hand. If you use five, you
stop bothering.

Open Broker treats each broker as a **plugin** and produces one ledger from all of
them. Then it exposes that ledger — and each broker's own tools — through a single
MCP server, so an agent sees one consistent surface instead of eight.

```mermaid
flowchart LR
  subgraph Brokers
    A[同花顺]
    B[富途 / OpenD]
    C[长桥]
    D[且慢]
    E[老虎]
    F[复星]
    G[IBKR]
    H[嘉信]
    I[Your plugin]
  end
  A & B & C & D & E & F & G & H & I --> P[Plugin registry]
  P --> L[Ledger<br/>accounts · positions · cash by currency]
  P --> M[Unified MCP<br/>tools/list · tools/call]
  L --> U[Local console<br/>127.0.0.1:7788]
  M --> AG[Agent<br/>Claude Code · Codex · Cursor]
```

Three properties hold everywhere:

1. **Read-only.** No order, no transfer, no write-back to any broker.
2. **Credentials stay local.** Read from environment variables, never from tool
   arguments, never written to config, never logged.
3. **A plugin can't take the house down.** A broken manifest, a module that
   throws, a dead upstream process — each marks that one plugin `error` and
   leaves everything else running.

---

## Quick start

```sh
git clone https://github.com/Nickszy/open-broker.git
cd open-broker
npm install

# 1. See what it looks like, with fake data and no configuration
npm run hub:demo
#    → http://127.0.0.1:7788

# 2. Configure a real account: copy the env template, fill in only what you use
cp .env.example .env      # .env is gitignored
#    then edit openbroker.config.json in your data directory (see below)

# 3. Run the console for real
npm run hub
```

The data directory defaults to `~/.dsh/data/dsh-portfolio` and is overridden with
`DSH_PORTFOLIO_DIR`. Two files live there:

- `openbroker.config.json` — accounts, plugin list, FX rates. No credentials.
- `mcp-requests.jsonl` — one masked line per agent tool call.

Minimal account config:

```json
{
  "version": 1,
  "baseCurrency": "CNY",
  "fx": { "USD": 7.1, "HKD": 0.91 },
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

Credentials for that account go in the environment, never in this file:

```sh
export FUTU_WEBSOCKET_KEY=...   # only if your OpenD requires it
npm run hub
```

### Connect an agent

`stdio` — the usual setup for a local server:

**Claude Code**

```sh
claude mcp add open-broker --scope user -- node /absolute/path/to/open-broker/mcp-server.mjs
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.open-broker]
command = "node"
args = ["/absolute/path/to/open-broker/mcp-server.mjs"]
```

**Cursor** (`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "open-broker": {
      "command": "node",
      "args": ["/absolute/path/to/open-broker/mcp-server.mjs"],
      "env": { "DSH_PORTFOLIO_DIR": "/absolute/path/to/data" }
    }
  }
}
```

Any MCP client that speaks stdio works the same way: run `node mcp-server.mjs`
and give it the data directory in its environment. Credentials belong in the
client's `env` block or your shell, not in the JSON you commit.

---

## What you get

### The console

`npm run hub` serves a local page at `http://127.0.0.1:7788` (override with
`OPENBROKER_PORT`). Four views, no build step, no external service:

| View | What it shows |
|---|---|
| 总览 Overview | Total value in your base currency, one card per account with health and last refresh, merged positions |
| 持仓 Positions | The full table with currency filters, plus market value and cash per currency |
| 连接器 Connectors | Every plugin: type, version, health, last error, on/off switch, add-by-name form |
| 请求记录 Requests | Every agent call, filterable by tool and status, with masked params and result summaries |

`npm run hub:demo` (or `OPENBROKER_DEMO=1`) serves the same console against
fixture data — two accounts, eight positions, a few request rows — so you can see
the whole thing before configuring anything. Demo mode refuses all writes.

### The MCP tools

Existing tools keep their names and parameters; this release adds aggregation and
plugin introspection on top.

| Tool | Purpose |
|---|---|
| `state` / `summary` / `analysis` / `digest` | Ledger summaries read from `ledger.json` |
| `list_connectors` | Enabled connectors, transports, plugin state |
| `list_accounts` | Accounts for one connector (never returns credentials) |
| `fetch_snapshot` | Normalized positions for one account |
| `list_plugins` | Plugin inventory: type, origin, enabled, health, last error |
| `get_accounts_overview` | Cash and market value per currency, across every configured account |
| `get_positions` | Merged positions across accounts, with optional `connector` / `account` / `currency` filters |
| `<pluginId>__<tool>` | Any tool from an MCP passthrough plugin, namespaced |

Every `tools/call` appends one masked line to `mcp-requests.jsonl`: timestamp,
tool, redacted parameters, status, duration, result counts. Tokens, keys, cookies
and account identifiers are replaced with `***` before they hit disk.

---

## Plugins

Eight connectors ship in the box, all built as plugins:

| Connector | Broker | Transports |
|---|---|---|
| `ths` | 同花顺投资账本 | `native` (ledger API) / `mcp` (official MCP) |
| `futu` | 富途 | `native` (OpenD WebSocket) / `mcp` (official MCP) |
| `longbridge` | 长桥 | `native` (Longport SDK) / `mcp` (official MCP) |
| `qieman` | 且慢 | `mcp` (official MCP) |
| `tiger` | 老虎证券 | `mcp` (official remote MCP) |
| `fosun` | 复星证券 | `native` (OpenAPI) |
| `ib` | Interactive Brokers | `native` (Client Portal Gateway) / `flex` (Flex Web Service) |
| `schwab` | 嘉信理财 | `native` (Trader API) |

Two ways to add your own:

**Native plugin** — a `plugin.json` plus a module that exports a connector
definition, for any broker with an SDK or REST API.

```json
{ "id": "my-bank", "name": "My Bank", "version": "0.1.0", "type": "native", "entry": "./index.mjs" }
```

**MCP passthrough** — a `plugin.json` that points at an existing MCP server, for
brokers that already speak MCP. No code at all.

```json
{
  "id": "acme",
  "name": "Acme Broker",
  "version": "1.0.0",
  "type": "mcp",
  "command": "npx",
  "args": ["-y", "acme-broker-mcp"],
  "env": { "ACME_TOKEN": "${ACME_TOKEN}" }
}
```

Its tools appear to agents as `acme__get_balances`, and calls are forwarded and
logged like any built-in tool.

Plugins load from `./plugins` (override with `OPENBROKER_PLUGINS_DIR`), from npm
packages listed in `openbroker.config.json`, or from any absolute path. Full
contract, snapshot shape, and failure semantics: **[docs/PLUGINS.md](docs/PLUGINS.md)**.

---

## Security

- Credentials are read from environment variables only. Tool arguments accept
  non-secret configuration fields exclusively; anything else is rejected before it
  reaches an adapter.
- `openbroker.config.json` and `mcp-requests.jsonl` are created `0600` and hold no
  secrets. `.env` is gitignored.
- The console binds `127.0.0.1` only. It has no authentication because it is a
  local page; do not expose the port.
- Request logs are redacted on write and redacted again on read.
- Read-only means read-only: the tool list cannot contain an order path, and a
  test enforces that.

Found a vulnerability? See [SECURITY.md](SECURITY.md).

---

## Roadmap

- [x] Eight broker connectors behind one ledger
- [x] Plugin system: native + MCP passthrough, enable/disable, health, isolation
- [x] Unified MCP: aggregation tools and namespaced passthrough
- [x] Local console with demo mode
- [ ] `get_performance`: TWR / XIRR across accounts
- [ ] Plugin marketplace index and `npm run plugin:new` scaffold
- [ ] Optional multi-currency valuation from a user-supplied rate source
- [ ] **Trading (separate phase, gated):** every layer in
      [docs/TRADING.md](docs/TRADING.md) — environment switch, per-plugin opt-in,
      single-use confirmation token, separate audit log, agent allowlist — must
      exist before one order can be placed. This release ships none of them.

---

## Development

```sh
npm test              # 383 tests, no network, no real credentials
npm run hub:demo      # console against fixtures
npm run mcp           # the MCP stdio server
```

Test layout: connector unit tests use fake dependencies, `plugin-registry.test.mjs`
builds throwaway plugins in temp dirs and drives a local fake upstream MCP server
(`fixtures/fake-upstream-mcp.mjs`), `hub.test.mjs` boots the real HTTP server on
an ephemeral port.

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

---

## License

[MIT](LICENSE).

The Futu transport layer under `vendor/futu/` comes from npm `futu-api@10.12.7208`
(ISC); see `vendor/futu/NOTICE.txt`. Broker SDK versions track the upstream
`0.9.12` release of `dsh-wealth`, from which the connector layer was extracted.

*Not affiliated with any broker. Not investment advice. Verify anything this
software tells you against your broker's own statement.*

---

## 中文

**所有券商，一个账本，一个给 Agent 的 MCP。**

把你在用的券商接进来，在一个地方看到全部持仓，再通过一个统一的 MCP server 交给
Agent 阅读。全程只读：这个仓库里没有任何一条能下单的代码路径。

### 快速开始

```sh
git clone https://github.com/Nickszy/open-broker.git
cd open-broker && npm install

npm run hub:demo     # 假数据看长相：http://127.0.0.1:7788
npm run hub          # 接真实账户
```

数据目录默认 `~/.dsh/data/dsh-portfolio`（用 `DSH_PORTFOLIO_DIR` 改），里面两份文件：
`openbroker.config.json`（账户、插件、汇率，不含任何凭据）与
`mcp-requests.jsonl`（Agent 每次调用一行，参数已打码）。

凭据只从环境变量读，变量清单见 [.env.example](.env.example)。配置一个账户：

```json
{
  "version": 1,
  "baseCurrency": "CNY",
  "fx": { "USD": 7.1, "HKD": 0.91 },
  "accounts": [
    { "id": "futu-main", "connector": "futu", "transport": "native",
      "label": "富途 · 港股",
      "source": { "brokerAccountId": "12345", "tradeEnvironment": "REAL", "tradeMarket": "HK", "currency": "HKD" } }
  ]
}
```

### 接 Agent

```sh
claude mcp add open-broker --scope user -- node /绝对路径/open-broker/mcp-server.mjs
```

Codex 用 `~/.codex/config.toml` 的 `[mcp_servers.open-broker]`，Cursor 用
`~/.cursor/mcp.json` 的 `mcpServers`，都是 `command: node` + `args: [mcp-server.mjs]`。
凭据放在客户端的环境变量里，不要写进要提交的 JSON。

### 界面四个页面

总览（总市值大数字 + 券商卡片 + 合并持仓）、持仓（明细表与币种筛选）、
连接器（插件启停、健康状态、添加插件）、请求记录（按工具/状态过滤，展开看打码参数）。
`npm run hub:demo` 用假数据展示完整长相，演示模式拒绝一切写入。

### 插件

内置八家（同花顺、富途、长桥、且慢、老虎、复星、IBKR、嘉信）本身就是插件：
`plugin.json` + 一个导出连接器定义的模块。另外支持 **MCP 透传插件**——只写
`plugin.json` 声明上游 MCP 的 `command` 或 `url`，它的工具会以
`插件id__工具名` 并入统一工具表，调用转发并计入请求记录。

插件从 `./plugins`（`OPENBROKER_PLUGINS_DIR` 可改）、`openbroker.config.json`
里列的 npm 包名或绝对路径加载。一个插件加载失败只把它自己标成 `error` 并记录原因，
不影响网关和其它插件。完整契约见 [docs/PLUGINS.md](docs/PLUGINS.md)。

### 交易

本轮不做。`plugin.json` 里的 `trading: true` 只是路线图声明，不开启任何东西；
`tools/list` 里不会出现任何交易工具，并有测试守着这条线。后续阶段的安全门设计
（默认关闭的环境开关、逐插件 opt-in、二次确认 token、独立审计日志、Agent 白名单）
写在 [docs/TRADING.md](docs/TRADING.md)。

### 安全

凭据只走环境变量；`source` 只接受非秘密字段白名单，其它键一律拒绝；配置文件与请求
日志 0600；界面只绑 `127.0.0.1`；日志写入与读取各打码一次。漏洞报告方式见
[SECURITY.md](SECURITY.md)。

*与任何券商无隶属关系，不构成投资建议。以券商自己的对账单为准。*
