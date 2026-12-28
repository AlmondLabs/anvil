# Anvil — Product & Technical Spec

*Mac-first AI writing studio for quality-focused newsletter, blog, and social writers.*

## Overview

Anvil is a hybrid local writing studio on macOS (Vite/React web UI plus Electron desktop wrapper sharing one local Bun daemon). Drafts live in per-post Markdown bundles tagged as `Long-form` (Substack, Medium, blogs) or `Short-form` (LinkedIn, X), optionally organized into 1-level **Projects** that own shared Research Notes and a shared, cache-stable **Project Context Pack**.

Each post opens in a collapsible three-pane workspace:
- **Left Binder:** Projects (drafts, Research Notes, shared Context Pack), ungrouped Drafts (filterable by `Long-form` / `Short-form`), search, and contextual document outline.
- **Center Rich Text Editor:** pause-triggered ghost-text Tab autocomplete, block-settled single Next-Edit jumps, and `⌘K` scoped inline diffs (plus a full-canvas editor when viewing Project Research Notes or Project Context Packs).
- **Right Panels (toggleable):**
  - **Context & MCP Panel:** unified Draft/Project Context Pack editor, generic HTTP/stdio MCP browser, pin/unpin controls, staleness badges, and manual refresh/distill.
  - **Editorial Chat:** critique-first conversation with live MCP tool access (non-read-only tools gated behind approval cards), persisted edit/research proposal cards (`anvil-edit` / `anvil-research`), and auto-feeding of recent turns into Tab context.

A unified `pi-ai` provider layer (`builtinModels()` + custom/local OpenAI-compatible adapters, Keychain-backed `CredentialStore` supporting API keys and browser OAuth for ChatGPT/OpenRouter/Copilot/etc., while keeping Anthropic on API keys) powers both **Fast Inline** and **Editorial** slots, quietly logging local append-only `JSONL` edit trajectories to power future on-device voice RL, while clean rich-HTML, Markdown, and plain-text copy/export let writers publish immediately.

## Why Anvil Exists

High-craft writing is continuous iterative rewriting across sections, structure, content, and media—not linear typing from start to finish. Native publishing editors (Substack, Medium, Notion) offer no passive ghost-text Tab autocomplete, and Google Docs Smart Compose is limited to short phrase completions. Meanwhile, full-draft AI generators pull writers out of the driver's seat and introduce synthetic phrasing—a growing liability after Substack launched its reader-facing Pangram "Scan for AI text" check in July 2026.

Anvil brings Cursor's early in-the-loop Tab momentum (removing mechanical typing drag a few words or edits at a time while keeping full human attention on every line) into a real rich-text editor grounded in the writer's own research threads.

## Scope & Roadmap Context

### Implemented (v0.1)
- **Writing & Research Studio:** 3-pane hybrid Mac app, Projects (1-level folders) + Research Notes + shared Project Context Packs, per-post library (`Long-form` / `Short-form`), rich-text TipTap/ProseMirror editor with named rewrite snapshots, generic multi-server MCP client (Streamable HTTP + stdio) with session pooling and staleness checks, streaming pause-triggered Tab ghost text + block-settled Next-Edit, `⌘K` inline diffs, durable streaming critique-first Right Chat (`@earendil-works/pi-durable` + `@earendil-works/pi-ai`) with persisted card statuses and tool approval gates, and copy/export bridge.
- **Pi-Native Providers & Routing:** `builtinModels()` + `registerBunOAuthFlows()` with 40+ built-in providers, Keychain-backed `AnvilCredentialStore` (API keys + OAuth tokens + legacy key migration + live key verification/rollback), Anvil-owned local MLX server supervisor (`daemon/mlx-manager.ts`, default `127.0.0.1:42425/v1`, auto-adopts existing server or spawns/restarts/stops `mlx_lm.server`, logs to `~/.anvil/logs/mlx.log`) + custom OpenAI-compatible `/v1/models` discovery, searchable `ModelPicker` with context/cost/capability badges & Thinking Effort control, and independent **Fast Inline** vs. **Editorial** slots.
- **Durable Editorial Chat (`pi-durable` SQLite):** long-lived `ChatHarnessManager` over `bun:sqlite` (`WAL` + single-owner `daemon.lock`), `beforeTool` approval hook with `api.memo` so approving a non-read-only MCP tool executes it inside the same turn and continues streaming, `streamdown` Markdown rendering, collapsible thinking blocks, compaction & context reset controls, live token/cost usage readout, workspace read-only tools (`read_draft_sections`, `search_project_research`, `read_research_note`, `read_sibling_draft`, `read_draft_image`), and native `pi-images` WASM image fitting (`createFitImagesExtension` + `fitImage`).
- **Edit-Trajectory Capture Foundation:** local-only append-only `JSONL` logging of Tab / Next-Edit / `⌘K` / Chat interactions (single terminal outcome per suggestion) plus 7s position-mapped ground-truth post-edit captures.
- **Localhost Hardening:** `Host`/`Origin`/`Sec-Fetch-Site` checks, `application/json` enforcement for request bodies, and a per-launch bearer auth token when launched by Electron.

