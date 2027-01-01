import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import {
  applyResearchUpdate,
  createPost,
  createProject,
  createResearchNote,
  deleteProject,
  ensureInboxProject,
  getPost,
  getProject,
  getResearchNote,
  listProjects,
  listResearchNotes,
  migrateProjectWorkspace,
  readProjectAssetPath,
  savePostDraft,
  saveProjectAsset,
  saveResearchNote,
} from "../daemon/storage.ts";
import { parseChatProposals } from "../daemon/chat-engine.ts";
import { buildTabPrompt } from "../daemon/tab-engine.ts";
import { createMemorySecrets } from "../daemon/secrets.ts";
import { createAnvilServer } from "../daemon/server.ts";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";
import { INBOX_PROJECT_ID } from "../shared/types.ts";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-projects-test-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("projects & research storage", () => {
  it("creates projects, moves posts to Inbox on project deletion, and protects Inbox", () => {
    const proj = createProject(tempDir, {
      name: "AI Writing Series",
      description: "Essays and social posts",
    });
    expect(proj.meta.slug).toBe("ai-writing-series");
    expect(listProjects(tempDir)).toHaveLength(1);

    const post = createPost(tempDir, {
      title: "Essay Part 1",
      projectId: proj.meta.id,
      markdown: "Draft body.",
    });
    expect(getPost(tempDir, post.meta.id)?.meta.projectId).toBe(proj.meta.id);

    // Deleting project moves posts to Inbox instead of deleting or orphaning them
    expect(deleteProject(tempDir, proj.meta.id)).toBe(true);
    const remaining = listProjects(tempDir);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(INBOX_PROJECT_ID);
    expect(remaining[0].isDefault).toBe(true);
    const moved = getPost(tempDir, post.meta.id);
    expect(moved).not.toBeNull();
    expect(moved?.meta.projectId).toBe(INBOX_PROJECT_ID);
    expect(moved?.markdown).toBe("Draft body.");

    // Inbox cannot be deleted
    expect(() => deleteProject(tempDir, INBOX_PROJECT_ID)).toThrow();
    expect(getProject(tempDir, INBOX_PROJECT_ID)).not.toBeNull();
  });

  it("migrates ungrouped posts to Inbox and persists per-post tabResearchNoteIds", () => {
    // Simulate legacy ungrouped post on disk without projectId
    const postDir = path.join(tempDir, "posts", "legacy-essay");
    fs.mkdirSync(postDir, { recursive: true });
    const oldTs = "2025-05-01T10:00:00.000Z";
    fs.writeFileSync(
      path.join(postDir, "draft.md"),
      `---\nid: legacy-essay\nslug: legacy-essay\ntitle: Legacy Essay\npostType: long-form\ncreatedAt: ${oldTs}\nupdatedAt: ${oldTs}\npinnedSources: []\n---\n\nLegacy body.\n`,
      "utf8",
    );

    migrateProjectWorkspace(tempDir);

    const migratedPost = getPost(tempDir, "legacy-essay");
    expect(migratedPost?.meta.projectId).toBe(INBOX_PROJECT_ID);
    expect(migratedPost?.meta.updatedAt).toBe(oldTs);

    // Persisting and clearing tabResearchNoteIds (including empty [])
    const proj = createProject(tempDir, { name: "Alpha" });
    const post = createPost(tempDir, {
      title: "Scoped Essay",
      projectId: proj.meta.id,
      markdown: "Draft.",
    });
    expect(getPost(tempDir, post.meta.id)?.meta.tabResearchNoteIds).toBeUndefined();

    savePostDraft(tempDir, post.meta.id, { tabResearchNoteIds: ["n1", "n2", "n1"] });
    expect(getPost(tempDir, post.meta.id)?.meta.tabResearchNoteIds).toEqual(["n1", "n2"]);

    savePostDraft(tempDir, post.meta.id, { tabResearchNoteIds: [] });
    expect(getPost(tempDir, post.meta.id)?.meta.tabResearchNoteIds).toEqual([]);

    // Moving post to another project resets tabResearchNoteIds to auto (undefined)
    savePostDraft(tempDir, post.meta.id, { projectId: INBOX_PROJECT_ID });
    expect(getPost(tempDir, post.meta.id)?.meta.tabResearchNoteIds).toBeUndefined();

    // Explicit null resets to auto (undefined)
    savePostDraft(tempDir, post.meta.id, { tabResearchNoteIds: ["n9"] });
    savePostDraft(tempDir, post.meta.id, { tabResearchNoteIds: null });
    expect(getPost(tempDir, post.meta.id)?.meta.tabResearchNoteIds).toBeUndefined();
  });

  it("saves and reads project assets for rich research images", () => {
    const inbox = ensureInboxProject(tempDir);
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const saved = saveProjectAsset(tempDir, inbox.meta.id, "chart.png", pngBytes);
    expect(saved.url).toContain(`/api/projects/${inbox.meta.id}/assets/`);
    const resolved = readProjectAssetPath(tempDir, inbox.meta.id, saved.filename);
    expect(resolved).not.toBeNull();
    expect(fs.readFileSync(resolved!)).toEqual(pngBytes);
    expect(readProjectAssetPath(tempDir, inbox.meta.id, "../secret.txt")).toBeNull();
  });

  it("supports research note CRUD and all 4 applyResearchUpdate actions", () => {
    const proj = createProject(tempDir, { name: "Newsletter Beat" });
    const note = createResearchNote(tempDir, proj.meta.id, {
      title: "Reader Survey",
      markdown: "- 64% want shorter intros.",
    });
    expect(getResearchNote(tempDir, proj.meta.id, note.id)?.markdown).toContain("64%");

    saveResearchNote(tempDir, proj.meta.id, note.id, {
      markdown: "- 68% want shorter intros.",
    });

    // append_note
    const appended = applyResearchUpdate(tempDir, proj.meta.id, {
      action: "append_note",
      noteId: note.id,
      title: "Reader Survey",
      content: "- Readers prefer concrete examples.",
    });
    expect(appended.note?.markdown).toContain("68%");
    expect(appended.note?.markdown).toContain("concrete examples");

    // create_note
    const created = applyResearchUpdate(tempDir, proj.meta.id, {
      action: "create_note",
      title: "Competitor Notes",
      content: "- Substack launched Pangram scan.",
    });
    expect(created.note?.title).toBe("Competitor Notes");
    expect(created.project.researchNotes).toHaveLength(2);

    // replace_note
    const replaced = applyResearchUpdate(tempDir, proj.meta.id, {
      action: "replace_note",
      noteId: created.note!.id,
      title: "Competitor Notes",
      content: "- Updated synthesis.",
    });
    expect(replaced.note?.markdown).toBe("- Updated synthesis.");
  });

  it("populates estimatedTokens on research note metadata without writing it to frontmatter", () => {
    const proj = createProject(tempDir, { name: "Tokens" });
    const created = createResearchNote(tempDir, proj.meta.id, {
      title: "Metrics",
      markdown: "A concise factual note about writing speed.",
    });
    expect(created.estimatedTokens).toBeGreaterThan(0);
    const listed = listResearchNotes(tempDir, proj.meta.id);
    expect(listed[0].estimatedTokens).toBe(created.estimatedTokens);
    const raw = fs.readFileSync(
      path.join(tempDir, "projects", proj.meta.id, "research", `${created.id}.md`),
      "utf8",
    );
    expect(raw).not.toContain("estimatedTokens");
  });

  it("parses both anvil-edit and anvil-research proposals from chat responses", () => {
    const raw = [
      "Good catch on that stat.",
      "```anvil-edit",
      '{"targetText":"Old sentence.","replacementText":"New sentence.","rationale":"Clearer"}',
      "```",
      "```anvil-research",
      '{"action":"create_note","title":"Latency Benchmarks","content":"- Warm cache <250ms","rationale":"Save benchmark for companion post"}',
      "```",
    ].join("\n");

    const parsed = parseChatProposals(raw);
    expect(parsed.proposedEdits).toHaveLength(1);
    expect(parsed.proposedResearchUpdates).toHaveLength(1);
    expect(parsed.proposedResearchUpdates[0].action).toBe("create_note");
    expect(parsed.proposedResearchUpdates[0].title).toBe("Latency Benchmarks");
    expect(parsed.content).toBe("Good catch on that stat.");
  });

  it("shares byte-identical Tier 1 Reference Notes prefix across sibling drafts", () => {
    const sharedNotes = [
      { id: "n1", title: "Speed Bench", markdown: "- Shared fact: Tab stays under 300ms warm." },
    ];
    const longDraftPrompt = buildTabPrompt(
      {
        postId: "long-1",
        postTitle: "Essay One",
        docMarkdown: "Long essay body.",
        prefix: "Long essay ",
        suffix: "",
        cursorOffset: 11,
        projectName: "Speed Series",
        researchNotes: sharedNotes,
        recentEdits: [],
        cadence: "standard",
      },
      DEFAULT_SETTINGS,
    );
    const secondLongDraftPrompt = buildTabPrompt(
      {
        postId: "long-2",
        postTitle: "Essay Two",
        docMarkdown: "Another essay body.",
        prefix: "Another essay ",
        suffix: "",
        cursorOffset: 14,
        projectName: "Speed Series",
        researchNotes: sharedNotes,
        recentEdits: [],
        cadence: "standard",
      },
      DEFAULT_SETTINGS,
    );
    expect(longDraftPrompt.staticPrefix).toContain("## Reference Notes");
    expect(longDraftPrompt.staticPrefix).toContain("Speed Bench");
    expect(longDraftPrompt.staticPrefix).toContain(sharedNotes[0].markdown);
    expect(longDraftPrompt.staticPrefix).not.toContain("Project Research");
    expect(longDraftPrompt.staticPrefix).toBe(secondLongDraftPrompt.staticPrefix);
  });

  it("serves project, research, Inbox guard, and assets without generating research-digest.md", async () => {
    const server = createAnvilServer({
      dataDir: tempDir,
      secrets: createMemorySecrets(),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Inbox is protected from deletion
      const delInbox = await fetch(`${base}/api/projects/${INBOX_PROJECT_ID}`, {
        method: "DELETE",
      });
      expect(delInbox.status).toBe(400);

      const createRes = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "API Project" }),
      });
      expect(createRes.status).toBe(201);
      const { project } = (await createRes.json()) as {
        project: { meta: { id: string; updatedAt: string } };
      };
      const pid = project.meta.id;

      // Upload and fetch project image asset
      const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const assetRes = await fetch(`${base}/api/projects/${pid}/assets`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          filename: "diagram.png",
          base64: bytes.toString("base64"),
        }),
      });
      expect(assetRes.status).toBe(201);
      const asset = (await assetRes.json()) as { filename: string; url: string };
      const getAsset = await fetch(`${base}${asset.url}`);
      expect(getAsset.status).toBe(200);
      expect(Buffer.from(await getAsset.arrayBuffer())).toEqual(bytes);

      // Creating research note works without generating research-digest.md
      const createNoteRes = await fetch(`${base}/api/projects/${pid}/research`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Field Notes",
          markdown: "Writers gained 22% faster drafting velocity in 2026.",
        }),
      });
      expect(createNoteRes.status).toBe(201);
      const { note } = (await createNoteRes.json()) as {
        note: { id: string; estimatedTokens?: number };
      };
      expect(note.estimatedTokens).toBeGreaterThan(0);
      expect(
        fs.existsSync(path.join(tempDir, "projects", pid, "research-digest.md")),
      ).toBe(false);

      // Updating research note updates estimatedTokens
      const updateNoteRes = await fetch(
        `${base}/api/projects/${pid}/research/${note.id}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            markdown: "Writers gained 37% faster drafting velocity in 2026.",
          }),
        },
      );
      expect(updateNoteRes.status).toBe(200);

      // Deleting research note works cleanly
      const delNoteRes = await fetch(
        `${base}/api/projects/${pid}/research/${note.id}`,
        { method: "DELETE" },
      );
      expect(delNoteRes.status).toBe(200);

      // Apply endpoint still works
      const applyRes = await fetch(`${base}/api/projects/${pid}/research/apply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "create_note",
          title: "Chat Finding",
          content: "Over 64% of readers prefer short openings.",
        }),
      });
      expect(applyRes.status).toBe(200);
      expect(
        fs.existsSync(path.join(tempDir, "projects", pid, "research-digest.md")),
      ).toBe(false);

      // Assign a draft and verify project listing keeps Inbox first
      const draft = createPost(tempDir, {
        title: "Companion post",
        projectId: pid,
      });
      savePostDraft(tempDir, draft.meta.id, { markdown: "Hello world." });
      expect(listProjects(tempDir)[0].id).toBe(INBOX_PROJECT_ID);
      expect(getProject(tempDir, pid)?.researchNotes).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
