import { mkdirSync, writeFileSync } from 'node:fs'

const meta = {
  ths: ['同花顺投资账本', '同花顺官方投资账本。浏览器登录一次即可读取 A 股与基金账本；也支持官方 MCP 令牌通道。'],
  futu: ['富途', '富途官方 OpenD 只读连接（本机运行并登录 OpenD），或富途官方 MCP 令牌通道。'],
  longbridge: ['长桥', '长桥官方 Longport SDK（App Key / Secret / Access Token），或官方 MCP 单账户通道。'],
  qieman: ['且慢', '盈米 / 且慢官方 MCP，用长期 API Key 读取基金持仓与收益，无需浏览器授权。'],
  tiger: ['老虎证券', '老虎官方远程 MCP，浏览器设备码授权后自动续期。'],
  fosun: ['复星证券', '复星财富 / 星财富官方 OpenAPI，API Key + 签名密钥对。'],
  ib: ['Interactive Brokers', 'IB 官方 Client Portal Gateway 会话，或 Flex Web Service 报表通道。'],
  schwab: ['嘉信理财', '嘉信官方 Trader API（只读），OAuth 2.0 授权，refresh token 7 天需重新授权。'],
}

for (const [id, [name, description]] of Object.entries(meta)) {
  const dir = `builtin-plugins/${id}`
  mkdirSync(dir, { recursive: true })
  const manifest = {
    id,
    name,
    version: '1.0.0',
    description,
    type: 'native',
    entry: './connector.mjs',
    license: 'MIT',
    trading: false,
  }
  writeFileSync(`${dir}/plugin.json`, JSON.stringify(manifest, null, 2) + '\n')
  writeFileSync(`${dir}/connector.mjs`, `// Built-in plugin ${id}: discovered by ./plugin-registry.mjs exactly like a
// third-party native plugin, so the built-ins prove the plugin contract.
// The adapter itself stays in ../../connector-registry.mjs — one copy, no fork.
import { CONNECTORS } from '../../connector-registry.mjs'

export default CONNECTORS.${id}
`)
}
console.log('generated', Object.keys(meta).length, 'built-in plugins')
