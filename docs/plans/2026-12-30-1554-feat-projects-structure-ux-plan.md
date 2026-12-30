---
title: Projects Structure and UX - Plan
type: feat
date: 2026-12-30
topic: projects-structure-ux
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-brainstorm
execution: code
---

# Projects Structure and UX - Plan

## Goal Capsule

- **Objective:** Writers organize all posts and research inside clean, distraction-free projects without managing internal AI context plumbing or navigating cramped nested trees.
- **Product authority:** This Product Contract owns project-first organization, drill-down sidebar navigation, rich Research editing, removal of writer-facing Context Pack and project MCP controls, and automatic background research indexing. Chat scoping and the future Chats category are handled in a separate thread and are not active scope.
- **Open blockers:** None.

---

## Product Contract

### Summary

Anvil moves to a project-first workspace with two-level drill-down sidebar navigation. Every post belongs to a Project (with a permanent Inbox project for quick one-offs), each project exposes flat top-level **Research** and **Posts** sections with room for **Chats** to slot in later, and Research notes use the same rich-text editor as Posts without Tab autocomplete. All writer-facing Context Pack and project-level MCP controls are removed while Anvil automatically digests and caches each project's Research notes in the background for Tab autocomplete and Editorial Chat.

### Problem Frame

Writers trying to organize multi-piece work in Anvil currently hit two layers of friction. First, internal AI plumbing leaks directly into the workspace: creating a project drops the writer onto a technical "Context Pack" screen, Research notes prompt manual distillation into that pack, and a dedicated right-side panel invites running and pinning MCP tools per project even though MCP servers belong in Settings. Second, the left sidebar mixes an expandable Projects tree with a separate ungrouped Drafts list, creating nested indentation that gets cramped as soon as a writer has more than a handful of projects.

### Key Decisions

- **Project-first workspace with a permanent Inbox:** Eliminating the separate ungrouped Drafts section unifies navigation under one mental model while keeping one-off writing frictionless. Governs R1, R2, R3.
- **Two-level drill-down sidebar over a switcher dropdown or nested tree:** A searchable Projects list scales to dozens of projects without dropdown crowding, while drilling into one project gives flat full-width lists for its categories. Governs R4, R5, R6.
- **Direct-to-post entry on project drill-in:** Opening the most recent post (or a quiet empty state) immediately on project selection keeps writers in their draft instead of adding a dashboard hop. Governs R7.
- **Zero writer-facing Context Pack or project MCP UI:** Removing manual distillation and tool pinning eliminates plumbing jargon from the writing surface while MCP stays in Main Settings. Governs R10, R11.
- **Automatic background research indexing:** Silently updating each project's cached digest whenever Research notes change preserves fast, grounded Tab autocomplete and Editorial Chat without user maintenance. Governs R12, R13.
- **Rich-text Research editor without Tab autocomplete:** Matching the Post editing experience makes pasting, formatting, and reading sources natural while avoiding intrusive inline completions on reference material. Governs R8, R9.

<!-- ce-section: work-relationships -->
### How This Work Fits Together

This plan covers the core **Projects structure, drill-down navigation, rich Research editing, and automatic background context**. The breakdown below reflects the current understanding of adjacent work, not a committed roadmap.

- **Project Chats and chat scoping** (separate active thread)
  - Can proceed independently of this plan's background indexing and rich Research editing.
  - Shares the project sidebar's top-level category structure, where **Chats** will sit alongside **Research** and **Posts** once chat scopes are defined.
  - Still to decide: how project-level chats relate to per-post editorial chat and whether chats open full-canvas or docked.

### Requirements

**Project ownership and lifecycle**

- R1. Every post belongs to a Project, including quick one-off posts stored in a permanent default **Inbox** project pinned at the top of the Projects list.
- R2. Existing ungrouped posts are automatically assigned to **Inbox** on load, and **Inbox** cannot be deleted.
- R3. Deleting any non-default project requires a confirmation showing affected post and research counts, moves all of its posts to **Inbox**, and permanently removes its research notes.

**Drill-down sidebar navigation**

