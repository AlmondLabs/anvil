# AGENTS.md

Instructions for AI coding agents working in the **Anvil** repository.

## Repository Overview

Anvil is a Mac-first hybrid local AI writing studio built on **Bun**, React 19, Vite, Tailwind v4, TipTap/ProseMirror, `@earendil-works/pi-ai`, `@earendil-works/pi-durable`, and Electron.

- `app/` — React + Vite renderer UI (`app/dist/` is served over `anvil://app`)
- `daemon/` — Bun HTTP/SSE daemon (`42424`), MLX supervisor (`42425`), Hugging Face cache inspection, MCP client, storage, and chat/tab engines
- `desktop/` — Electron main/preload code and bundled resources
- `shared/` — Shared TypeScript types and defaults
- `test/` — Bun test suites

### Common Commands

| Command | Description |
| --- | --- |
| `bun run dev` | Start Vite (`5174`), bundle `desktop/`, and launch Electron with hot reload |
| `bun run start` | Build `app/dist` and launch the native Electron app |
| `bun run build` | Build `app/dist`, `desktop/resources/daemon/daemon.mjs`, and `desktop/dist/` |
| `bun run build:app` | Rebuild the Vite renderer bundle |
| `bun run build:daemon` | Rebuild the bundled daemon |
| `bun run typecheck` | Run `tsc --noEmit` |
| `bun test` | Run all Bun test suites |

## Git Worktree Workflow

Always isolate new work in a dedicated git worktree inside `.worktrees/` so the main checkout stays clean on `main`.

### 1. Starting New Work

1. In the main checkout, make sure `main` is up to date:
   ```bash
   git status -sb
   git pull --ff-only origin main
   ```
2. Verify `.worktrees/` is ignored before creating a worktree:
   ```bash
   git check-ignore -v .worktrees/
   ```
3. Create a new branch and worktree from `main`:
   ```bash
   git worktree add -b <branch> .worktrees/<branch> main
   ```
4. Perform **all** edits, commits, pushes, and PR creation from inside `.worktrees/<branch>`. Never edit or commit directly on `main`.
5. **Never push new commits to a branch whose PR has already been merged.** Check PR/branch state first; if the previous PR is already merged, pull `main` and create a fresh worktree and branch from updated `main`.

### 2. Post-Merge Cleanup

Once a PR is merged into `main`, clean up its worktree and branch promptly:

1. Update the main checkout:
   ```bash
   git pull --ff-only origin main
   ```
2. Remove the merged worktree and prune stale metadata:
   ```bash
   git worktree remove .worktrees/<branch>
   git worktree prune
   ```
3. Delete the merged local branch:
   ```bash
   git branch -d <branch>
   ```
4. Delete the remote branch if it still exists:
   ```bash
   git push origin --delete <branch>
   ```
5. Confirm everything is clean:
   ```bash
   git worktree list
   git status -sb
   ```

## Verification Checklist

Before committing and opening a PR:

- Run `bun run typecheck` (or `../../node_modules/.bin/tsc --noEmit` from inside `.worktrees/<branch>` if it has no local `node_modules/`).
- Run `bun test` (note: tests that bind/connect to `127.0.0.1` require loopback network access).
- Run `bun run build:app` when changing `app/` and `bun run build:daemon` when changing `daemon/` or `shared/`.
- Verify `git status -sb` shows only intended changes and keep `.worktrees/` clean after merge.
