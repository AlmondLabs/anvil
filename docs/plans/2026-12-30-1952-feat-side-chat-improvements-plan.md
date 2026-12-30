---
title: Side Chat Improvements - Plan
type: feat
date: 2026-12-30
topic: side-chat-improvements
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-brainstorm
execution: code
---

# Side Chat Improvements - Plan

## Goal Capsule

- **Objective:** Writers collaborate with an unmistakably project-scoped Editorial side chat that stays responsive, handles visual and text references effortlessly, and edits project documents safely without risking draft prose or touching anything outside the active project.
- **Product authority:** This Product Contract owns project-scoped multi-thread chat (including the sidebar `Chats` section), docked panel ergonomics and composer layout, strict active-project document read/write boundaries with split draft and research trust rules, and ephemeral image and file attachments. External MCP write policy, full-canvas chat mode, PDF parsing, and editor selection-to-chat chips are outside active scope.
- **Open blockers:** None.

---

## Product Contract

### Summary

Anvil's docked Editorial side chat moves from a fixed-width, post-bound thread to a drag-resizable, **project-scoped, multi-thread workspace** surfaced both in a sibling `Chats` section of the project sidebar and in the panel header. The panel clearly identifies its owning project and currently viewed document, places a fast model switcher on the Send row, accepts drag-and-drop, pasted, or picked images and text files as ephemeral chat context, and adds core ergonomics (auto-scroll, auto-growing input, copy/retry, context-window fill meter, and live-streaming cards and tool timelines). Document access is strictly bounded to the active project: draft prose changes remain diff-gated while Research notes can be written directly with an instant Undo button.

### Problem Frame

Writers working across a project's posts and research notes hit steady friction in the current Editorial side chat. The panel stays locked to a narrow fixed width, hides its parent project behind a faint badge, and remains silently attached to whichever draft was last opened even when the writer switches into a Research note or another post in the same project. Switching models requires reaching away from the composer, sharing a screenshot or chart into chat is unsupported, long conversations pile up in one endless thread with no clear context-window meter, and basic interactions—scrolling as replies stream, growing the composer, copying or retrying a reply, or capturing quick research takeaways without extra confirmation clicks—add unnecessary drag.

### Key Decisions

