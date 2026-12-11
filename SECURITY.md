# Security

Open Broker reads real financial accounts. The design assumes the machine it runs
on is yours, and that nothing it writes leaves that machine unless you send it.

## Reporting a vulnerability

Do not open a public issue. Use GitHub's private reporting:

**https://github.com/Nickszy/open-broker/security/advisories/new**

Include:

- What the flaw is and what an attacker gains.
- The smallest reproduction you have (a config snippet, a manifest, a tool call).
- The version or commit you tested.

Expect an initial response within a few days. Once a fix is released, the advisory
is published with credit unless you prefer otherwise.

## What this software assumes

| Assumption | Consequence if violated |
|---|---|
| The data directory is readable only by you | Ledger data and request logs are visible to other local users |
| The console port stays on loopback | Anyone who can reach the port can read your portfolio |
| The MCP client is one you trust | Any connected agent can read every configured account |
| Credentials live in your environment, not in files you commit | Leaked tokens in git history |

## Credential handling

- Credentials are read from environment variables at call time. They are never
  accepted as tool arguments: the `source` object is checked against an allowlist
  of non-secret fields, and any other key is rejected before an adapter sees it.
- `openbroker.config.json` contains accounts, plugin sources and FX rates. It
  never contains a token, password, or session cookie. It is written `0600`.
- `mcp-requests.jsonl` redacts on write (field-name matching plus `Bearer <token>`
  scrubbing and length truncation) and redacts again on read, so a hand-edited log
  cannot leak through the console.
- Plugin manifests may reference environment variables (`"secrets": {"apiKey":
  "MYBANK_API_KEY"}`, `"env": {"TOKEN": "${TOKEN}"}`) but may not contain values.
  A manifest with a literal secret-looking value fails validation.
- `.env` is gitignored, along with ledger data, request logs, and anything named
  `credentials*`.

## What the code refuses to do

- **No trading path.** No tool places, modifies, or cancels an order. `tools/list`
  cannot contain one, whatever a plugin declares, and a test enforces it.
- **No arbitrary proxying.** The passthrough layer issues `initialize`,
  `tools/list` and `tools/call` to an upstream MCP server. It cannot be pointed at
  an arbitrary HTTP endpoint to perform a POST on an agent's behalf.
- **No path escape.** A plugin `entry`, `cwd`, or any manifest-relative path is
  resolved inside the plugin directory and rejected if it leaves.
- **No unbounded reads.** HTTP request bodies are capped at 64 KiB; upstream MCP
  responses at 8 MiB; static file serving refuses traversal.

## Exposure surface

| Surface | Bound to | Auth |
|---|---|---|
| Hub HTTP + `/api/*` | `127.0.0.1` | none (local page) |
| MCP stdio server | the parent process's stdio | none (process boundary) |
| Upstream MCP servers | as configured by you | plugin manifest / environment |

The console has no login because it is a local page on loopback. If you need it
reachable from another machine, put it behind a tunnel or reverse proxy that adds
authentication — do not change the bind address and expose it as-is.

## If a credential leaks

1. Revoke it at the broker first. Rotating locally does nothing if the old token
   is still valid upstream.
2. Remove it from the environment, any `.env` file, and the MCP client config that
   carried it.
3. Check `mcp-requests.jsonl` for calls you did not make. Params are masked, but
   tool names, timestamps and result counts are not.
4. If it reached a git remote, rotate again after rewriting history — assume any
   pushed secret is compromised permanently.

## Supported versions

The latest published commit on `main`. This is a young project; fixes land on
`main` rather than in parallel maintenance branches.
