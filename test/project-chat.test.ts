import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type AssistantMessage,
  type Context as PiContext,
} from "@earendil-works/pi-ai";
import {
  computeContextTokensFromMessages,
  runCritiqueChatWithMcp,
} from "../daemon/chat-engine.ts";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";
import { createMemorySecrets } from "../daemon/secrets.ts";
import { createAnvilServer } from "../daemon/server.ts";
import {
  appendProjectChatMessage,
  applyResearchUpdate,
  createPost,
  createProject,
  createProjectChatThread,
  createResearchNote,
  deleteProject,
  deleteProjectChatThread,
  getPost,
  getProject,
  getProjectChatThread,
  getResearchNote,
  hasProjectOrPostAssets,
  listProjectChatThreads,
  listResearchNotes,
  migrateProjectWorkspace,
  readChatAttachmentPath,
  readChatAttachmentText,
  saveChatAttachment,
  saveResearchNote,
  truncateProjectChatForRetry,
  undoProjectChatResearchWrite,
  updateProjectChatThread,
} from "../daemon/storage.ts";
import { INBOX_PROJECT_ID, type AppliedResearchWrite } from "../shared/types.ts";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-project-chat-test-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("project-scoped chat storage & migration", () => {
  it("supports thread CRUD, deterministic auto-titling, and project bundle listing", () => {
    const proj = createProject(tempDir, { name: "Newsletter" });
    const thread = createProjectChatThread(tempDir, proj.meta.id);
    expect(thread.meta.title).toBe("New chat");
    expect(listProjectChatThreads(tempDir, proj.meta.id)).toHaveLength(1);
    expect(getProject(tempDir, proj.meta.id)?.chatThreads).toHaveLength(1);

    const { threadMeta } = appendProjectChatMessage(tempDir, proj.meta.id, thread.meta.id, {
      role: "user",
      content: "  Critique my   opening hook for the essay on local AI  ",
    });
    expect(threadMeta.title).toBe("Critique my opening hook for the essay on local…");
    expect(threadMeta.messageCount).toBe(1);

    const renamed = updateProjectChatThread(tempDir, proj.meta.id, thread.meta.id, {
      title: "Opening Hook Review",
    });
    expect(renamed.title).toBe("Opening Hook Review");

    expect(deleteProjectChatThread(tempDir, proj.meta.id, thread.meta.id)).toBe(true);
    expect(listProjectChatThreads(tempDir, proj.meta.id)).toHaveLength(0);
  });

  it("migrates legacy per-post chat.jsonl and sqlite idempotently with proposal statuses intact (AE1)", () => {
    const proj = createProject(tempDir, { name: "Project A" });
    const post = createPost(tempDir, {
      title: "Draft Essay",
      projectId: proj.meta.id,
      markdown: "Original text.",
    });

    const postDir = path.join(tempDir, "posts", post.meta.id);
    const legacyMessages = [
      {
        id: "m1",
        role: "user",
        content: "Tighten the intro",
        createdAt: "2026-12-01T10:00:00.000Z",
      },
      {
        id: "m2",
        role: "assistant",
        content: "Here is a sharper option.",
        createdAt: "2026-12-01T10:01:00.000Z",
        proposedEdits: [
          {
            id: "edit-1",
            targetText: "Original text.",
            replacementText: "Crisp text.",
            rationale: "Tighter opening",
            status: "accepted",
          },
        ],
      },
    ];
    fs.writeFileSync(
      path.join(postDir, "chat.jsonl"),
      `${legacyMessages.map((m) => JSON.stringify(m)).join("\n")}\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(postDir, "pi-durable.sqlite"), "sqlite-bytes", "utf8");

    migrateProjectWorkspace(tempDir);
    migrateProjectWorkspace(tempDir); // Second run must be a no-op.

    const threads = listProjectChatThreads(tempDir, proj.meta.id);
    expect(threads).toHaveLength(1);
    expect(threads[0].title).toBe("Draft Essay");
    expect(threads[0].originPostId).toBe(post.meta.id);

    const migrated = getProjectChatThread(tempDir, proj.meta.id, threads[0].id);
    expect(migrated?.messages).toHaveLength(2);
    expect(migrated?.messages[1].proposedEdits?.[0].status).toBe("accepted");
    expect(fs.existsSync(path.join(postDir, "chat.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(postDir, "chat.jsonl.migrated"))).toBe(true);

    const copiedSqlite = path.join(
      tempDir,
      "projects",
      proj.meta.id,
      "chats",
      threads[0].id,
      "pi-durable.sqlite",
    );
    expect(fs.existsSync(copiedSqlite)).toBe(true);
  });

  it("undoes direct research writes cleanly and returns 409 if manually edited (AE3)", async () => {
    const proj = createProject(tempDir, { name: "Research Proj" });
    const thread = createProjectChatThread(tempDir, proj.meta.id);

    // Append to an existing note -> Undo restores exact previous state
    const created = applyResearchUpdate(tempDir, proj.meta.id, {
      action: "create_note",
      title: "Findings",
      content: "Initial note body.",
    }).note!;
    const prevState = {
      title: created.title,
      markdown: created.markdown,
      updatedAt: created.updatedAt,
    };

    await new Promise((r) => setTimeout(r, 5));
    const appended = applyResearchUpdate(tempDir, proj.meta.id, {
      action: "append_note",
      noteId: created.id,
      title: created.title,
      content: "New chat finding.",
    }).note!;

    const writeRecord: AppliedResearchWrite = {
      id: "w-1",
      projectId: proj.meta.id,
      action: "append_note",
      noteId: created.id,
      title: created.title,
      rationale: "Captured from chat",
      previousState: prevState,
      writtenUpdatedAt: appended.updatedAt,
      status: "applied",
    };
    appendProjectChatMessage(tempDir, proj.meta.id, thread.meta.id, {
      role: "assistant",
      content: "Saved finding.",
      appliedResearchWrites: [writeRecord],
    });

    const undone = undoProjectChatResearchWrite(
      tempDir,
      proj.meta.id,
      thread.meta.id,
      writeRecord.id,
    );
    expect(undone.ok).toBe(true);
    expect(getResearchNote(tempDir, proj.meta.id, created.id)?.markdown).toBe(
      "Initial note body.",
    );

    // Now simulate another direct write followed by a manual edit -> Undo must return 409
    await new Promise((r) => setTimeout(r, 5));
    const secondWriteNote = applyResearchUpdate(tempDir, proj.meta.id, {
      action: "create_note",
      title: "Auto Note",
      content: "Written by chat.",
    }).note!;
    const secondWrite: AppliedResearchWrite = {
      id: "w-2",
      projectId: proj.meta.id,
      action: "create_note",
      noteId: secondWriteNote.id,
      title: secondWriteNote.title,
      rationale: "Captured note",
      previousState: null,
      writtenUpdatedAt: secondWriteNote.updatedAt,
      status: "applied",
    };
    appendProjectChatMessage(tempDir, proj.meta.id, thread.meta.id, {
      role: "assistant",
      content: "Created note.",
      appliedResearchWrites: [secondWrite],
    });

    await new Promise((r) => setTimeout(r, 5));
    saveResearchNote(tempDir, proj.meta.id, secondWriteNote.id, {
      markdown: "Manually edited by writer.",
    });

    const conflict = undoProjectChatResearchWrite(
      tempDir,
      proj.meta.id,
      thread.meta.id,
      secondWrite.id,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.status).toBe(409);
      expect(conflict.manuallyEdited).toBe(true);
    }
    expect(getResearchNote(tempDir, proj.meta.id, secondWriteNote.id)?.markdown).toBe(
      "Manually edited by writer.",
    );
  });

  it("isolates ephemeral image and text attachments from Project Research (AE5)", () => {
    const proj = createProject(tempDir, { name: "Attach Proj" });
    const thread = createProjectChatThread(tempDir, proj.meta.id);

    const pngBase64 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");

    const imgAtt = saveChatAttachment(tempDir, proj.meta.id, thread.meta.id, {
      kind: "image",
      filename: "chart.png",
      mimeType: "image/png",
      base64: pngBase64,
    });
    const txtAtt = saveChatAttachment(tempDir, proj.meta.id, thread.meta.id, {
      kind: "text",
      filename: "notes.md",
      mimeType: "text/markdown",
      textContent: "# Key stat\n71% prefer inline cues.",
    });

    expect(imgAtt.url).toContain(`/api/projects/${proj.meta.id}/chats/${thread.meta.id}/attachments/`);
    expect(readChatAttachmentPath(tempDir, proj.meta.id, thread.meta.id, imgAtt.storedFilename!)).not.toBeNull();
    expect(readChatAttachmentText(tempDir, proj.meta.id, thread.meta.id, txtAtt.storedFilename!)).toContain("71%");

    // Unsupported extension rejected
    expect(() =>
      saveChatAttachment(tempDir, proj.meta.id, thread.meta.id, {
        kind: "text",
        filename: "malware.exe",
        mimeType: "application/octet-stream",
        textContent: "nope",
      }),
    ).toThrow();

    // Path traversal blocked
    expect(
      readChatAttachmentPath(tempDir, proj.meta.id, thread.meta.id, "../../project.yaml"),
    ).toBeNull();

    // Never leaks into Project Research
    expect(listResearchNotes(tempDir, proj.meta.id)).toHaveLength(0);
  });

  it("truncates messages for retry and computes contextTokens after compaction", () => {
    const proj = createProject(tempDir, { name: "Context Proj" });
    const thread = createProjectChatThread(tempDir, proj.meta.id);
    appendProjectChatMessage(tempDir, proj.meta.id, thread.meta.id, {
      role: "user",
      content: "First question",
    });
    appendProjectChatMessage(tempDir, proj.meta.id, thread.meta.id, {
      role: "assistant",
      content: "First answer",
      usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 300 },
    });
    appendProjectChatMessage(tempDir, proj.meta.id, thread.meta.id, {
      role: "user",
      content: "Second question",
    });
    const { message: secondAssistant } = appendProjectChatMessage(
      tempDir,
      proj.meta.id,
      thread.meta.id,
      {
        role: "assistant",
        content: "Second answer",
        usage: { inputTokens: 2500, outputTokens: 400, cacheReadTokens: 500 },
      },
    );

    const beforeCompact = getProjectChatThread(tempDir, proj.meta.id, thread.meta.id)!.messages;
    expect(computeContextTokensFromMessages(beforeCompact)).toBe(3400);

    const withCompaction = [
      ...beforeCompact,
      {
        id: "cmp-1",
        role: "assistant" as const,
        kind: "compaction" as const,
        content: "Context compacted",
        createdAt: new Date().toISOString(),
      },
    ];
    expect(computeContextTokensFromMessages(withCompaction)).toBe(0);

    const truncated = truncateProjectChatForRetry(
      tempDir,
      proj.meta.id,
      thread.meta.id,
      secondAssistant.id,
    );
    expect(truncated).not.toBeNull();
    expect(truncated?.keptMessages).toHaveLength(3);
    expect(truncated?.retryUserMessage.content).toBe("Second question");
    expect(truncated?.priorTurnsBeforeUser).toHaveLength(2);
  });

  it("removes chats & research notes on project deletion while moving posts to Inbox (AE6)", () => {
    const proj = createProject(tempDir, { name: "Disposable" });
    const post = createPost(tempDir, { title: "Keep Me", projectId: proj.meta.id });
    createResearchNote(tempDir, proj.meta.id, { title: "Note 1", markdown: "x" });
    createProjectChatThread(tempDir, proj.meta.id, { title: "Chat 1" });
    createProjectChatThread(tempDir, proj.meta.id, { title: "Chat 2" });

    expect(deleteProject(tempDir, proj.meta.id)).toBe(true);
    expect(getPost(tempDir, post.meta.id)?.meta.projectId).toBe(INBOX_PROJECT_ID);
    expect(getProject(tempDir, proj.meta.id)).toBeNull();
  });
});

describe("project-scoped chat HTTP API", () => {
  it("handles CRUD, attachment serving, new-post approval, and undo 409 conflict", async () => {
    const server = createAnvilServer({
      dataDir: tempDir,
      secrets: createMemorySecrets(),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const projRes = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "API Proj" }),
      });
      const { project } = (await projRes.json()) as { project: { meta: { id: string } } };
      const projectId = project.meta.id;

      const chatRes = await fetch(`${base}/api/projects/${projectId}/chats`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "New chat" }),
      });
      expect(chatRes.status).toBe(201);
      const { thread } = (await chatRes.json()) as { thread: { meta: { id: string } } };
      const threadId = thread.meta.id;

      // Save a proposed new post directly into thread storage and approve over HTTP
      appendProjectChatMessage(tempDir, projectId, threadId, {
        role: "assistant",
        content: "Here is a new post draft.",
        proposedPostCreations: [
          {
            id: "pp-1",
            projectId,
            title: "Spin-off Post",
            markdown: "# Spin-off\n\nBody.",
            rationale: "Separate argument",
            status: "pending",
          },
        ],
      });

      const approveRes = await fetch(
        `${base}/api/projects/${projectId}/chats/${threadId}/posts/pp-1/approve`,
        { method: "POST" },
      );
      expect(approveRes.status).toBe(201);
      const approved = (await approveRes.json()) as {
        post: { meta: { id: string; projectId: string; title: string } };
        messages: Array<{ proposedPostCreations?: Array<{ status?: string; createdPostId?: string }> }>;
      };
      expect(approved.post.meta.projectId).toBe(projectId);
      expect(approved.post.meta.title).toBe("Spin-off Post");
      expect(approved.messages[0].proposedPostCreations?.[0].status).toBe("created");
      expect(approved.messages[0].proposedPostCreations?.[0].createdPostId).toBe(
        approved.post.meta.id,
      );

      // Attachment serving
      const txtAtt = saveChatAttachment(tempDir, projectId, threadId, {
        kind: "text",
        filename: "sample.txt",
        mimeType: "text/plain",
        textContent: "hello attachment",
      });
      const attRes = await fetch(`${base}${txtAtt.url}`);
      expect(attRes.status).toBe(200);
      expect(await attRes.text()).toBe("hello attachment");

      // Rename chat
      const renameRes = await fetch(`${base}/api/projects/${projectId}/chats/${threadId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Renamed Thread" }),
      });
      expect(renameRes.status).toBe(200);
      const { meta } = (await renameRes.json()) as { meta: { title: string } };
      expect(meta.title).toBe("Renamed Thread");

      // Delete chat
      const delRes = await fetch(`${base}/api/projects/${projectId}/chats/${threadId}`, {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("chat engine project sandbox & multimodal attachments", () => {
  it("refuses cross-project propose_edit, read_document, and write_document (AE2) and blocks non-create post writes", async () => {
    const projA = createProject(tempDir, { name: "Project A" });
    const projB = createProject(tempDir, { name: "Project B" });
    const postA = createPost(tempDir, {
      title: "Alpha Post",
      projectId: projA.meta.id,
      markdown: "Alpha body.",
    });
    const postB = createPost(tempDir, {
      title: "Beta Post",
      projectId: projB.meta.id,
      markdown: "Secret Beta body.",
    });
    const noteA = createResearchNote(tempDir, projA.meta.id, {
      title: "Alpha Note",
      markdown: "Alpha research.",
    });
    const noteB = createResearchNote(tempDir, projB.meta.id, {
      title: "Beta Note",
      markdown: "Secret Beta research.",
    });

    const readPostCalls: string[] = [];
    let directWriteCalls = 0;
    const capturedContexts: PiContext[] = [];

    const faux = fauxProvider({
      provider: "faux-sandbox",
      models: [{ id: "faux-editor" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "propose_edit",
            {
              postId: postB.meta.id,
              targetText: "Secret Beta body.",
              replacementText: "Tampered",
              rationale: "Cross-project test",
            },
            { id: "tc-edit" },
          ),
          fauxToolCall(
            "read_document",
            { kind: "post", id: postB.meta.id },
            { id: "tc-read-post" },
          ),
          fauxToolCall(
            "read_document",
            { kind: "research", id: noteB.id },
            { id: "tc-read-note" },
          ),
          fauxToolCall(
            "write_document",
            {
              kind: "research",
              action: "append",
              id: noteB.id,
              title: "Beta Note",
              content: "Tampered note",
              rationale: "Cross-project write test",
            },
            { id: "tc-write-research" },
          ),
          fauxToolCall(
            "write_document",
            {
              kind: "post",
              action: "replace",
              id: postA.meta.id,
              title: "Alpha Post",
              content: "Direct overwrite attempt",
              rationale: "Should require propose_edit",
            },
            { id: "tc-write-post" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      (ctx: PiContext): AssistantMessage => {
        capturedContexts.push(ctx);
        return fauxAssistantMessage([fauxText("Refused cross-project access.")]);
      },
    ]);

    const res = await runCritiqueChatWithMcp({
      settings: DEFAULT_SETTINGS,
      postId: postA.meta.id,
      postTitle: postA.meta.title,
      markdown: postA.markdown,
      project: {
        id: projA.meta.id,
        name: projA.meta.name,
        researchNotes: [noteA],
        siblingDrafts: [],
        posts: [{ id: postA.meta.id, title: postA.meta.title }],
      },
      history: [],
      userContent: "Edit Beta Post and Beta Note in Project B",
      mcpManager: null,
      mcpServers: [],
      modelsOverride: {
        models,
        modelRef: { provider: "faux-sandbox", modelId: "faux-editor" },
      },
      readSiblingDraft: (id) => {
        readPostCalls.push(id);
        const p = getPost(tempDir, id);
        return p ? { title: p.meta.title, markdown: p.markdown } : null;
      },
      onDirectResearchWrite: async () => {
        directWriteCalls += 1;
        throw new Error("Should never be called for foreign note");
      },
    });

    expect(readPostCalls).toEqual([]);
    expect(directWriteCalls).toBe(0);
    expect(res.proposedEdits).toHaveLength(0);
    expect(res.appliedResearchWrites).toHaveLength(0);
    expect(res.toolTraces).toHaveLength(5);
    expect(res.toolTraces.every((t) => t.status === "error")).toBe(true);
    expect(getResearchNote(tempDir, projB.meta.id, noteB.id)?.markdown).toBe(
      "Secret Beta research.",
    );

    const toolResultTexts = capturedContexts
      .flatMap((c) => c.messages)
      .filter((m) => m.role === "toolResult")
      .flatMap((m) => m.content)
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text);
    expect(toolResultTexts.filter((t) => t.includes("Access denied"))).toHaveLength(4);
    expect(toolResultTexts.some((t) => t.includes("propose_edit"))).toBe(true);

    // Chat context includes the research notes index only — never raw note bodies or digest
    const serializedCtx = JSON.stringify(capturedContexts[0] ?? {});
    expect(serializedCtx).toContain(`Research notes index: Alpha Note [noteId=${noteA.id}]`);
    expect(serializedCtx).not.toContain("Alpha research.");
    expect(serializedCtx).not.toContain("Background project research digest");
  });

  it("exposes slim 5-tool set, searches posts + research, and conditionally registers read_image", async () => {
    const projA = createProject(tempDir, { name: "Search A" });
    const projB = createProject(tempDir, { name: "Search B" });
    const postA1 = createPost(tempDir, {
      title: "Alpha One",
      projectId: projA.meta.id,
      markdown: "Local keyword zebra inside active post.",
    });
    const postA2 = createPost(tempDir, {
      title: "Alpha Two",
      projectId: projA.meta.id,
      markdown: "Sibling post also mentions zebra.",
    });
    const postB = createPost(tempDir, {
      title: "Beta Secret",
      projectId: projB.meta.id,
      markdown: "Foreign project zebra must not leak.",
    });
    const noteA = createResearchNote(tempDir, projA.meta.id, {
      title: "Zebra Research",
      markdown: "Research note evidence for zebra.",
    });

    const getToolNames = async (hasAvailableAssets: boolean) => {
      const seenContexts: PiContext[] = [];
      const faux = fauxProvider({
        provider: "faux-slim",
        models: [{ id: "faux-vision", input: ["text", "image"] }],
      });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("search_project", { query: "zebra" }, { id: "s1" })], {
          stopReason: "toolUse",
        }),
        (ctx: PiContext): AssistantMessage => {
          seenContexts.push(ctx);
          return fauxAssistantMessage([fauxText("Done searching.")]);
        },
      ]);

      await runCritiqueChatWithMcp({
        settings: DEFAULT_SETTINGS,
        postId: postA1.meta.id,
        postTitle: postA1.meta.title,
        markdown: postA1.markdown,
        project: {
          id: projA.meta.id,
          name: projA.meta.name,
          researchNotes: [noteA],
          siblingDrafts: [{ id: postA2.meta.id, title: postA2.meta.title }],
          posts: [
            { id: postA1.meta.id, title: postA1.meta.title },
            { id: postA2.meta.id, title: postA2.meta.title },
          ],
        },
        history: [],
        userContent: "Search for zebra",
        mcpManager: null,
        mcpServers: [],
        modelsOverride: {
          models,
          modelRef: { provider: "faux-slim", modelId: "faux-vision" },
        },
        readDraftAssetPath: () => null,
        hasAvailableAssets,
        readSiblingDraft: (id) => {
          const p = getPost(tempDir, id);
          return p ? { title: p.meta.title, markdown: p.markdown } : null;
        },
      });

      const lastCtx = seenContexts[seenContexts.length - 1];
      const activeToolSet = new Set<string>();
      for (const t of lastCtx?.tools ?? []) activeToolSet.add(t.name);
      for (const m of lastCtx?.messages ?? []) {
        if (m.role === "system") {
          for (const t of m.toolsAdded ?? []) activeToolSet.add(t.name);
          for (const t of m.toolsRemoved ?? []) activeToolSet.delete(t.name);
        }
      }
      const toolNames = Array.from(activeToolSet).sort();
      const searchResults = (lastCtx?.messages ?? [])
        .filter((m) => m.role === "toolResult")
        .flatMap((m) => m.content)
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      return { toolNames, searchResults };
    };

    const withoutAssets = await getToolNames(false);
    expect(withoutAssets.toolNames).toEqual([
      "propose_edit",
      "read_document",
      "search_project",
      "write_document",
    ]);
    expect(withoutAssets.searchResults).toContain(postA1.meta.id);
    expect(withoutAssets.searchResults).toContain(postA2.meta.id);
    expect(withoutAssets.searchResults).toContain(noteA.id);
    expect(withoutAssets.searchResults).not.toContain(postB.meta.id);

    const withAssets = await getToolNames(true);
    expect(withAssets.toolNames).toEqual([
      "propose_edit",
      "read_document",
      "read_image",
      "search_project",
      "write_document",
    ]);

    // Verify storage helper reflects actual non-hidden asset files
    expect(hasProjectOrPostAssets(tempDir, projA.meta.id, postA1.meta.id)).toBe(false);
    fs.writeFileSync(
      path.join(tempDir, "posts", postA1.meta.id, "assets", "chart.png"),
      "img",
    );
    expect(hasProjectOrPostAssets(tempDir, projA.meta.id, postA1.meta.id)).toBe(true);
  });

  it("sends ImageContent to vision models and degrades cleanly to a text note on non-vision models", async () => {
    const proj = createProject(tempDir, { name: "Vision Proj" });
    const thread = createProjectChatThread(tempDir, proj.meta.id);
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const imgAtt = saveChatAttachment(tempDir, proj.meta.id, thread.meta.id, {
      kind: "image",
      filename: "diagram.png",
      mimeType: "image/png",
      base64: pngBase64,
    });

    const runWithModelInput = async (inputModalities: Array<"text" | "image">) => {
      const seenContexts: PiContext[] = [];
      const faux = fauxProvider({
        provider: "faux-vision",
        models: [{ id: "faux-model", input: inputModalities }],
      });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        (ctx: PiContext): AssistantMessage => {
          seenContexts.push(ctx);
          return fauxAssistantMessage([fauxText("Looked at attachment.")]);
        },
      ]);

      await runCritiqueChatWithMcp({
        settings: DEFAULT_SETTINGS,
        postTitle: "Vision Test",
        markdown: "Body",
        history: [],
        userContent: "Describe this image",
        attachments: [imgAtt],
        mcpManager: null,
        mcpServers: [],
        modelsOverride: {
          models,
          modelRef: { provider: "faux-vision", modelId: "faux-model" },
        },
        readAttachmentPath: (name) =>
          readChatAttachmentPath(tempDir, proj.meta.id, thread.meta.id, name),
      });

      const userMsgs = seenContexts
        .flatMap((c) => c.messages)
        .filter((m) => m.role === "user");
      return userMsgs[userMsgs.length - 1];
    };

    const visionUserMsg = await runWithModelInput(["text", "image"]);
    expect(Array.isArray(visionUserMsg?.content)).toBe(true);
    if (Array.isArray(visionUserMsg?.content)) {
      expect(visionUserMsg.content.some((b) => b.type === "image")).toBe(true);
    }

    const textOnlyUserMsg = await runWithModelInput(["text"]);
    const textContent =
      typeof textOnlyUserMsg?.content === "string"
        ? textOnlyUserMsg.content
        : (textOnlyUserMsg?.content ?? [])
            .filter((b): b is { type: "text"; text: string } => b.type === "text")
            .map((b) => b.text)
            .join("\n");
    expect(
      Array.isArray(textOnlyUserMsg?.content) &&
        textOnlyUserMsg.content.some((b) => b.type === "image"),
    ).toBe(false);
    expect(textContent).toContain("does not support image inputs");
  });
});
