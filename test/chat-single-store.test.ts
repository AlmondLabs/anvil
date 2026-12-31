import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  type Context as PiContext,
} from "@earendil-works/pi-ai";
import { runCritiqueChatWithMcp } from "../daemon/chat-engine.ts";
import { ChatHarnessManager } from "../daemon/chat-store.ts";
import { McpClientManager } from "../daemon/mcp-client.ts";
import {
  appendProjectChatMessage,
  applyResearchUpdate,
  createProject,
  createProjectChatThread,
  getResearchNote,
  listProjectChatThreads,
  projectChatSqlitePath,
  saveResearchNote,
  writeChatThreadMeta,
  resolveProjectChatDir,
} from "../daemon/storage.ts";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";
import type { AppliedResearchWrite, WorkspaceSettings } from "../shared/types.ts";

let tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  tempDirs = [];
});

afterEach(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("single-store pi-durable chats (AnvilChatUiDoc)", () => {
  it("persists messages, proposals, retry truncation, compaction, and research undo solely in SQLite with no messages.jsonl", async () => {
    const dir = makeTempDir("anvil-single-store-");
    const proj = createProject(dir, { name: "Essays" });
    const thread = createProjectChatThread(dir, proj.meta.id);
    const threadDir = resolveProjectChatDir(dir, proj.meta.id, thread.meta.id);

    // Creating a thread must NOT create messages.jsonl
    expect(fs.existsSync(path.join(threadDir, "messages.jsonl"))).toBe(false);

    const manager = new ChatHarnessManager();
    try {
      const { threadMeta: afterUser } = await manager.appendProjectMessage(
        dir,
        proj.meta.id,
        thread.meta.id,
        {
          role: "user",
          content: "Critique the opening paragraph",
        },
      );
      expect(afterUser.title).toBe("Critique the opening paragraph");
      expect(afterUser.messageCount).toBe(1);

      const createdNote = applyResearchUpdate(dir, proj.meta.id, {
        action: "create_note",
        title: "Voice Note",
        content: "Original body.",
      }).note!;
      const prevState = {
        title: createdNote.title,
        markdown: createdNote.markdown,
        updatedAt: createdNote.updatedAt,
      };
      await new Promise((r) => setTimeout(r, 5));
      const appendedNote = applyResearchUpdate(dir, proj.meta.id, {
        action: "append_note",
        noteId: createdNote.id,
        title: createdNote.title,
        content: "Added from chat.",
      }).note!;
      const writeRecord: AppliedResearchWrite = {
        id: "rw-1",
        projectId: proj.meta.id,
        action: "append_note",
        noteId: createdNote.id,
        title: createdNote.title,
        rationale: "Captured",
        previousState: prevState,
        writtenUpdatedAt: appendedNote.updatedAt,
        status: "applied",
      };

      const { message: assistant1 } = await manager.appendProjectMessage(
        dir,
        proj.meta.id,
        thread.meta.id,
        {
          role: "assistant",
          content: "Tighten the hook.",
          proposedEdits: [
            {
              id: "ed-1",
              targetText: "Old",
              replacementText: "New",
              rationale: "Sharper",
              status: "pending",
            },
          ],
          appliedResearchWrites: [writeRecord],
        },
      );

      // Update proposal status inside AnvilChatUiDoc
      const afterPatch = await manager.updateProjectProposalStatus(
        dir,
        proj.meta.id,
        thread.meta.id,
        "ed-1",
        { status: "accepted" },
      );
      expect(afterPatch?.[1].proposedEdits?.[0].status).toBe("accepted");

      // Undo research write cleanly
      const undone = await manager.undoProjectResearchWrite(
        dir,
        proj.meta.id,
        thread.meta.id,
        "rw-1",
      );
      expect(undone.ok).toBe(true);
      expect(getResearchNote(dir, proj.meta.id, createdNote.id)?.markdown).toBe(
        "Original body.",
      );

      // Still NO messages.jsonl created
      expect(fs.existsSync(path.join(threadDir, "messages.jsonl"))).toBe(false);
      expect(
        fs.existsSync(projectChatSqlitePath(dir, proj.meta.id, thread.meta.id)),
      ).toBe(true);

      // Add compaction divider, then retry truncation
      await manager.appendProjectMessage(dir, proj.meta.id, thread.meta.id, {
        role: "assistant",
        kind: "compaction",
        content: "Context compacted",
      });
      const truncated = await manager.truncateProjectThreadForRetry(
        dir,
        proj.meta.id,
        thread.meta.id,
        assistant1.id,
      );
      expect(truncated?.keptMessages).toHaveLength(1);
      expect(truncated?.retryUserMessage.content).toBe(
        "Critique the opening paragraph",
      );
      await manager.appendProjectMessage(dir, proj.meta.id, thread.meta.id, {
        role: "assistant",
        content: "Retried reply.",
      });

      // Second research write edited manually -> undo must return 409
      await new Promise((r) => setTimeout(r, 5));
      const note2 = applyResearchUpdate(dir, proj.meta.id, {
        action: "create_note",
        title: "Manual Note",
        content: "Chat draft.",
      }).note!;
      await manager.appendProjectMessage(dir, proj.meta.id, thread.meta.id, {
        role: "assistant",
        content: "Wrote note.",
        appliedResearchWrites: [
          {
            id: "rw-2",
            projectId: proj.meta.id,
            action: "create_note",
            noteId: note2.id,
            title: note2.title,
            rationale: "Auto",
            previousState: null,
            writtenUpdatedAt: note2.updatedAt,
            status: "applied",
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 5));
      saveResearchNote(dir, proj.meta.id, note2.id, {
        markdown: "Writer edited this.",
      });
      const conflict = await manager.undoProjectResearchWrite(
        dir,
        proj.meta.id,
        thread.meta.id,
        "rw-2",
      );
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) expect(conflict.status).toBe(409);
    } finally {
      await manager.closeAll();
    }

    // Cold reload from SQLite verifies durability
    const reloaded = new ChatHarnessManager();
    try {
      const bundle = await reloaded.getProjectThread(
        dir,
        proj.meta.id,
        thread.meta.id,
      );
      expect(bundle?.messages.map((m) => m.content)).toEqual([
        "Critique the opening paragraph",
        "Retried reply.",
        "Wrote note.",
      ]);
      expect(fs.existsSync(path.join(threadDir, "messages.jsonl"))).toBe(false);
    } finally {
      await reloaded.closeAll();
    }
  });

  it("auto-migrates legacy messages.jsonl once into AnvilChatUiDoc and renames it to .migrated", async () => {
    const dir = makeTempDir("anvil-single-store-mig-");
    const proj = createProject(dir, { name: "Legacy Proj" });
    const thread = createProjectChatThread(dir, proj.meta.id);
    const threadDir = resolveProjectChatDir(dir, proj.meta.id, thread.meta.id);

    // Seed a legacy messages.jsonl file
    fs.writeFileSync(path.join(threadDir, "messages.jsonl"), "", "utf8");
    appendProjectChatMessage(dir, proj.meta.id, thread.meta.id, {
      role: "user",
      content: "Old message one",
    });
    appendProjectChatMessage(dir, proj.meta.id, thread.meta.id, {
      role: "assistant",
      content: "Old reply one",
      proposedEdits: [
        {
          id: "leg-ed-1",
          targetText: "a",
          replacementText: "b",
          rationale: "fix",
          status: "accepted",
        },
      ],
    });

    const manager = new ChatHarnessManager();
    try {
      const loaded = await manager.getProjectThread(
        dir,
        proj.meta.id,
        thread.meta.id,
      );
      expect(loaded?.messages).toHaveLength(2);
      expect(loaded?.messages[0].content).toBe("Old message one");
      expect(loaded?.messages[1].proposedEdits?.[0].status).toBe("accepted");
      expect(fs.existsSync(path.join(threadDir, "messages.jsonl"))).toBe(false);
      expect(fs.existsSync(path.join(threadDir, "messages.jsonl.migrated"))).toBe(
        true,
      );
    } finally {
      await manager.closeAll();
    }
  });

  it("evicts idle harnesses while keeping busy or approval-waiting harnesses open", async () => {
    const dir = makeTempDir("anvil-evict-");
    const proj = createProject(dir, { name: "Evict Proj" });
    const tIdle = createProjectChatThread(dir, proj.meta.id);
    const tBusy = createProjectChatThread(dir, proj.meta.id);
    const manager = new ChatHarnessManager(undefined, { idleTimeoutMs: 50 });
    try {
      const kIdle = `${proj.meta.id}:${tIdle.meta.id}`;
      const kBusy = `${proj.meta.id}:${tBusy.meta.id}`;
      await manager.getProjectThread(dir, proj.meta.id, tIdle.meta.id);
      await manager.getProjectThread(dir, proj.meta.id, tBusy.meta.id);
      manager.markBusy(kBusy);

      const evicted = await manager.evictIdle(Date.now() + 200);
      expect(evicted).toEqual([kIdle]);
      expect(manager.isOpen(kIdle)).toBe(false);
      expect(manager.isOpen(kBusy)).toBe(true);
      manager.markIdle(kBusy);
    } finally {
      await manager.closeAll();
    }
  });

  it("hides hidden threads from listProjectChatThreads", () => {
    const dir = makeTempDir("anvil-hidden-");
    const proj = createProject(dir, { name: "Hidden Proj" });
    const t1 = createProjectChatThread(dir, proj.meta.id, { title: "Visible" });
    const t2 = createProjectChatThread(dir, proj.meta.id, { title: "Moved" });
    writeChatThreadMeta(resolveProjectChatDir(dir, proj.meta.id, t2.meta.id), {
      ...t2.meta,
      hidden: true,
      movedTo: "mac-b",
    });
    const list = listProjectChatThreads(dir, proj.meta.id);
    expect(list.map((t) => t.id)).toEqual([t1.meta.id]);
  });

  it("losslessly exports and imports a pi-durable chat so the destination Mac preserves full LLM history", async () => {
    const dirA = makeTempDir("anvil-move-a-");
    const dirB = makeTempDir("anvil-move-b-");
    const projA = createProject(dirA, { name: "Book" });
    createProject(dirB, { name: "Book" });
    const thread = createProjectChatThread(dirA, projA.meta.id, {
      title: "Structure chat",
    });
    const threadKey = `${projA.meta.id}:${thread.meta.id}`;

    let capturedContexts: PiContext[] = [];
    const faux = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-chat", name: "Faux Chat", reasoning: false }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      () => fauxAssistantMessage([fauxText("Remember the codeword: GRANITE.")]),
      (ctx) => {
        capturedContexts.push(ctx);
        return fauxAssistantMessage([fauxText("The codeword is GRANITE.")]);
      },
    ]);

    const settings: WorkspaceSettings = {
      ...DEFAULT_SETTINGS,
      editorialModel: { provider: "faux", model: "faux-chat" },
    };
    const mcp = new McpClientManager();

    const mgrA = new ChatHarnessManager(models);
    const mgrB = new ChatHarnessManager(models);
    try {
      const storageA = projectChatSqlitePath(dirA, projA.meta.id, thread.meta.id);
      await mgrA.appendProjectMessage(dirA, projA.meta.id, thread.meta.id, {
        role: "user",
        content: "Pick a secret codeword for chapter 3.",
      });
      const turn1 = await runCritiqueChatWithMcp({
        settings,
        harnessKey: threadKey,
        postTitle: "Book",
        markdown: "Draft prose.",
        contextPack: "",
        history: [],
        userContent: "Pick a secret codeword for chapter 3.",
        mcpManager: mcp,
        mcpServers: [],
        models,
        harnessManager: mgrA,
        storageFile: storageA,
      });
      await mgrA.appendProjectMessage(dirA, projA.meta.id, thread.meta.id, {
        role: "assistant",
        content: turn1.content,
        proposedEdits: [
          {
            id: "mv-ed-1",
            targetText: "Draft prose.",
            replacementText: "Crisp prose.",
            rationale: "Tighter",
            status: "accepted",
          },
        ],
      });

      // Export from Mac A
      const exported = await mgrA.exportChat(dirA, projA.meta.id, thread.meta.id);
      expect(exported).not.toBeNull();
      expect(exported!.entries.length).toBeGreaterThanOrEqual(2);
      expect(exported!.messages).toHaveLength(2);
      expect(exported!.messages[1].proposedEdits?.[0].status).toBe("accepted");

      // Import onto Mac B (even with a pre-existing stale sqlite file to verify retirement)
      const dirBThread = resolveProjectChatDir(dirB, projA.meta.id, thread.meta.id);
      fs.mkdirSync(dirBThread, { recursive: true });
      fs.writeFileSync(
        projectChatSqlitePath(dirB, projA.meta.id, thread.meta.id),
        "stale-sqlite",
        "utf8",
      );

      const imported = await mgrB.importChat(dirB, exported!);
      expect(imported.messages).toHaveLength(2);
      expect(imported.messages[1].proposedEdits?.[0].status).toBe("accepted");
      const retiredFiles = fs
        .readdirSync(dirBThread)
        .filter((n) => n.startsWith("pi-durable.retired-"));
      expect(retiredFiles.length).toBeGreaterThanOrEqual(1);

      // Follow-up turn on Mac B must see the full imported conversation history
      const storageB = projectChatSqlitePath(dirB, projA.meta.id, thread.meta.id);
      const turn2 = await runCritiqueChatWithMcp({
        settings,
        harnessKey: threadKey,
        postTitle: "Book",
        markdown: "Draft prose.",
        contextPack: "",
        history: [],
        userContent: "What was the secret codeword?",
        mcpManager: mcp,
        mcpServers: [],
        models,
        harnessManager: mgrB,
        storageFile: storageB,
      });
      expect(turn2.content).toContain("GRANITE");
      const serializedPrompt = JSON.stringify(capturedContexts[0]?.messages ?? []);
      expect(serializedPrompt).toContain("GRANITE");
    } finally {
      await mgrA.closeAll();
      await mgrB.closeAll();
      await mcp.closeAll();
    }
  });
});
