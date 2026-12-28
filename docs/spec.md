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

A pluggable Tab engine (direct `fetch` with prompt-cache breakpoints for Anthropic, OpenAI-compatible, Gemini, and localhost Apple Silicon MLX HTTP) quietly logs local append-only `JSONL` edit trajectories to power future on-device voice RL, while clean rich-HTML, Markdown, and plain-text copy/export let writers publish immediately.

## Why Anvil Exists

High-craft writing is continuous iterative rewriting across sections, structure, content, and media—not linear typing from start to finish. Native publishing editors (Substack, Medium, Notion) offer no passive ghost-text Tab autocomplete, and Google Docs Smart Compose is limited to short phrase completions. Meanwhile, full-draft AI generators pull writers out of the driver's seat and introduce synthetic phrasing—a growing liability after Substack launched its reader-facing Pangram "Scan for AI text" check in July 2026.

Anvil brings Cursor's early in-the-loop Tab momentum (removing mechanical typing drag a few words or edits at a time while keeping full human attention on every line) into a real rich-text editor grounded in the writer's own research threads.

## Scope & Roadmap Context

### Implemented (v0.1)
- **Writing & Research Studio:** 3-pane hybrid Mac app, Projects (1-level folders) + Research Notes + shared Project Context Packs, per-post library (`Long-form` / `Short-form`), rich-text TipTap/ProseMirror editor with named rewrite snapshots, generic multi-server MCP client (Streamable HTTP + stdio) with session pooling and staleness checks, streaming pause-triggered Tab ghost text + block-settled Next-Edit, `⌘K` inline diffs, durable streaming critique-first Right Chat (`@earendil-works/pi-durable` + `@earendil-works/pi-ai`) with persisted card statuses and tool approval gates, and copy/export bridge.
- **Dual Model Routing:** independent **Fast Inline** (Tab autocomplete & Next-Edit via thin SSE `fetch` in `daemon/llm.ts`) and **Editorial** (Right Chat, `⌘K`, & Context Pack distillation) provider/model slots sharing Keychain credentials.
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