- R4. The left sidebar operates in two levels: a searchable **Projects** list at the top level and a single-project view entered by clicking a project, with a `← Projects` control to return to the list.
- R5. Inside a project view, the sidebar displays flat top-level sections for **Research** and **Posts** (with post type filtering `All / Long / Short` scoped inside **Posts**) and preserves clean room for a sibling **Chats** section.
- R6. Searching at the **Projects** level filters projects by project name as well as matching titles of contained posts and research notes, while searching inside a project filters only that project's Research and Posts.
- R7. Clicking a project to drill into it opens that project's most recently updated post in the main canvas, or displays a quiet empty state with quick actions to create a Post or Research note when the project has no posts.

```mermaid
flowchart TB
  List["Sidebar Level 1: Projects List\n(Search + Inbox pinned + Projects)"] -->|Click project| Proj["Sidebar Level 2: Active Project\n(← Projects + Research + Posts)"]
  Proj -->|Click ← Projects| List
  Proj -->|Auto-open on entry| Canvas["Center Canvas\n(Most recent Post or Empty State)"]
  Proj -->|Select Research note| RichRes["Center Canvas\n(Rich Research Editor, Tab off)"]
```

**Research editing and post movement**

- R8. Research notes use the same rich-text editor capabilities as Posts (headings, lists, links, slash commands, and pasted images) with Tab autocomplete and Next-Edit disabled.
- R9. Writers can move any post to another project from the post header's project picker or from the post's sidebar row actions.

**Removal of Context Pack and project MCP UI**

- R10. All writer-facing Context Pack surfaces — including the sidebar Context Pack entry, manual distill actions, and the right-side Context & MCP panel and its TopBar toggle — are removed from the workspace.
- R11. MCP server configuration remains exclusively in Main Settings, with no project-level or draft-level MCP tool browsing, pinning, refresh, or staleness UI.

**Automatic background context and legacy preservation**

- R12. Whenever a project's Research notes are created, updated, or deleted, Anvil automatically refreshes that project's background context digest for Tab autocomplete and Editorial Chat, falling back silently to deterministic extraction when no editorial model is configured.
- R13. Any existing project containing hand-written text in a legacy Context Pack preserves that content as an imported Research note on upgrade so prior notes are not lost.

### Key Flows

- F1. Switching projects and resuming work
  - **Trigger:** Writer clicks `← Projects` from an active project and selects another project from the Projects list.
  - **Steps:** Sidebar switches to the searchable Projects list; selecting a project transitions the sidebar to that project's flat Research and Posts sections; the center canvas loads the selected project's most recent post.
  - **Outcome:** Writer lands directly in the target project's writing context with zero nested-tree clutter.
  - **Covered by:** R4, R5, R7.
- F2. Adding research and drafting with grounded Tab completions
  - **Trigger:** Writer creates or edits a Research note inside a project, then returns to a Post in the same project.
  - **Steps:** Writer pastes and formats sources in the rich Research editor without Tab interference; Anvil automatically updates the project's cached digest in the background; when the writer drafts in a Post, Tab autocomplete and Editorial Chat draw on the updated digest.
  - **Outcome:** Research seamlessly improves writing assistance without any manual distillation or Context Pack step.
  - **Covered by:** R8, R10, R12.
- F3. Moving a quick post from Inbox into a dedicated project
  - **Trigger:** Writer starts a quick post in **Inbox** and later decides it belongs to a dedicated project.
  - **Steps:** Writer opens the project picker in the post header (or row menu) and selects the target project.
  - **Outcome:** The post moves to the target project, appears under its Posts section, and inherits that project's background research context.
  - **Covered by:** R1, R9, R12.

### Acceptance Examples

- AE1. Opening an empty project
  - **Covers R7.**
  - **Given:** A newly created project has zero posts and zero research notes.
  - **When:** The writer clicks the project in the Projects list.
  - **Then:** The sidebar drills into the project showing empty Research and Posts sections, and the center canvas shows an empty state with actions to create a Post or Research note.
