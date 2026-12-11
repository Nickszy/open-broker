# Contributing

Thanks for taking a look. This project stays small on purpose, so the rules are
short.

## Before you start

- **Open an issue first** for anything larger than a bug fix. It is cheaper to
  agree on the shape than to rewrite the diff.
- **Never commit credentials.** Not in a test fixture, not in a demo, not in a
  comment, not in a plugin manifest. If a test needs a token, generate a fake one
  inline.
- **Read-only is not negotiable.** No PR that adds an order, transfer, or
  write-back path will be merged, whatever it is gated behind. Trading is a
  separate phase; see [docs/TRADING.md](docs/TRADING.md).

## Setup

```sh
git clone https://github.com/Nickszy/open-broker.git
cd open-broker
npm install
npm test
npm run hub:demo     # http://127.0.0.1:7788, fake data
```

Node 20 or newer. No build step, no bundler, no transpiler.

## What to work on

Good first issues:

- A new broker connector (native) or MCP passthrough manifest.
- Console polish: empty states, keyboard navigation, mobile layout.
- Snapshot adapters for brokers whose API changed shape.

Larger, discuss first:

- Changes to the plugin manifest contract (it is a published interface).
- Changes to tool names or parameters (clients depend on them).
- Anything touching `connector-registry.mjs` transport resolution.

## Adding a connector

A connector is a plugin. The eight built-ins live in `builtin-plugins/<id>/` and
re-export their adapter from `connector-registry.mjs`; a new third-party
connector can live entirely in its own directory.

1. Write the adapter module: `listAccounts(source, secrets, signal)` and
   `fetchSnapshot(source, secrets, signal)` returning the normalized snapshot.
2. Add `plugin.json` with `type: "native"` and `entry` pointing at it.
3. Make sure `fetchSnapshot` never adds amounts in different currencies, and that
   cash is a holding with `assetClass: "cash"` and `market: "CASH"`.
4. Add tests with fake dependencies. No test may reach the network or need a real
   credential.

Full contract: [docs/PLUGINS.md](docs/PLUGINS.md).

## Tests

```sh
npm test                    # whole suite
node --test hub.test.mjs    # one file
```

Requirements for a PR:

- New behavior comes with a test that fails without it.
- `npm test` is green.
- No `console.log` left in library code; the hub writes errors to stderr.
- Plugin tests build their fixtures in temp dirs (`fixtures/plugin-fixtures.mjs`)
  and use the local fake upstream (`fixtures/fake-upstream-mcp.mjs`).

## Style

- Plain ESM, `.mjs`, no dependencies beyond what `package.json` already lists
  unless there is no reasonable alternative.
- Many small modules over few large ones. Files stay well under 800 lines.
- Errors are handled explicitly. A plugin failure marks that plugin, it does not
  throw into the boot path.
- Comments explain *why*, in the language the surrounding file already uses.
- Console: plain HTML/CSS/JS in `hub/`, no framework, no build. Respect
  `prefers-reduced-motion`, keep focus rings visible, no emoji in UI text.

## Commits

```
<type>: <description>
```

Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`, `ci`.
Write the description in English. Keep each commit to one logical change.

## Pull requests

- Describe what a user can now do that they could not before.
- List how you tested it, including the exact commands.
- Note anything you deliberately left out.
- Keep the diff focused; unrelated cleanup belongs in its own PR.

## Security

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