### Deferred for Later
- **Multi-Platform Publishing & Social Adaptation:** direct publishing and essay-to-thread adaptation across newsletters/essays and social platforms.
- **On-Device RL & Personal Voice Adaptation:** periodic Apple Silicon MLX LoRA KTO/DPO training over captured trajectories, automatic accept-rate rollback, and a dedicated prompt-replay/eval workbench.
- **Local Multimodal Media Indexing:** automatic local vision indexing of pasted screenshots and charts into Tab context.
- **Cloud & Multi-Platform:** user accounts, cloud sync, hosted billing, Windows/Linux optimization, and multiplayer editing.

### Non-Goals
- One-click full-article generation from a short prompt.
- High-volume SEO or content-farm publishing workflows.
- Autonomous AI edits or unapproved non-read-only MCP tool executions.

## Architecture & Storage Layout

- **Local data (`~/.anvil`, override via `ANVIL_DATA_DIR`):**
  - `posts/<slug>/` — `draft.md` (Markdown + YAML frontmatter), `context-pack.md`, `chat.jsonl`, `assets/`, `snapshots/`.
  - `projects/<slug>/` — `project.yaml`, `context-pack.md`, `research/<note-id>.md`.
  - `trajectories/` — `events.jsonl` and deduplicated `snapshots/<sha256>.json`.
  - `settings.json` — non-secret configuration (`0600`); provider API keys and MCP Bearer tokens live in macOS Keychain via `@napi-rs/keyring` (`service: "anvil"`).
- **MCP Client (`daemon/mcp-client.ts`):** Generic Streamable HTTP and stdio client built on `@modelcontextprotocol/client` with persistent session pooling keyed by server config fingerprint, idle TTL eviction, concurrent hash-based staleness detection, and automatic tool namespacing (`<serverId>__<toolName>`).
- **Chat Tool Approval Gate (`daemon/chat-engine.ts`):** Tools annotated with `readOnlyHint: true` execute immediately; all other tools emit persisted `ProposedToolCall` approval cards requiring explicit writer approval before execution.
- **Daemon Security (`daemon/server.ts`):** Validates `Host` (loopback only), rejects `Sec-Fetch-Site: cross-site` and unexpected `Origin` headers, enforces `Content-Type: application/json` for mutation bodies, and requires a per-launch `ANVIL_DAEMON_TOKEN` bearer token when supervised by Electron.
- **Editor Extensions (`app/src/editor/`):**
  - `GhostTextExtension.ts` — decoration-only ghost text with local prefix-matching and deduplicated single-outcome telemetry.
  - `EditHistoryExtension.ts` — burst-coalesced rolling edit-diff buffer keyed by textblock index.
  - `NextEditExtension.ts` — block-settled single margin jump cue with consistent `findActiveBlockIndex` numbering and stale-doc rejection.
  - `InlineDiffExtension.ts` & `diffMapper.ts` — mark-preserving word-level LCS diffs for single-block edits and safe paragraph replacement for multi-block `⌘K` edits.

## Open Engineering Decisions

- **Optional ACP Backend:** adding an optional `@agentclientprotocol/sdk` backend alongside `pi-durable` for writers who prefer BYO CLI subscriptions.
- **Image Export Bridge:** bundling or data-URI embedding local `./assets/` images during rich-HTML clipboard copy for Substack/Medium.