- AE2. Upgrading existing ungrouped drafts
  - **Covers R1, R2.**
  - **Given:** A workspace has existing posts with no assigned project.
  - **When:** Anvil loads the workspace after the update.
  - **Then:** Those posts appear inside the pinned **Inbox** project, no separate ungrouped Drafts section exists, and **Inbox** offers no delete action.
- AE3. Preserving legacy Context Pack notes
  - **Covers R10, R13.**
  - **Given:** An existing project has user-authored notes in its legacy Context Pack file.
  - **When:** The project is upgraded or opened after Context Pack UI removal.
  - **Then:** The manual notes are preserved as an imported Research note inside that project, and no Context Pack page or panel is shown.
- AE4. Deleting a project with posts and research
  - **Covers R3.**
  - **Given:** A non-default project contains 2 posts and 3 research notes.
  - **When:** The writer chooses Delete project and confirms.
  - **Then:** The confirmation states that 2 posts will move to Inbox and 3 research notes will be permanently removed; after confirming, the 2 posts appear in **Inbox** and the project and its research notes are removed.
- AE5. Background digest without configured AI credentials
  - **Covers R12.**
  - **Given:** No editorial model API key or OAuth session is connected.
  - **When:** The writer edits a Research note inside a project.
  - **Then:** Anvil updates the background digest using deterministic extraction without displaying any error toast or modal.
- AE6. Project-level vs. workspace-level search
  - **Covers R6.**
  - **Given:** Project A contains a post titled "Latency Notes" and Project B contains a research note titled "Survey Quotes".
  - **When:** The writer types "Survey" while viewing the Projects list.
  - **Then:** Only Project B remains visible in the Projects list; once drilled into Project B, typing "Latency" shows no matches.

### Scope Boundaries

- **Chats category and chat scoping:** Parked for a separate thread; this plan only keeps the project sidebar layout ready to host a top-level **Chats** section later.
- **File, PDF, and URL attachments in Research:** Deferred; Research items remain rich-text notes in this pass.
- **Nested sub-projects or multi-level folders:** Out of scope; projects stay flat inside the Projects list.
- **Dedicated Project Overview dashboard page:** Out of scope; clicking a project opens its latest post directly.
- **On-disk storage reorganization:** Out of scope; existing local data layout stays backwards-compatible.
- **Prior premature draft worktree:** The earlier `.worktrees/feat-projects-ux` branch is discarded when implementation of this plan begins.

### Sources / Research

- `docs/spec.md` — current product spec, storage layout, and Tab/Editorial Chat context model.
- `app/src/components/LeftBinder.tsx` — current combined Projects tree and ungrouped Drafts sidebar.
- `app/src/components/ResearchCanvas.tsx` — current plain-textarea Research note and Context Pack editor.
- `app/src/components/ContextPanel.tsx` and `app/src/components/TopBar.tsx` — current Context & MCP right panel and TopBar toggle to be removed.
- `daemon/storage.ts`, `daemon/context-pack.ts`, and `daemon/server.ts` — existing project/post storage, deterministic and LLM distillation helpers, and HTTP endpoints.

---

## Planning Contract

- KTD1. **Default Inbox project ID (`inbox`):** Use a stable reserved slug `INBOX_PROJECT_ID = "inbox"` marked with `isDefault: true` in `project.yaml`. Guarantees deterministic idempotent migration and delete protection without changing on-disk directory structure (`~/.anvil/posts/` + `~/.anvil/projects/`).
- KTD2. **Idempotent workspace migration on daemon startup:** `migrateProjectWorkspace(dataDir)` ensures `inbox` exists, assigns any ungrouped post to `inbox` while preserving `updatedAt`, extracts non-marker legacy manual text from `context-pack.md` into an `"Imported Context"` Research note, and replaces `context-pack.md` with the managed digest block.
- KTD3. **Non-disruptive background digest refresh:** Debounced per-project refresh (`scheduleProjectDigestRefresh`, 800ms) runs inside the daemon on research note create/update/delete/apply, writes `context-pack.md` with `touchUpdatedAt: false` so project sort order stays stable, never launches MLX in the background, and silently falls back to `deterministicDistill` when no editorial model is configured.
- KTD4. **Rich Research editor by extending `RichEditor`:** Add `mode?: "post" | "research"`, `onUploadImage`, and `placeholder` props to `RichEditor` rather than duplicating TipTap configuration. Research mode forces cadence `"off"`, disables `⌘K`, hides `Ask AI`, and uploads images to `/api/projects/:id/assets`.
- KTD5. **Controlled two-level `SidebarMode`:** Lift `sidebarMode` (`"projects"` | `"project"`) to `App.tsx` so TopBar breadcrumbs, project creation/deletion, and post moves keep the drill-down sidebar and center canvas cleanly synchronized.