- **Project-scoped multi-thread chat workspace** (session-settled: user-approved — chosen over draft-scoped and view-scoped chat: matches Anvil's project-first workspace where every post lives in a Project including Inbox, and eliminates confusion when moving between posts and research notes). Governs R1, R2, R3, R4, R5.
- **Dual thread access via project sidebar `Chats` section and side-chat header** (session-settled: user-approved — chosen over header-switcher-only and single-thread-only: completes the `Research / Posts / Chats` sidebar structure while keeping quick switching inside the docked panel). Governs R2, R3.
- **Cohesive docked overhaul in a single pass** (session-settled: user-approved — chosen over two-pass rollout and dual docked/full-canvas mode: avoids migrating chat history and image attachments twice and relies on drag-resizing instead of a second canvas mode). Governs R1, R6, R7.
- **Strict active-project boundary with split draft/research write trust** (session-settled: user-directed — chosen over proposal-first for all documents and direct writes for everything: protects writer voice on prose drafts while making Research capture fast and reversible). Governs R12, R13, R14, R15.
- **Ephemeral chat-only file attachments with images first-class** (session-settled: user-directed — chosen over auto-importing into Project Research and quick-save attachments: keeps Project Research intentional and uncluttered unless the writer explicitly asks chat to write a note). Governs R16, R17, R18, R19.
- **Composer-row model switcher paired with message Retry** — placing model switching directly beside Send and adding one-click Retry turns fast model comparison into a single motion. Governs R8, R22.
- **Preserve existing per-post chats via automatic migration into project `Chats`** — avoids losing prior editorial conversations when moving from post-owned to project-owned threads. Governs R5.

<!-- ce-section: work-relationships -->
### How This Work Fits Together

This plan covers the **project-scoped Editorial side chat overhaul** and builds directly on the project-first workspace defined in `docs/plans/2026-12-30-1554-feat-projects-structure-ux-plan.md` (filling the reserved `Chats` section in the project sidebar and relying on automatic background research indexing). The breakdown below reflects current understanding of adjacent areas, not a committed roadmap.

- **External MCP write permissions in chat**
  - Can proceed independently of this plan; existing MCP tool behavior stays unchanged for now.
  - Still to decide: whether external MCP tools remain per-call approval-gated in chat or become read-only.
- **Full-canvas project chat mode**
  - Depends on this plan's project-scoped threads and sidebar `Chats` list.
  - Still to decide: whether resizable docked width already covers wide image-heavy research sessions or a full-canvas toggle is warranted later.
- **PDF attachment support and editor selection-to-chat chips**
  - Extends this plan's ephemeral attachment model and composer without altering project chat ownership.

### Requirements

**Project-scoped threads and sidebar integration**

- R1. Every project (including the permanent default **Inbox** project) owns its own chat workspace containing zero or more threads, and switching projects switches the side chat to that project's active thread.
- R2. Inside an active project, the left sidebar displays a top-level **Chats** section alongside **Research** and **Posts** with controls to create, rename, and delete threads; clicking any thread opens and focuses it in the docked side chat alongside the currently open Post or Research note.
- R3. The side chat header displays a prominent project identity indicator, a quiet active-document indicator showing whichever Post or Research note is currently open in the main canvas, a thread switcher dropdown, and a `+ New chat` action.
- R4. Deleting a non-default project removes its project-scoped chat threads alongside its research notes and displays the affected chat count in the delete confirmation; moving a Post to another project leaves existing chats in their original project.
- R5. Existing per-post chat histories automatically migrate on load into their parent project's **Chats** list, titled from the originating post or first user message, so no prior conversation is lost.

```mermaid
flowchart TB
  Project["Active Project (including Inbox)"]
  Project --> Sidebar["Left Sidebar: Research / Posts / Chats"]
  Project --> Canvas["Main Canvas: Open Post or Research Note"]
  Project --> Dock["Docked Side Chat (Resizable)"]
  Sidebar -->|Click Chat| Dock
  Canvas -->|Active document context| Dock
  Dock -->|Diff-gated edits| Canvas
  Dock -->|Direct writes + Undo| Sidebar
```

**Panel layout, resizing, and composer controls**

- R6. Writers can drag the left edge of the side chat panel to resize its width within comfortable min and max bounds, and the chosen width persists across sessions.
- R7. The side chat remains docked beside the main canvas on the right rather than replacing the open Post or Research note.
- R8. The Editorial model selector (including reasoning effort when supported) sits on the same bottom row of the composer as the Send/Stop button so writers can switch models right before sending or retrying.
- R9. The composer input auto-grows vertically as the writer types multi-line prompts up to a capped scrollable height, submitting on `Enter` and inserting a newline on `Shift+Enter`.
- R10. Opening the side chat automatically focuses the composer input.
- R11. Tab autocomplete draws recent chat context from the active project's currently open chat thread.

```mermaid
flowchart TB
  Header["Header: Project Identity + Active Doc + Thread Switcher + New Chat + Context Meter + Close"]
  Timeline["Thread Timeline: User & Assistant Messages, Image Thumbnails, Live Tool/Thinking Steps, Draft Diff Cards, Research Receipt + Undo Cards, Jump-to-Bottom"]
  Composer["Composer: Ephemeral Attachment Chips + Vision Warning -> Auto-Growing Input -> Bottom Row: Model Switcher + Attach File + Send/Stop"]
  Header --> Timeline --> Composer
```

**Project-bounded document access and write trust**

- R12. Side chat document reads, searches, edits, and creations are strictly confined to Posts and Research notes belonging to the active project; requests targeting another project or paths outside the project are refused.
- R13. Side chat knows which Post or Research note is currently open in the main canvas and can read any Post or Research note inside the active project to ground critiques and answers.
- R14. Any edit to a Post (active or sibling within the project) or request to create a new Post inside the project emits a proposal card requiring explicit writer approval (inline diff preview for edits; confirmation card for new Posts) before modifying draft prose.
- R15. When the writer asks side chat to create, append to, or update a Research note inside the active project, side chat writes directly to that Research note, displays a receipt card with a link to open the note and an instant **Undo** button, and relies on existing background research indexing to refresh project context; Undo restores the note's exact prior state (or deletes a newly created note) and disables safely if the writer subsequently edits that note manually.

**Ephemeral file and image attachments**

- R16. Writers can drag-and-drop files onto the side chat panel, paste images from the clipboard into the composer, or pick files via an attach button on the composer row.
- R17. Supported attachments in v1 are images (PNG, JPEG, WebP, GIF) as first-class visual inputs and plain-text files (`.md`, `.txt`, `.csv`, `.json`), with clear inline feedback when an unsupported file type or oversized file is dropped.
- R18. Attached images render as removable thumbnail previews in the composer and as compact visual thumbnails on the sent user message in thread history, automatically fitted to the selected model's image limits; if the currently selected model does not support vision, the composer warns inline and points to the adjacent model switcher before sending.
- R19. All dropped, pasted, or picked attachments remain strictly ephemeral to the chat thread and are never automatically saved into Project Research unless the writer explicitly asks chat to write a Research note.

**Streaming, conversation controls, and context visibility**

- R20. The message list auto-scrolls to follow new messages and streaming output while the writer is at the bottom, pauses auto-scroll if the writer scrolls up to read earlier messages, and displays a floating jump-to-bottom button while scrolled up.
- R21. Edit proposal cards, direct research write receipt cards, thinking traces, and tool steps render live during streaming rather than waiting for the turn to complete, with each tool step showing running versus completed or error state.
- R22. Each assistant message offers one-click **Copy** (Markdown) and **Retry** (regenerate using the currently selected Editorial model); user messages offer one-click **Copy**.
- R23. The side chat displays a context-window fill meter showing current usage relative to the active model's window alongside **Compact** and **New chat** actions, and clearly marks compaction boundaries inside the thread timeline.

### Key Flows

- F1. Switching across a project's posts, research, and chats
  - **Trigger:** Writer drills into a Project, opens a Post, then views a Research note and switches chat threads.
  - **Steps:** Side chat stays pinned to the active Project, updates its active-document indicator as the writer moves from the Post to the Research note, and switches threads cleanly when the writer clicks another thread in the sidebar's `Chats` section or the header switcher.
  - **Outcome:** Writer always knows which project and document chat is grounded in, with zero accidental cross-project bleed.
  - **Covered by:** R1, R2, R3, R12, R13.
- F2. Dropping a screenshot and comparing models
  - **Trigger:** Writer pastes or drops a chart screenshot into the composer and asks for critique or key points.
  - **Steps:** Image appears as a thumbnail chip in the composer (warning inline if a non-vision model is selected so the writer can swap on the Send row); writer sends; image persists visually in the thread without touching Project Research; if the reply feels flat, writer picks another model on the Send row and clicks Retry.
  - **Outcome:** Visual reference sharing and rapid model comparison take seconds without leaving the writing studio or polluting Research.
  - **Covered by:** R8, R16, R17, R18, R19, R22.
- F3. Capturing research directly versus revising draft prose
  - **Trigger:** Writer asks chat to save takeaways from the conversation (or a dropped screenshot) into a Research note, then asks for a rewrite of a paragraph in a project Post.
  - **Steps:** Chat writes the Research note directly inside the active project and posts a receipt card with Open and Undo controls while background indexing refreshes project context; for the Post rewrite, chat streams a diff proposal card that the writer previews and accepts or dismisses in the editor.
  - **Outcome:** Research capture is instant and reversible while draft prose remains strictly human-approved.
  - **Covered by:** R12, R14, R15, R21.
- F4. Resizing and navigating long editorial sessions
  - **Trigger:** Writer drags the side chat wider to read a detailed critique, scrolls up to check an earlier turn while a new reply streams, and monitors context growth.
  - **Steps:** Panel width resizes smoothly and persists; auto-scroll pauses while scrolled up and surfaces a jump-to-bottom control; context-window meter shows fill percentage and lets the writer compact (inserting a visible marker) or start a fresh thread.
  - **Outcome:** Long multi-turn sessions stay readable and controllable without losing place or hitting silent context truncation.
  - **Covered by:** R6, R9, R20, R23.

### Acceptance Examples

- AE1. Migrating existing per-post chat history
  - **Covers R1, R5.**
  - **Given:** An existing workspace has a Post inside Project A with prior chat messages stored under that post.
  - **When:** Anvil loads after the upgrade and the writer opens Project A.
  - **Then:** The prior conversation appears as a thread under Project A's `Chats` section in the sidebar and opens in the docked side chat with all messages and proposal statuses intact.
- AE2. Refusing cross-project writes
  - **Covers R12.**
  - **Given:** The writer is working inside Project A and asks side chat to update a Post or Research note belonging to Project B.
  - **When:** Side chat processes the request.
  - **Then:** No document in Project B is read or modified, and chat explains that it can only access documents inside Project A.
- AE3. Undoing a direct Research note write safely
  - **Covers R15.**
  - **Given:** Side chat directly appends findings to an existing Research note in the active project and shows a receipt card with an Undo button.
  - **When:** The writer clicks Undo before editing that note manually.
  - **Then:** The Research note reverts to its exact content before the write and the receipt card updates to show it was undone; if the writer instead edits that note manually first, Undo is disabled so manual edits are never overwritten.
- AE4. Attaching an image with a non-vision model selected
  - **Covers R16, R18.**
  - **Given:** The currently selected Editorial model does not support image inputs.
  - **When:** The writer drags and drops or pastes a PNG screenshot into the side chat composer.
  - **Then:** The thumbnail appears in the composer alongside an inline warning noting the current model cannot read images, with direct access to switch to a vision-capable model on the composer row before sending.
- AE5. Ephemeral dropped file isolation
  - **Covers R17, R19.**
  - **Given:** The writer drops a Markdown file and a screenshot into a project chat thread and asks chat to summarize them.
  - **When:** The turn completes.
  - **Then:** Neither file is added to the project's Research notes list unless the writer explicitly asks chat to create or update a Research note.
- AE6. Deleting a project with active chats
  - **Covers R4.**
  - **Given:** Project A contains 2 Posts, 3 Research notes, and 4 Chats.
  - **When:** The writer triggers Delete on Project A.
  - **Then:** The confirmation dialog displays counts for Posts (moved to Inbox), Research notes (deleted), and Chats (deleted); confirming moves the 2 Posts to Inbox and permanently removes the 3 Research notes and 4 Chats.

### Scope Boundaries

**Deferred for later**

- External MCP write permission changes or read-only MCP enforcement in side chat (existing MCP approval behavior stays unchanged for now).
- Full-canvas project chat mode (docked resizable side panel only in this pass).
- PDF attachment parsing and rendering.
- Editor selection-to-chat chips and clickable section-jump links.

**Outside this product's identity**

- Autonomous, unapproved edits to draft prose (Anvil keeps human writers in direct control of published prose).
- Cross-project or arbitrary local-filesystem editing from side chat.

### Outstanding Questions

**Deferred to Planning**

- Exact min/max pixel bounds and default width for the resizable docked side chat panel across narrow laptop and wide desktop viewports.
- Maximum attachment size limits and per-message attachment count cap for images and text files.
- Whether automatic thread titles derive deterministically from the first user message or use a lightweight model summary.

### Sources / Research

- `docs/plans/2026-12-30-1554-feat-projects-structure-ux-plan.md` — Prior Projects redesign establishing permanent **Inbox**, flat `Research` and `Posts` sidebar categories with reserved room for `Chats`, removal of writer-facing Context Pack UI, and automatic background research indexing.
- `docs/spec.md` — Product thesis and non-goals (critique-first Editorial chat, no autonomous prose edits).
- `app/src/components/RightChat.tsx` — Current fixed-width docked side chat, Radix UI primitives, `ModelPicker`, and `Streamdown` rendering.
- `app/src/components/LeftBinder.tsx` — Two-level drill-down sidebar with `Research` and `Posts` sections reserving sibling room for `Chats`.
- `daemon/chat-engine.ts` and `daemon/chat-store.ts` — Existing `pi-durable` SQLite harness, workspace tools, compaction/reset, and usage tracking.
- `daemon/images.ts` — Existing `pi-images` WASM image fitting reusable for first-class chat image attachments.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Per-project chat directory layout and idempotent migration** — Store each project's chat threads under `projects/<projectId>/chats/<threadId>/` containing `meta.json`, `messages.jsonl`, `pi-durable.sqlite`, and `attachments/`. On workspace migration, convert any non-empty legacy `posts/<postId>/chat.jsonl` into a thread inside `post.projectId || "inbox"`, copy `posts/<postId>/pi-durable.sqlite` if present, preserve proposal statuses and timestamps verbatim, and rename `chat.jsonl` to `chat.jsonl.migrated` so re-runs are idempotent. Governs R1, R4, R5.
- KTD2. **Optimistic concurrency guard for direct Research note Undo** — Record `writtenUpdatedAt` (and `previousState: { title, markdown, updatedAt } | null`) on every `AppliedResearchWrite`. Undo checks `note.updatedAt === write.writtenUpdatedAt` and returns `409 Conflict` if the writer manually edited (or deleted) the note after chat wrote to it, preventing silent overwrite of manual edits. Governs R15.
- KTD3. **Current context-window fill derived from latest turn after compaction** — Compute `ChatUsageInfo.contextTokens` from the latest assistant message after the most recent `kind === "compaction"` marker (`inputTokens + outputTokens + cacheReadTokens`) rather than cumulative lifetime ledger tokens, so the fill meter accurately reflects headroom inside the active model's context window. Governs R23.
- KTD4. **Native multimodal `pi-durable` input with `pi-images` fitting** — Submit `Array<TextContent | ImageContent>` directly into `root.submit({ type: "input", content })`, resizing images via `daemon/images.ts` (`prepareDraftImage` / `fitImage`) when the active model supports images, and degrading cleanly to a text note when a non-vision model is selected. Governs R16, R17, R18, R19.
- KTD5. **Retry via harness reset + handoff transcript** — Truncate `messages.jsonl` strictly before the target assistant message (keeping its preceding user message and attachments), reset the thread's `pi-durable` harness with a concise handoff of prior turns, and re-submit the user turn and its saved attachments using the currently selected Editorial model. Governs R8, R22.
- KTD6. **Bounded ergonomics defaults** — Default resizable docked side chat width to `360px` (clamped `300px`..`min(680, viewport - 420)`) persisted in `localStorage["anvil.chatWidth"]`; cap attachments at `10 MB` per image, `512 KB` per text file, max `6` attachments per message; auto-title new `"New chat"` / `"Untitled chat"` threads deterministically from the first non-empty user message (collapsed whitespace, max 48 chars). Governs R6, R17, R2.

### High-Level Architecture

- **Shared contract (`shared/types.ts`):** Adds `ChatThreadMeta`, `ChatThreadBundle`, `ChatAttachment`, `ChatAttachmentInput`, `ChatActiveDocumentContext`, `ProposedPostCreation`, `AppliedResearchWrite`, plus extensions to `ProposedEdit`, `ChatToolTrace`, `ChatMessage`, `ProjectBundle`, and `ChatUsageInfo`.
- **Storage & harness (`daemon/storage.ts`, `daemon/chat-store.ts`):** Strictly scoped path resolvers under `projects/<projectId>/chats/<threadId>/`, thread CRUD, attachment storage isolated from `research/` and `assets/`, Undo with `updatedAt` guard, legacy migration, and `closePrefix()` on `ChatHarnessManager`.
- **Engine & HTTP/SSE (`daemon/chat-engine.ts`, `daemon/server.ts`, `daemon/tab-engine.ts`, `daemon/edit-engine.ts`):** Active-project sandboxed tools (`propose_edit`, `propose_new_post`, `write_research_note`, `read_post_sections`, `read_project_post`, `search_project_research`, `read_research_note`, `read_draft_image`), live `running -> done/error` tool traces, multimodal `UserInput`, and `/api/projects/:projectId/chats/...` routes.
- **UI (`app/src/api.ts`, `app/src/hooks/useWorkspace.ts`, `app/src/components/ModelPicker.tsx`, `app/src/components/LeftBinder.tsx`, `app/src/components/RightChat.tsx`, `app/src/App.tsx`):** Sidebar `Chats` section, updated project-delete confirmation counts, resizable docked panel, composer-row model switcher with `side="top"` popover, drag-and-drop/paste/pick ephemeral attachments with vision warning, auto-scroll + jump-to-bottom, auto-growing input, copy/retry, compaction divider + context-window fill meter, and live streaming cards.

### Sequencing

1. Shared types, harness manager prefix cleanup, project chat storage, Undo conflict guard, and idempotent migration.
2. Chat engine sandboxing, live tool traces, multimodal input, compaction/retry/usage helpers, and HTTP/SSE API routes.
3. Frontend API client, `useWorkspace` project chat state, `ModelPicker`, `LeftBinder`, `RightChat`, and `App` wiring.
4. Comprehensive test suite (`test/project-chat.test.ts`), existing test updates, typecheck, builds, review, and PR.

---

## Implementation Units

### U1. Shared types and project chat storage layer
- **Goal:** Define project-scoped chat types, harness lifecycle helpers, CRUD, attachment isolation, Undo guard, and idempotent migration.
- **Files:** `shared/types.ts`, `daemon/chat-store.ts`, `daemon/storage.ts`
- **Verification:** `bun test test/project-chat.test.ts test/storage.test.ts test/projects.test.ts`

### U2. Chat engine and daemon HTTP/SSE API
- **Goal:** Enforce active-project tool sandboxing, emit live tool/card SSE events, support multimodal attachments, and expose all `/api/projects/:projectId/chats/...` endpoints.
- **Files:** `daemon/chat-engine.ts`, `daemon/server.ts`, `daemon/tab-engine.ts`, `daemon/edit-engine.ts`
- **Verification:** `bun test test/project-chat.test.ts`

### U3. Frontend API, workspace state, sidebar Chats, and RightChat overhaul
- **Goal:** Wire project-scoped multi-thread state, resizable panel, composer-row model switcher, image/text attachments, ergonomics, and live cards across the UI.
- **Files:** `app/src/api.ts`, `app/src/hooks/useWorkspace.ts`, `app/src/components/ModelPicker.tsx`, `app/src/components/LeftBinder.tsx`, `app/src/components/RightChat.tsx`, `app/src/App.tsx`
- **Verification:** `bun run typecheck && bun run build:app`

### U4. Automated tests and full verification
- **Goal:** Verify migration, project sandboxing, Undo conflict handling, attachments, retry, compaction/usage, and clean builds end-to-end.
- **Files:** `test/project-chat.test.ts`, existing test files as needed
- **Verification:** `bun run typecheck && bun test && bun run build:app && bun run build:daemon`

---

## Verification Contract

| Check | Command | Applies To | Done Signal |
| --- | --- | --- | --- |
| Typecheck | `../../node_modules/.bin/tsc --noEmit` | U1–U4 | Exits 0 with no TypeScript errors |
| Unit & integration tests | `bun test` | U1–U4 | All test suites pass including `test/project-chat.test.ts` |
| Renderer bundle | `bun run build:app` | U3–U4 | Vite production build exits 0 |
| Daemon bundle | `bun run build:daemon` | U1–U2, U4 | Bundled daemon builds cleanly |

---

## Definition of Done

- All requirements R1–R23 and acceptance examples AE1–AE6 are implemented inside `.worktrees/feat-side-chat-improvements` on `feat/side-chat-improvements`.
- Existing per-post chat histories migrate idempotently into their parent project's `Chats` list without data loss.
- Typecheck, full `bun test` suite, `build:app`, and `build:daemon` all pass cleanly.
- Diff reviewed with no cross-project leaks, path-traversal issues, or stale stream race conditions.
- Clean commit pushed to `origin/feat/side-chat-improvements` with an open PR targeting `main`.
