import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  appendChatMessage,
  appendTrajectoryEvent,
  appendTrajectorySettle,
  createPost,
  createSnapshot,
  deletePost,
  getPost,
  getSettings,
  getTrajectoryStats,
  listPosts,
  restoreSnapshot,
  saveContextPack,
  savePostDraft,
  saveSettings,
  updateChatProposalStatus,
} from "../daemon/storage.ts";
import { createMemorySecrets } from "../daemon/secrets.ts";
import { createAnvilServer, validateLocalRequest } from "../daemon/server.ts";
import type http from "node:http";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-test-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("storage", () => {
  it("creates, lists, updates, and deletes per-post Markdown bundles", () => {
    const created = createPost(tempDir, {
      title: "My First Essay",
      markdown: "Hello world.",
    });
    expect(created.meta.slug).toBe("my-first-essay");

    const second = createPost(tempDir, {
      title: "My First Essay",
    });
    expect(second.meta.slug).toBe("my-first-essay-2");

    const list = listPosts(tempDir);
    expect(list).toHaveLength(2);

    savePostDraft(tempDir, created.meta.id, { markdown: "Updated body." });
    saveContextPack(tempDir, created.meta.id, "- Fact 1\n- Quote 2");
    appendChatMessage(tempDir, created.meta.id, {
      role: "assistant",
      content: "Check section 1",
      toolTraces: [{ tool: "memory_search", summary: 'memory_search("thesis")' }],
      proposedEdits: [
        {
          id: "e1",
          targetText: "Updated body.",
          replacementText: "Sharper body.",
          rationale: "More concrete",
          status: "pending",
        },
      ],
    });

    const loaded = getPost(tempDir, created.meta.id);
    expect(loaded?.markdown).toBe("Updated body.");
    expect(loaded?.contextPack).toBe("- Fact 1\n- Quote 2");
    expect(loaded?.chatMessages).toHaveLength(1);
    expect(loaded?.chatMessages[0].toolTraces?.[0].tool).toBe("memory_search");
    expect(loaded?.chatMessages[0].proposedEdits?.[0].replacementText).toBe("Sharper body.");

    expect(deletePost(tempDir, second.meta.id)).toBe(true);
    expect(listPosts(tempDir)).toHaveLength(1);
  });

  it("saves and restores named rewrite snapshots", () => {
    const created = createPost(tempDir, {
      title: "Rewrite test",
      markdown: "Version one.",
    });
    const snap = createSnapshot(tempDir, created.meta.id, "Before restructure");
    savePostDraft(tempDir, created.meta.id, { markdown: "Version two." });
    expect(getPost(tempDir, created.meta.id)?.markdown).toBe("Version two.");

    const restored = restoreSnapshot(tempDir, created.meta.id, snap.id);
    expect(restored.markdown).toBe("Version one.");
  });

  it("persists workspace settings and voice profile locally", () => {
    const initial = getSettings(tempDir);
    expect(initial.activeProvider).toBe("anthropic");

    const updated = saveSettings(tempDir, {
      activeProvider: "mlx-local",
      voiceProfile: {
        ...initial.voiceProfile,
        styleRules: "Write crisp concrete prose.",
        excerpts: "Sample line from my draft.",
        maxCompletionWords: 12,
      },
    });
    expect(updated.activeProvider).toBe("mlx-local");
    expect(updated.inlineModel.provider).toBe("mlx-local");
    expect(updated.voiceProfile.maxCompletionWords).toBe(12);
    expect(updated.voiceProfile.styleRules).toBe("Write crisp concrete prose.");
    expect(updated.voiceProfile.excerpts).toBe("Sample line from my draft.");
    expect(getSettings(tempDir).activeProvider).toBe("mlx-local");
    expect(getSettings(tempDir).inlineModel.provider).toBe("mlx-local");

    // Legacy settings.json without inlineModel/editorialModel migrates cleanly
    fs.writeFileSync(
      path.join(tempDir, "settings.json"),
      JSON.stringify({ activeProvider: "gemini" }),
      "utf8",
    );
    const migrated = getSettings(tempDir);
    expect(migrated.inlineModel.provider).toBe("gemini");
    expect(migrated.editorialModel.provider).toBe("gemini");
  });

  it("migrates legacy voiceProfiles settings and ignores legacy draft postType", () => {
    fs.writeFileSync(
      path.join(tempDir, "settings.json"),
      JSON.stringify({
        voiceProfiles: {
          "long-form": {
            styleRules: "Legacy long-form rules.",
            excerpts: "Legacy excerpt.",
            maxCompletionWords: 16,
          },
          "short-form": {
            styleRules: "Legacy short-form rules.",
            excerpts: "Other excerpt.",
            maxCompletionWords: 10,
          },
        },
      }),
      "utf8",
    );
    const migrated = getSettings(tempDir);
    expect(migrated.voiceProfile).toEqual({
      styleRules: "Legacy long-form rules.",
      excerpts: "Legacy excerpt.",
      maxCompletionWords: 16,
    });

    const postDir = path.join(tempDir, "posts", "legacy-post");
    fs.mkdirSync(postDir, { recursive: true });
    fs.writeFileSync(
      path.join(postDir, "draft.md"),
      `---\nid: legacy-post\nslug: legacy-post\ntitle: Legacy Post\npostType: short-form\ncreatedAt: 2025-01-01T00:00:00.000Z\nupdatedAt: 2025-01-01T00:00:00.000Z\npinnedSources: []\n---\n\nLegacy body.\n`,
      "utf8",
    );
    const loaded = getPost(tempDir, "legacy-post");
    expect(loaded?.meta.title).toBe("Legacy Post");
    expect("postType" in (loaded?.meta ?? {})).toBe(false);
    expect(listPosts(tempDir).some((p) => p.id === "legacy-post")).toBe(true);

    savePostDraft(tempDir, "legacy-post", { markdown: "Updated legacy body." });
    const rawDraft = fs.readFileSync(path.join(postDir, "draft.md"), "utf8");
    expect(rawDraft).not.toContain("postType:");
    expect(rawDraft).toContain("Updated legacy body.");
  });

  it("deduplicates context snapshots, appends trajectories, and summarizes telemetry stats", () => {
    const event1 = appendTrajectoryEvent(tempDir, {
      id: "evt-1",
      postId: "p1",
      kind: "tab",
      timestamp: "2026-12-27T00:00:00.000Z",
      docSnapshot: "# Draft\n\nBody",
      contextPack: "- Note",
      recentEdits: [],
      editableRegionBefore: "Writing is ",
      cursorOffset: 11,
      prediction: "hard work.",
      provider: "anthropic",
      model: "claude-3-5-haiku-latest",
      latencyMs: 180,
      outcome: "rejected_explicit",
    });

    const event2 = appendTrajectoryEvent(tempDir, {
      id: "evt-2",
      postId: "p1",
      kind: "tab",
      timestamp: "2026-12-27T00:00:05.000Z",
      docSnapshot: "# Draft\n\nBody",
      contextPack: "- Note",
      recentEdits: [],
      editableRegionBefore: "Writing is ",
      cursorOffset: 11,
      prediction: "iterative rewriting.",
      provider: "anthropic",
      model: "claude-3-5-haiku-latest",
      latencyMs: 140,
      outcome: "accepted_full",
      acceptedText: "iterative rewriting.",
    });

    expect(event1.contextRef).toBe(event2.contextRef);

    const snapshotsDir = path.join(tempDir, "trajectories", "snapshots");
    expect(fs.readdirSync(snapshotsDir)).toHaveLength(1);

    appendTrajectorySettle(tempDir, {
      id: "evt-1",
      postId: "p1",
      editableRegionAfter: "Writing is iterative rewriting.",
      settledAt: "2026-12-27T00:00:07.000Z",
    });

    const lines = fs
      .readFileSync(path.join(tempDir, "trajectories", "events.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(3);

    const stats = getTrajectoryStats(tempDir);
    expect(stats.totalEvents).toBe(2);
    expect(stats.acceptedFull).toBe(1);
    expect(stats.rejectedExplicit).toBe(1);
    expect(stats.acceptRate).toBe(50);
    expect(stats.avgLatencyMs).toBe(160);
    expect(stats.byKind.chat).toBe(0);
  });

  it("persists chat proposal and tool call status updates across reloads", () => {
    const post = createPost(tempDir, {
      title: "Proposal status test",
    });
    appendChatMessage(tempDir, post.meta.id, {
      role: "assistant",
      content: "Review these cards.",
      proposedEdits: [
        {
          id: "edit-1",
          targetText: "old",
          replacementText: "new",
          rationale: "tighter",
          status: "pending",
        },
      ],
      proposedResearchUpdates: [
        {
          id: "res-1",
          action: "create_note",
          title: "Notes",
          content: "body",
          rationale: "save",
          status: "pending",
        },
      ],
      proposedToolCalls: [
        {
          id: "call-1",
          serverId: "srv",
          serverName: "Srv",
          toolName: "write",
          arguments: { a: 1 },
          summary: "Srv:write",
          status: "pending",
        },
      ],
    });

    updateChatProposalStatus(tempDir, post.meta.id, "edit-1", { status: "accepted" });
    updateChatProposalStatus(tempDir, post.meta.id, "res-1", {
      status: "applied",
      appliedTarget: { projectId: "proj-1", noteId: "n-1" },
    });
    updateChatProposalStatus(tempDir, post.meta.id, "call-1", {
      status: "approved",
      resultPreview: "done",
      isError: false,
    });

    const reloaded = getPost(tempDir, post.meta.id)!;
    expect(reloaded.chatMessages[0].proposedEdits?.[0].status).toBe("accepted");
    expect(reloaded.chatMessages[0].proposedResearchUpdates?.[0].status).toBe("applied");
    expect(reloaded.chatMessages[0].proposedResearchUpdates?.[0].appliedTarget).toEqual({
      projectId: "proj-1",
      noteId: "n-1",
    });
    expect(reloaded.chatMessages[0].proposedToolCalls?.[0].status).toBe("approved");
    expect(reloaded.chatMessages[0].proposedToolCalls?.[0].resultPreview).toBe("done");
  });
});

describe("validateLocalRequest", () => {
  const fakeReq = (url: string, method: string, headers: Record<string, string>) =>
    ({ url, method, headers }) as unknown as http.IncomingMessage;

  it("blocks bad hosts, cross-site requests, external origins, and missing auth tokens", () => {
    expect(
      validateLocalRequest(fakeReq("/api/posts", "GET", { host: "evil.example:42424" })).ok,
    ).toBe(false);
    expect(
      validateLocalRequest(
        fakeReq("/api/posts", "POST", { host: "127.0.0.1:42424", "sec-fetch-site": "cross-site" }),
      ).ok,
    ).toBe(false);
    expect(
      validateLocalRequest(
        fakeReq("/api/posts", "POST", { host: "127.0.0.1:42424", origin: "https://evil.example" }),
      ).ok,
    ).toBe(false);
    expect(
      validateLocalRequest(
        fakeReq("/api/posts", "GET", { host: "127.0.0.1:42424", origin: "anvil://app" }),
      ).ok,
    ).toBe(true);
    expect(
      validateLocalRequest(
        fakeReq("/api/posts", "GET", { host: "127.0.0.1:42424", origin: "http://127.0.0.1:5174" }),
      ).ok,
    ).toBe(true);

    // Health stays open; mutating/data endpoints enforce token when configured
    expect(
      validateLocalRequest(fakeReq("/api/health", "GET", { host: "127.0.0.1:42424" }), "secret").ok,
    ).toBe(true);
    expect(
      validateLocalRequest(fakeReq("/api/posts", "GET", { host: "127.0.0.1:42424" }), "secret"),
    ).toMatchObject({ ok: false, status: 401 });
    expect(
      validateLocalRequest(
        fakeReq("/api/posts", "GET", {
          host: "127.0.0.1:42424",
          authorization: "Bearer secret",
        }),
        "secret",
      ).ok,
    ).toBe(true);
  });
});

describe("daemon HTTP API", () => {
  it("handles health, posts, settings+secretStatus, generic mcp status, next-edit, cmd-k, and trajectory stats", async () => {
    const secrets = createMemorySecrets();
    const server = createAnvilServer({
      dataDir: tempDir,
      secrets,
      mcpFetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    try {
      const health = await fetch(`${base}/api/health`).then((r) => r.json() as Promise<{ ok: boolean }>);
      expect(health.ok).toBe(true);

      const settingsEnv = await fetch(`${base}/api/settings`).then(
        (r) => r.json() as Promise<{ settings: { activeProvider: string }; secretStatus: { backend: string } }>,
      );
      expect(settingsEnv.settings.activeProvider).toBe("anthropic");
      expect(settingsEnv.secretStatus.backend).toBe("memory");

      const mcpStatus = await fetch(`${base}/api/mcp/status`).then(
        (r) => r.json() as Promise<{ servers: unknown[] }>,
      );
      expect(mcpStatus.servers).toEqual([]);

      const createRes = await fetch(`${base}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "API Essay", markdown: "Draft 1" }),
      });
      expect(createRes.status).toBe(201);
      const { post } = (await createRes.json()) as { post: { meta: { id: string } } };

      const snapRes = await fetch(`${base}/api/posts/${post.meta.id}/snapshots`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "v1" }),
      });
      expect(snapRes.status).toBe(201);
      const { snapshot } = (await snapRes.json()) as { snapshot: { id: string } };

      await fetch(`${base}/api/posts/${post.meta.id}/draft`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ markdown: "Draft 2" }),
      });

      const restoreRes = await fetch(
        `${base}/api/posts/${post.meta.id}/snapshots/${snapshot.id}/restore`,
        { method: "POST" },
      );
      const restored = (await restoreRes.json()) as { post: { markdown: string } };
      expect(restored.post.markdown).toBe("Draft 1");

      const tabRes = await fetch(`${base}/api/tab/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          postId: post.meta.id,
          docMarkdown: "Draft 1",
          prefix: "Draft 1 ",
          suffix: "",
          cursorOffset: 8,
          contextPack: "",
          recentChatTurns: [],
          recentEdits: [],
          cadence: "standard",
        }),
      });
      const tabJson = (await tabRes.json()) as { suggestion: string; skippedReason?: string };
      expect(tabJson.suggestion).toBe("");
      expect(tabJson.skippedReason).toBe("no_api_key");

      // SSE Tab completion stream endpoint
      const tabStreamRes = await fetch(`${base}/api/tab/complete/stream`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          postId: post.meta.id,
          docMarkdown: "Draft 1",
          prefix: "Draft 1 ",
          suffix: "",
          cursorOffset: 8,
          contextPack: "",
          recentChatTurns: [],
          recentEdits: [],
          cadence: "standard",
        }),
      });
      expect(tabStreamRes.status).toBe(200);
      expect(tabStreamRes.headers.get("content-type")).toContain("text/event-stream");
      const tabStreamBody = await tabStreamRes.text();
      expect(tabStreamBody).toContain('"type":"done"');
      expect(tabStreamBody).toContain('"skippedReason":"no_api_key"');

      // SSE Chat stream endpoint (graceful no-key response persisted)
      const chatStreamRes = await fetch(`${base}/api/posts/${post.meta.id}/chat/stream`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "Critique this" }),
      });
      expect(chatStreamRes.status).toBe(200);
      expect(chatStreamRes.headers.get("content-type")).toContain("text/event-stream");
      const chatStreamBody = await chatStreamRes.text();
      expect(chatStreamBody).toContain('"type":"user_message"');
      expect(chatStreamBody).toContain('"type":"done"');
      expect(chatStreamBody).toContain("No credentials configured");

      const nextEditRes = await fetch(`${base}/api/tab/next-edit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          postId: post.meta.id,
          blocks: [{ blockIndex: 0, type: "paragraph", text: "Only one." }],
          activeBlockIndex: 0,
          recentEdits: [],
          contextPack: "",
        }),
      });
      const nextEditJson = (await nextEditRes.json()) as { suggestion: null };
      expect(nextEditJson.suggestion).toBeNull();

      const cmdKRes = await fetch(`${base}/api/edit/cmd-k`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          postId: post.meta.id,
          instruction: "Tighten",
          selectedText: "Draft 1",
          docMarkdown: "Draft 1",
          contextPack: "",
          recentChatTurns: [],
        }),
      });
      const cmdKJson = (await cmdKRes.json()) as { error?: string };
      expect(cmdKJson.error).toMatch(/No API key/i);

      const evtRes = await fetch(`${base}/api/trajectories/event`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "http-evt-1",
          postId: post.meta.id,
          kind: "tab",
          timestamp: new Date().toISOString(),
          docSnapshot: "Draft 1",
          contextPack: "",
          recentEdits: [],
          editableRegionBefore: "Draft 1",
          cursorOffset: 7,
          prediction: " is short.",
          provider: "anthropic",
          model: "claude-3-5-haiku-latest",
          latencyMs: 120,
          outcome: "accepted_full",
        }),
      });
      expect(evtRes.status).toBe(201);

      const stats = await fetch(`${base}/api/trajectories/stats`).then(
        (r) => r.json() as Promise<{ totalEvents: number; acceptedFull: number }>,
      );
      expect(stats.totalEvents).toBe(1);
      expect(stats.acceptedFull).toBe(1);

      // Reject non-JSON mutation Content-Type
      const badContentType = await fetch(`${base}/api/posts`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ title: "Nope" }),
      });
      expect(badContentType.status).toBe(415);

      // Persisted chat proposal update route
      appendChatMessage(tempDir, post.meta.id, {
        role: "assistant",
        content: "Edit card",
        proposedEdits: [
          {
            id: "http-edit-1",
            targetText: "Draft 1",
            replacementText: "Draft 1+",
            rationale: "polish",
            status: "pending",
          },
        ],
        proposedToolCalls: [
          {
            id: "http-call-1",
            serverId: "srv",
            serverName: "Srv",
            toolName: "write",
            arguments: {},
            summary: "Srv:write",
            status: "pending",
          },
        ],
      });
      const patchRes = await fetch(
        `${base}/api/posts/${post.meta.id}/chat/proposals/http-edit-1`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "dismissed" }),
        },
      );
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as {
        chatMessages: Array<{ proposedEdits?: Array<{ id: string; status?: string }> }>;
      };
      const editedMsg = patchJson.chatMessages.find((m) =>
        m.proposedEdits?.some((e) => e.id === "http-edit-1"),
      );
      expect(editedMsg?.proposedEdits?.[0].status).toBe("rejected");

      const rejectToolRes = await fetch(
        `${base}/api/posts/${post.meta.id}/chat/tool-calls/http-call-1/resolve`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision: "reject" }),
        },
      );
      expect(rejectToolRes.status).toBe(200);
      const rejectToolJson = (await rejectToolRes.json()) as {
        chatMessages: Array<{ proposedToolCalls?: Array<{ id: string; status?: string }> }>;
      };
      const toolMsg = rejectToolJson.chatMessages.find((m) =>
        m.proposedToolCalls?.some((c) => c.id === "http-call-1"),
      );
      expect(toolMsg?.proposedToolCalls?.[0].status).toBe("rejected");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