---

## Implementation Units

### U1. Inbox Default Project, Migration & Project Assets
- **Goal:** Guarantee every post belongs to a Project (default `Inbox`), preserve legacy manual Context Pack content as a Research note, and store pasted Research images under each project's `assets/` folder.
- **Files:** `shared/types.ts`, `daemon/context-pack.ts`, `daemon/storage.ts`.
- **Verification:** `bun test test/projects.test.ts`.

### U2. Background Research Digest & Daemon Routes
- **Goal:** Automatically digest project Research notes in the background on every change, guard `Inbox` from deletion, serve project asset upload/read routes, and remove writer-facing Context Pack wording from Editorial Chat rules.
- **Files:** `daemon/server.ts`, `daemon/chat-engine.ts`.
- **Verification:** `bun test test/projects.test.ts test/storage.test.ts`.

### U3. Rich-Text Research Editor
- **Goal:** Replace the plain textarea in Research notes with `RichEditor` in `research` mode (headings, lists, links, slash commands, pasted images; Tab, Next-Edit, and `⌘K` disabled) and remove the Context Pack canvas UI.
- **Files:** `app/src/api.ts`, `app/src/components/SelectionToolbar.tsx`, `app/src/editor/RichEditor.tsx`, `app/src/components/ResearchCanvas.tsx`.
- **Verification:** `bun run typecheck && bun run build:app`.

### U4. Two-Level Drill-Down LeftBinder Sidebar
- **Goal:** Replace the combined nested Projects + ungrouped Drafts tree with a two-level drill-down sidebar (Level 1 searchable Projects list with pinned Inbox; Level 2 active project with `← Projects`, scoped search, flat Research and Posts sections, `All / Long / Short` inside Posts, and post `Move to project…`).
- **Files:** `app/src/components/LeftBinder.tsx`.
- **Verification:** `bun run typecheck && bun run build:app`.

### U5. Remove Context Pack & Project MCP UI, Wire Workspace & Empty Project State
- **Goal:** Delete `ContextPanel.tsx`, strip Context Pack/MCP pinning UI from `TopBar.tsx`, `useWorkspace.ts`, `RightChat.tsx`, and `App.tsx`, add the quiet Empty Project canvas, and refresh project bundles quietly so Tab uses the latest background digest.
- **Files:** `app/src/components/ContextPanel.tsx` (deleted), `app/src/hooks/useWorkspace.ts`, `app/src/components/TopBar.tsx`, `app/src/components/RightChat.tsx`, `app/src/App.tsx`.
- **Verification:** `bun run typecheck && bun run build:app && bun run build:daemon`.

---

## Verification Contract

| Check | Command | Expected Result |
| --- | --- | --- |
| TypeScript check | `bun run typecheck` | Exit 0, zero errors |
| Automated test suite | `bun test` (loopback enabled) | All tests pass including Inbox protection, migration idempotency, project assets, and automatic digest refresh |
| Renderer bundle | `bun run build:app` | Clean Vite production build |
| Daemon bundle | `bun run build:daemon` | Clean daemon bundle build |

---

## Definition of Done

- All Requirements `R1`–`R13` and Acceptance Examples `AE1`–`AE6` satisfied.
- Zero writer-facing Context Pack or project-level MCP UI remains (`ContextPanel.tsx` removed).
- `tsc --noEmit`, `bun test`, `bun run build:app`, and `bun run build:daemon` all pass.
- Changes committed on `feat/projects-structure-ux`, pushed to `origin`, and opened as a PR against `main`.
