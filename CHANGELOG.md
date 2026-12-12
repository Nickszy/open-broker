# Changelog

## 0.3.0 — 2026-12-12

The release that gives the plugin host the shell it was missing: a spec grammar
with real pinning, hot reload, and a Discover page backed by a community index.

### Added

- **Install specs** (`plugin-spec.mjs`): `name`, `@scope/name`, `name@1.2.3`,
  `name@latest`/`name@next`, `github:owner/repo`, `github:owner/repo#ref`,
  `https://…/repo.git` / `git+https://…`, and local paths — one parser used by
  the console, the API and the index.
- **Pinning** (`plugin-installer.mjs`). A bare package or an exact version is
  pinned to what it resolved to; a dist-tag or a git ref is followed, and only an
  explicit **更新** re-resolves it. `openbroker.config.json` records both `source`
  (what the user typed) and `resolved` (version/commit, ref/tag, pinned, dir).
- **Installs under the data directory** (`<dataDir>/plugins/{npm,git}/…`), never
  in the repo. npm runs `--ignore-scripts --omit=dev` against the user's own
  registry; a plugin's dependencies go into its own directory. `github:` is
  spelled out to `https://github.com/…` so it takes the same git path as any URL.
- **Atomic installs.** Temp directory, manifest validation, then rename. A failed
  install leaves nothing behind; a failed update keeps the working copy and
  reports the reason in the console and in `list_plugins`.
- **Hot reload** (`plugin-watcher.mjs`): recursive `fs.watch` on the plugins root
  and each plugin directory, ~400 ms debounce, per-plugin reload with a
  cache-busting import URL. A broken manifest or entry marks only that plugin
  `error`; new directories are discovered. Falls back to a 5-second stat poll
  where `fs.watch` is unavailable (network volumes), and no watcher error can
  take the process down.
- **Discover page** and **`plugins/index.json`** (schema v1) with the eight
  built-ins (`builtin: true`, not installable) and the repo's example plugins.
  `OPENBROKER_PLUGIN_INDEX` overrides the source (file or URL, one-hour cache,
  bundled fallback); the default and demo mode never touch the network.
- `examples/plugins/example-native` and `examples/plugins/example-mcp`: the two
  minimal plugin shapes, both offline.
- API: `POST /api/plugins` gains `install` (alias of `add`) and `update`;
  `GET /api/plugins` gains `revision`, `watching`, `installDir`; new
  `GET /api/discover`. `list_plugins` gains `pin` on every entry.
- `openbroker.config.json` entries accept `resolved`; `saveConfig` prunes it to
  known fields.

### Fixed

- The sidebar highlight now follows the URL on the first frame and in the paths
  where the browser fires no `hashchange` (history API calls, bfcache restores).
  Previously a slow view or a silent hash change could leave **连接器** lit while
  another page was showing. A slow render also can no longer repaint the header
  for a route the user already left.
- A watched directory that is deleted mid-run no longer keeps the host process
  alive (the watcher is closed on `registry.close()` / server close).
- `registry.load()` can now be called again after it settles, so an install
  followed by a reload actually re-discovers.

### Changed

- The connectors page polls `/api/plugins` every 3 s while open and repaints only
  when the registry revision changed.
- Console copy for adding a plugin now documents the spec grammar; the removal
  confirmation says whether the installed copy is deleted (it is, unless the
  plugin points at your own directory).

### Known limits

- Agent clients usually cache `tools/list` after `initialize`; a hot-reloaded or
  newly installed plugin's tools appear on the next `tools/list`, which in
  practice means reconnecting the client. The server advertises
  `listChanged: false` rather than promising otherwise.
- There is no per-plugin options editor yet (next release), and no CLI mirror of
  install/update/list.

### Tests

383 → 431. New files: `plugin-spec.test.mjs`, `plugin-installer.test.mjs`
(npm stubbed, git against a real local `file://` repo), `plugin-watcher.test.mjs`
(real files), `plugin-index.test.mjs`, `hub-router.test.mjs`. No test touches the
network.

## 0.2.0 — 2026-12-11

The release that turns the connector layer into a plugin host and puts a console
on top of it. Commit `109ec7f` on `main`.

### Added

- **Plugin system.** Every connector is a plugin, including the eight built-ins,
  which live in `builtin-plugins/<id>/` and load through the same contract as
  third-party code. Two kinds:
  - `native` — a `plugin.json` plus a module exporting a connector definition.
  - `mcp` — a `plugin.json` declaring an upstream MCP server (stdio `command` or
    remote `url`); its tools appear as `<pluginId>__<tool>`.
- **Discovery** from built-ins, `OPENBROKER_PLUGINS_DIR` (default `./plugins`),
  and npm packages or absolute paths listed in `openbroker.config.json`.
- **Enable/disable** persisted to `openbroker.config.json`, with per-plugin health
  and last error surfaced in both the console and `list_plugins`.
- **Failure isolation.** A broken manifest, a throwing entry, or a dead upstream
  marks that plugin `error` and leaves the gateway and every other plugin running.
- **Unified MCP tools:** `list_plugins`, `get_accounts_overview`, `get_positions`.
  Existing tool names and parameters are unchanged.
- **Local console** (`npm run hub`, `127.0.0.1:7788`, zero build step): overview,
  positions, connectors with switches and an add form, and a paged, filterable
  request log.
- **Demo mode** (`npm run hub:demo`, `OPENBROKER_DEMO=1`) serving fixture data so
  the full surface is visible before configuring anything. Demo mode refuses all
  writes.
- **Docs:** `docs/PLUGINS.md` (manifest contract, both plugin kinds, testing) and
  `docs/TRADING.md` (the safety gate a future trading phase must pass).
- `npm run scan:secrets` and a CI job that runs it.

### Changed

- `README.md` rewritten for an external audience (English, then Chinese).
- Client identity strings sent to broker OAuth/MCP endpoints are now
  `open-broker` rather than the previous internal project name.
- `fetch_snapshot`/`list_accounts` source defaults moved into `source-defaults.mjs`
  so the MCP tools, the console and the tests resolve an account identically.

### Fixed

- Node 20 could not import `ths-client.mjs`: it used `Map.values().map(...)`, an
  iterator helper that only exists from Node 22 onward. Replaced with a plain
  spread, so the Node 20 floor declared in `engines` is real again. The rest of
  the tree was checked for the same pattern and had none.
- A holding with a missing price was valued at 0 (`Number(null)` is `0`); it now
  falls back to cost and is flagged as an estimate.
- Concurrent first calls to the same MCP plugin could orphan a spawned child
  process; upstream connections are now single-flight.

### Not included

- Trading. A manifest may declare `trading: true`, but no tool places an order,
  `tools/list` never contains one, and a test enforces it. See `docs/TRADING.md`.

### Tests

339 → 383.

## 0.1.0 — 2026-12-10

Initial extraction from `dsh-wealth` 0.9.12: eight broker connectors and a
read-only MCP stdio server exposing the ledger tools plus
`list_connectors` / `list_accounts` / `fetch_snapshot`.
