# Anvil

Mac-first hybrid local AI writing studio built on **Bun**, React 19, Vite, Tailwind v4, TipTap/ProseMirror, `streamdown`, `@earendil-works/pi-durable` (`1.12.0` + native `pi-images`), `@earendil-works/pi-ai` (`builtinModels` + Keychain OAuth/API keys), and Electron. Features streaming pause-triggered Tab autocomplete, block-settled Next-Edit jumps, `⌘K` inline diffs, independent Fast Inline & Editorial model slots across 40+ built-in providers + local MLX/Ollama/LM Studio, Projects with shared Research Notes & Context Packs, generic multi-server MCP integration (HTTP & stdio), long-lived SQLite `pi-durable` Editorial Chat with `beforeTool` parked approvals, thinking blocks, usage/cost readout, and workspace read tools, macOS Keychain secret storage, and local append-only edit-trajectory capture.

See [docs/spec.md](docs/spec.md) for the full product and technical spec.

## Quickstart (Bun)

```bash
bun install
bun run dev
```

| Command | What it does |
| --- | --- |
| `bun run dev` | Starts Vite (`5174`), bundles `desktop/`, and launches the native Electron app with hot reload (Electron supervises the Bun daemon on `42424`). |
| `bun run start` | Launches the native Electron app serving built `app/dist` over `anvil://app`. |
| `bun run dev:web` | Runs the Bun daemon (`42424`) and Vite (`5174`) for browser-only development. |
| `bun run build` | Builds `app/dist`, `desktop/resources/daemon/daemon.mjs`, and `desktop/dist/{main,preload}.cjs`. |
| `bun run dist` | Builds and packages `Anvil` for macOS arm64 (`dmg` + `dir`) into `desktop/release/`. |
| `bun run typecheck` | Runs `tsc --noEmit`. |
| `bun test` | Runs all Bun test suites. |

## Ports & Storage

- Daemon API: `http://127.0.0.1:42424` (override with `ANVIL_PORT`)
- Managed local MLX server: `http://127.0.0.1:42425/v1` (auto-started and stopped by Anvil; logs at `~/.anvil/logs/mlx.log`)
- Dev Web UI: `http://127.0.0.1:5174`
- Local data directory: `~/.anvil` (override with `ANVIL_DATA_DIR`)
- Daemon logs: `~/.anvil/logs/daemon.log`
- API keys & MCP Bearer tokens: macOS Keychain (`service: "anvil"`)

Ports intentionally avoid colliding with Loki (`41414` / `5173`).
