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
import { ChatHarnessManager } from "../daemon/chat-store.ts";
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

      // Save both same-project and cross-project proposed posts before first harness open (single-store migration)
      const otherProj = createProject(tempDir, { name: "Other Target" });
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
          {
            id: "pp-cross",
            projectId: otherProj.meta.id,
            projectName: otherProj.meta.name,
            title: "Cross-Project Post",
            markdown: "# Cross\n\nBody.",
            rationale: "Belongs in Other Target",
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

      // Cross-project post creation approval over HTTP creates the post in the target project
      const crossApproveRes = await fetch(
        `${base}/api/projects/${projectId}/chats/${threadId}/posts/pp-cross/approve`,
        { method: "POST" },
      );
      expect(crossApproveRes.status).toBe(201);
      const crossApproved = (await crossApproveRes.json()) as {
        post: { meta: { id: string; projectId: string; title: string } };
      };
      expect(crossApproved.post.meta.projectId).toBe(otherProj.meta.id);
      expect(crossApproved.post.meta.title).toBe("Cross-Project Post");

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

describe("chat engine unified 6-tool surface, cross-project access & web tools", () => {
  it("allows cross-project propose_file_edit, read_file, write_file, and blocks non-create post writes", async () => {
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

    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const betaAssetPath = path.join(tempDir, "projects", projB.meta.id, "assets", "beta.png");
    fs.mkdirSync(path.dirname(betaAssetPath), { recursive: true });
    fs.writeFileSync(betaAssetPath, Buffer.from(pngBase64, "base64"));

    const capturedContexts: PiContext[] = [];
    const directWrites: Array<{ projectId?: string; noteId?: string; title: string }> = [];

    const faux = fauxProvider({
      provider: "faux-cross",
      models: [{ id: "faux-editor", input: ["text", "image"] }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "propose_file_edit",
            {
              postId: postB.meta.id,
              targetText: "Secret Beta body.",
              replacementText: "Updated Beta body.",
              rationale: "Cross-project edit test",
            },
            { id: "tc-edit" },
          ),
          fauxToolCall(
            "read_file",
            { kind: "post", id: postB.meta.id },
            { id: "tc-read-post" },
          ),
          fauxToolCall(
            "read_file",
            { kind: "research", id: noteB.id, projectId: projB.meta.id },
            { id: "tc-read-note" },
          ),
          fauxToolCall(
            "read_file",
            { kind: "image", id: "beta.png", projectId: projB.meta.id },
            { id: "tc-read-img" },
          ),
          fauxToolCall(
            "write_file",
            {
              kind: "research",
              action: "append",
              projectId: projB.meta.id,
              id: noteB.id,
              title: "Beta Note",
              content: "Added cross-project insight.",
              rationale: "Cross-project research write",
            },
            { id: "tc-write-research" },
          ),
          fauxToolCall(
            "write_file",
            {
              kind: "post",
              action: "create",
              projectId: projB.meta.id,
              title: "New Beta Post",
              content: "Draft content for B.",
              rationale: "Cross-project post creation",
            },
            { id: "tc-create-post" },
          ),
          fauxToolCall(
            "write_file",
            {
              kind: "post",
              action: "replace",
              projectId: projA.meta.id,
              id: postA.meta.id,
              title: "Alpha Post",
              content: "Direct overwrite attempt",
              rationale: "Should require propose_file_edit",
            },
            { id: "tc-write-post" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      (ctx: PiContext): AssistantMessage => {
        capturedContexts.push(ctx);
        return fauxAssistantMessage([fauxText("Handled cross-project operations.")]);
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
      workspaceProjects: [
        { id: projA.meta.id, name: projA.meta.name },
        { id: projB.meta.id, name: projB.meta.name },
      ],
      history: [],
      userContent: "Work across Project A and Project B",
      mcpManager: null,
      mcpServers: [],
      modelsOverride: {
        models,
        modelRef: { provider: "faux-cross", modelId: "faux-editor" },
      },
      readWorkspacePost: (id) => {
        const p = getPost(tempDir, id);
        if (!p) return null;
        const pid = p.meta.projectId ?? projA.meta.id;
        return {
          id: p.meta.id,
          title: p.meta.title,
          markdown: p.markdown,
          projectId: pid,
          projectName: pid === projB.meta.id ? projB.meta.name : projA.meta.name,
        };
      },
      readWorkspaceResearchNote: (noteId, pid) => {
        const target = pid ?? projA.meta.id;
        const n = getResearchNote(tempDir, target, noteId);
        if (!n) return null;
        return {
          id: n.id,
          title: n.title,
          markdown: n.markdown,
          projectId: target,
          projectName: target === projB.meta.id ? projB.meta.name : projA.meta.name,
        };
      },
      readWorkspaceAssetPath: (filename, pid) => {
        const target = pid ?? projA.meta.id;
        const candidate = path.join(tempDir, "projects", target, "assets", filename);
        return fs.existsSync(candidate) ? candidate : null;
      },
      onDirectResearchWrite: async (writeInput) => {
        directWrites.push({
          projectId: writeInput.projectId,
          noteId: writeInput.noteId,
          title: writeInput.title,
        });
        const targetPid = writeInput.projectId ?? projA.meta.id;
        const prev = getResearchNote(tempDir, targetPid, writeInput.noteId!);
        const applied = applyResearchUpdate(tempDir, targetPid, {
          action: writeInput.action,
          noteId: writeInput.noteId,
          title: writeInput.title,
          content: writeInput.content,
          source: "chat",
        });
        return {
          id: `rw-${Date.now()}`,
          projectId: targetPid,
          projectName: targetPid === projB.meta.id ? projB.meta.name : projA.meta.name,
          action: writeInput.action,
          noteId: applied.note!.id,
          title: applied.note!.title,
          rationale: writeInput.rationale,
          previousState: prev
            ? { title: prev.title, markdown: prev.markdown, updatedAt: prev.updatedAt }
            : null,
          writtenUpdatedAt: applied.note!.updatedAt,
          status: "applied",
        };
      },
    });

    // Cross-project propose_file_edit carries target project metadata
    expect(res.proposedEdits).toHaveLength(1);
    expect(res.proposedEdits[0].postId).toBe(postB.meta.id);
    expect(res.proposedEdits[0].projectId).toBe(projB.meta.id);
    expect(res.proposedEdits[0].projectName).toBe(projB.meta.name);

    // Cross-project research write succeeded directly with Undo receipt metadata
    expect(directWrites).toEqual([
      { projectId: projB.meta.id, noteId: noteB.id, title: "Beta Note" },
    ]);
    expect(res.appliedResearchWrites).toHaveLength(1);
    expect(res.appliedResearchWrites[0].projectId).toBe(projB.meta.id);
    expect(res.appliedResearchWrites[0].projectName).toBe(projB.meta.name);
    expect(getResearchNote(tempDir, projB.meta.id, noteB.id)?.markdown).toContain(
      "Added cross-project insight.",
    );

    // Cross-project post creation is confirmation-gated with target project metadata
    expect(res.proposedPostCreations).toHaveLength(1);
    expect(res.proposedPostCreations[0].projectId).toBe(projB.meta.id);
    expect(res.proposedPostCreations[0].projectName).toBe(projB.meta.name);

    // Only non-create post write errored
    const errTraces = res.toolTraces.filter((t) => t.status === "error");
    expect(errTraces).toHaveLength(1);
    expect(errTraces[0].tool).toBe("write_file");

    const toolResultTexts = capturedContexts
      .flatMap((c) => c.messages)
      .filter((m) => m.role === "toolResult")
      .flatMap((m) => m.content)
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text);
    expect(toolResultTexts.some((t) => t.includes("Secret Beta body."))).toBe(true);
    expect(toolResultTexts.some((t) => t.includes("Secret Beta research."))).toBe(true);
    expect(toolResultTexts.some((t) => t.includes("Loaded image beta.png"))).toBe(true);
    expect(toolResultTexts.some((t) => t.includes("propose_file_edit"))).toBe(true);

    // Cross-project undo test via ChatHarnessManager
    const thread = createProjectChatThread(tempDir, projA.meta.id);
    const manager = new ChatHarnessManager();
    try {
      await manager.appendProjectMessage(tempDir, projA.meta.id, thread.meta.id, {
        role: "assistant",
        content: "Updated Beta Note.",
        appliedResearchWrites: res.appliedResearchWrites,
      });
      const undone = await manager.undoProjectResearchWrite(
        tempDir,
        projA.meta.id,
        thread.meta.id,
        res.appliedResearchWrites[0].id,
      );
      expect(undone.ok).toBe(true);
      if (undone.ok) {
        expect(undone.project.meta.id).toBe(projB.meta.id);
      }
      expect(getResearchNote(tempDir, projB.meta.id, noteB.id)?.markdown).toBe(
        "Secret Beta research.",
      );
    } finally {
      await manager.closeAll();
    }

    // Chat context lists active project index + other workspace projects
    const serializedCtx = JSON.stringify(capturedContexts[0] ?? {});
    expect(serializedCtx).toContain(`Research notes index: Alpha Note [noteId=${noteA.id}]`);
    expect(serializedCtx).toContain(`Other projects: Project B [projectId=${projB.meta.id}]`);
  });

  it("exposes fixed 6-tool surface, searches across projects, handles non-vision image error, and runs search_web/fetch_url", async () => {
    const projA = createProject(tempDir, { name: "Search A" });
    const projB = createProject(tempDir, { name: "Search B" });
    const postA1 = createPost(tempDir, {
      title: "Alpha One",
      projectId: projA.meta.id,
      markdown: "Local keyword zebra inside active post.",
    });
    const postB = createPost(tempDir, {
      title: "Beta Match",
      projectId: projB.meta.id,
      markdown: "Foreign project zebra is searchable too.",
    });

    const webFetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("duckduckgo.com")) {
        return new Response(
          '<div class="result"><a class="result__a" href="https://example.com/zebra">Zebra Guide</a><a class="result__snippet">Wild zebra facts</a></div>',
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      return new Response(
        '<html><head><title>Zebra Guide</title></head><body><p>Detailed zebra reference text.</p></body></html>',
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }) as unknown as typeof fetch;

    const seenContexts: PiContext[] = [];
    const faux = fauxProvider({
      provider: "faux-six",
      models: [{ id: "faux-text", input: ["text"] }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("search_local", { query: "zebra" }, { id: "s1" }),
          fauxToolCall("search_web", { query: "zebra facts" }, { id: "w1" }),
          fauxToolCall("fetch_url", { url: "https://example.com/zebra" }, { id: "f1" }),
          fauxToolCall("read_file", { kind: "image", id: "chart.png" }, { id: "img1" }),
        ],
        { stopReason: "toolUse" },
      ),
      (ctx: PiContext): AssistantMessage => {
        seenContexts.push(ctx);
        return fauxAssistantMessage([fauxText("Done researching.")]);
      },
    ]);

    const res = await runCritiqueChatWithMcp({
      settings: {
        ...DEFAULT_SETTINGS,
        webSearch: { provider: "duckduckgo" },
      },
      postId: postA1.meta.id,
      postTitle: postA1.meta.title,
      markdown: postA1.markdown,
      project: {
        id: projA.meta.id,
        name: projA.meta.name,
        researchNotes: [],
        siblingDrafts: [],
        posts: [{ id: postA1.meta.id, title: postA1.meta.title }],
      },
      history: [],
      userContent: "Search local, web, fetch, and try reading an image",
      mcpManager: null,
      mcpServers: [],
      modelsOverride: {
        models,
        modelRef: { provider: "faux-six", modelId: "faux-text" },
      },
      searchLocalWorkspace: ({ query }) => [
        {
          kind: "post",
          id: postA1.meta.id,
          title: postA1.meta.title,
          projectId: projA.meta.id,
          projectName: projA.meta.name,
          snippet: `matched ${query}`,
        },
        {
          kind: "post",
          id: postB.meta.id,
          title: postB.meta.title,
          projectId: projB.meta.id,
          projectName: projB.meta.name,
          snippet: `matched ${query} in B`,
        },
      ],
      webFetchImpl,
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
    expect(Array.from(activeToolSet).sort()).toEqual([
      "fetch_url",
      "propose_file_edit",
      "read_file",
      "search_local",
      "search_web",
      "write_file",
    ]);

    const toolTexts = (lastCtx?.messages ?? [])
      .filter((m) => m.role === "toolResult")
      .flatMap((m) => m.content)
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text);
    expect(toolTexts.some((t) => t.includes(postA1.meta.id) && t.includes(postB.meta.id))).toBe(true);
    expect(toolTexts.some((t) => t.includes("Zebra Guide") && t.includes("Wild zebra facts"))).toBe(true);
    expect(toolTexts.some((t) => t.includes("<untrusted_web_content") && t.includes("Detailed zebra reference text."))).toBe(true);
    expect(toolTexts.some((t) => t.includes("does not support image input"))).toBe(true);
    expect(res.toolTraces.find((t) => t.tool === "read_file")?.status).toBe("error");
    expect(res.toolTraces.find((t) => t.tool === "search_local")?.status).toBe("done");
    expect(res.toolTraces.find((t) => t.tool === "search_web")?.status).toBe("done");
    expect(res.toolTraces.find((t) => t.tool === "fetch_url")?.status).toBe("done");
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
