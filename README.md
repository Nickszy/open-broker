# open-broker

券商连接器 + 只读 MCP stdio server：用各券商**官方通道**直接读账户与持仓快照，
并可读取一个本地账本文件（ledger.json）的紧凑摘要。全部工具**只读**——没有任何
下单、交易或写账本能力。

本工程从 [dsh-wealth](https://github.com/Nickszy/dsh-wealth) 0.9.12 抽出「连接器层 +
MCP 工具层」独立成仓：不带界面、不带账本同步引擎、不带服务进程。连接器模块与上游
逐文件一致（仅 `mcp-ledger.mjs` 为适配 stdio 分发导出了 `runTool`，见文件头注释），
MCP 账本四工具的名称与参数与 dsh-wealth 的 `/mcp` 一致。

## 支持的券商

| connector | 券商 | 接入方式 (transport) | 说明 |
|---|---|---|---|
| `ths` | 同花顺投资账本 | `native`（账本 API）/ `mcp`（官方 MCP） | `portfolioId` + 账本类型（common/manFund/ijj 等） |
| `futu` | 富途 | `native`（官方 OpenD WebSocket JS SDK）/ `mcp`（官方 MCP） | native 只读 GetAccList/GetPositionList/GetFunds；需本机运行并登录 OpenD |
| `longbridge` | 长桥 | `native`（官方 Longport SDK）/ `mcp`（官方 MCP） | native 需 App Key/Secret/Access Token；MCP 为单账户 `main` |
| `qieman` | 且慢 | `mcp`（官方 MCP） | 长期 API Key；`main` = 总账户，其它 id 为子账户 |
| `tiger` | 老虎证券 | `mcp`（官方远程 MCP） | 设备码授权，access/refresh token |
| `fosun` | 复星证券 | `native`（星财富 OpenAPI） | 网关 + API Key + 密钥对签名 |
| `ib` | Interactive Brokers | `native`（Client Portal Gateway）/ `flex`（Flex Web Service） | native 走本机 Gateway 会话；flex 需 Flex Token + Query ID |
| `schwab` | 嘉信理财 | `native`（Trader API） | OAuth 2.0；refresh token 有 7 天硬过期 |

历史流水（history）不在本独立工程暴露：各通道的历史区间语义在上游由同步层统一
处理，本仓只提供当前快照面（`fetch_snapshot`）。

## 工具列表（MCP stdio，换行分隔 JSON-RPC）

账本工具（直接读 `DSH_PORTFOLIO_DIR/ledger.json`，缺省 `~/.dsh/data/dsh-portfolio`；
无文件时按空账本返回；本工程不刷新、不写账本）：

| 工具 | 参数 | 说明 |
|---|---|---|
| `state` | `full?`, `accounts?`, `include?`（trades/history/instruments）, `fresh?`/`wait?` | 紧凑摘要：summary + holdings + accountsBrief + metrics；`full:true` 返回完整账本 |
| `summary` | `fresh?`/`wait?` | 按基准币种的持仓/资产汇总 |
| `analysis` | `accounts?`, `fresh?`/`wait?` | 组合分析（TWR/XIRR/回撤/资金流等） |
| `digest` | `days?`（1-30，默认 7） | 每日摘要：净资产、近期账单、数据提醒 |

连接器工具（凭据只从环境变量读，见下；`source` 只接受非秘密配置白名单字段：
`host, port, tls, gatewayUrl, mcpEndpoint, queryId, trustLocalGateway,
tradeEnvironment, tradeMarket, currency, thsBookType, portfolioId, brokerAccountId`；
传入任何其它字段会被拒绝）：

| 工具 | 参数 | 说明 |
|---|---|---|
| `list_connectors` | 无 | 列出连接器、接入方式与默认方式 |
| `list_accounts` | `connector`, `transport?`, `source?` | 列该券商账户（只返回账户信息，不返回凭据） |
| `fetch_snapshot` | `connector`, `transport?`, `source` | 取账户持仓快照（归一化：holdings/warnings/queriedAt…） |

`source` 各券商常用字段示例：富途 native 需 `brokerAccountId, tradeEnvironment
(REAL/SIMULATE), tradeMarket (HK/US/CN), currency`（缺省 REAL/HK/HKD）；
IB flex 需 `queryId`（也可由环境变量 `IB_FLEX_QUERY_ID` 提供）；同花顺需
`portfolioId`；嘉信缺省币种 USD；复星缺省网关 `https://openapi.fosunxcz.com`；
IB Gateway 缺省网关 `https://localhost:5000/v1/api`。

每次 `tools/call`（成败、范围拒绝除外层错误外）都会在数据目录追加一行请求记录
`mcp-requests.jsonl`（只记时间/工具/打码参数/成败/错误码/耗时/结果条数摘要，
令牌、密钥与账号类字段一律打码）；可用 `DSH_MCP_REQUESTS_FILE` 覆盖路径。

## 环境变量（凭据只走这里，变量名清单）

完整清单见 [.env.example](.env.example)（只有变量名与空值占位，没有任何真实值）。
按券商分组摘要：

- 数据目录：`DSH_PORTFOLIO_DIR`、`DSH_MCP_REQUESTS_FILE`
- 同花顺：`THS_COOKIE`、`THS_ACCESS_TOKEN`、`THS_REFRESH_TOKEN`、`THS_CLIENT_ID`
- 富途：`FUTU_WEBSOCKET_KEY`、`FUTU_MCP_TOKEN`、`FUTU_REFRESH_TOKEN`、`FUTU_CLIENT_ID`
- 长桥：`LONGBRIDGE_APP_KEY`、`LONGBRIDGE_APP_SECRET`、`LONGBRIDGE_ACCESS_TOKEN`、`LONGBRIDGE_MCP_TOKEN`
- 且慢：`QIEMAN_API_KEY`、`QIEMAN_BEARER_TOKEN`、`QIEMAN_REFRESH_TOKEN`、`QIEMAN_CLIENT_ID`
- 老虎：`TIGER_ACCESS_TOKEN`、`TIGER_REFRESH_TOKEN`、`TIGER_CLIENT_ID`
- 复星：`FOSUN_API_KEY`、`FOSUN_PRIVATE_KEY`、`FOSUN_SERVER_PUBLIC_KEY`
- IBKR：`IB_FLEX_TOKEN`、`IB_FLEX_QUERY_ID`
- 嘉信：`SCHWAB_APP_KEY`、`SCHWAB_APP_SECRET`、`SCHWAB_ACCESS_TOKEN`、`SCHWAB_REFRESH_TOKEN`、`SCHWAB_CLIENT_ID`、`SCHWAB_AUTH_GRANTED_AT`、`SCHWAB_ACCESS_EXPIRES_AT`

代码里没有任何硬编码令牌/账号/连接串；`.env` 已被 `.gitignore` 排除，
数据与凭据类文件（`ledger.json`、`sources.json`、`credentials.*`、
`mcp-requests.jsonl` 等）都不进仓库。

## 如何启动

需要 Node >= 20 与各券商官方运行前提（如富途/IB native 需本机官方程序在跑）。

```sh
npm install
# 在环境变量里设好要用券商的凭据（不要写进文件提交），然后：
npm run mcp          # 等价于 node mcp-server.mjs，stdio 上说 MCP
```

给支持 stdio 的 Agent 的注册示例（把路径换成你的克隆目录，凭据在服务环境里给，
不要写进这段 JSON）：

```json
{
  "mcpServers": {
    "open-broker": {
      "command": "node",
      "args": ["/absolute/path/to/open-broker/mcp-server.mjs"]
    }
  }
}
```

无凭据时 `list_connectors` 与账本四工具（空账本）可直接跑通；券商工具缺凭据会
返回明确错误（鉴权类失败标记为 `auth-failure`）。

## 测试

```sh
npm test
```

包含从 dsh-wealth 复制的连接器单测（假依赖/假端点，不连真实券商、不需要真实凭据）
与 `mcp-server.test.mjs`（子进程 stdio 冒烟：initialize、tools/list、
list_connectors、参数拒绝、账本空状态、请求记录落盘）。
未收录的上游测试：`connector-registry.test.mjs`（依赖同步引擎 `sync.mjs`，
本独立工程按要求不带同步引擎）、`mcp-ledger.test.mjs` / `mcp-stdio.test.mjs`
（依赖 dsh-wealth 独立服务进程的 HTTP 入口）。

## 说明

- 富途 vendored 传输层（`vendor/futu/`）源自 npm `futu-api@10.12.7208`（ISC），
  见 `vendor/futu/NOTICE.txt`；长桥 SDK 版本见 `brokers-sdk.mjs` 的
  `BROKER_SDK_VERSIONS`，依赖版本与上游 0.9.12 对齐。
- 授权过期类错误（token 失效/过期）会在工具结果中标记 `auth-failure`；
  临时失败与鉴权失败严格区分（口径同上游 `auth-errors.mjs`）。
- 本工程只读：连接器适配层从设计上不提供下单、撤单、转账等交易能力。
