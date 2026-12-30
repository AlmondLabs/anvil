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
  saveProjectContextPack,
  saveResearchNote,
} from "../daemon/storage.ts";
import {
  extractManualContextPackText,
  upsertPinnedSection,
  upsertProjectResearchDigest,
} from "../daemon/context-pack.ts";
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
      contextPack: "- Key stat: July 2026 Pangram launch.",
    });
    expect(proj.meta.slug).toBe("ai-writing-series");
    expect(listProjects(tempDir)).toHaveLength(1);

    const post = createPost(tempDir, {
      title: "Essay Part 1",
      postType: "long-form",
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

  it("migrates ungrouped posts to Inbox and imports legacy manual Context Pack idempotently", () => {
    // Simulate legacy ungrouped post on disk without projectId
    const postDir = path.join(tempDir, "posts", "legacy-essay");
    fs.mkdirSync(postDir, { recursive: true });
    const oldTs = "2025-05-01T10:00:00.000Z";
    fs.writeFileSync(
      path.join(postDir, "draft.md"),
      `---\nid: legacy-essay\nslug: legacy-essay\ntitle: Legacy Essay\npostType: long-form\ncreatedAt: ${oldTs}\nupdatedAt: ${oldTs}\npinnedSources: []\n---\n\nLegacy body.\n`,
      "utf8",
    );

    // Simulate legacy project with hand-written manual notes + managed pinned block
    const proj = createProject(tempDir, { name: "Legacy Project" });
    let legacyPack = "### Thesis\n- Writers stay in the driver's seat.\n";
    legacyPack = upsertPinnedSection(
      legacyPack,
      "src-1",
      "Survey",
      "mcp",
      "- 71% prefer quiet inline cues.",
    );
    saveProjectContextPack(tempDir, proj.meta.id, legacyPack);
    expect(extractManualContextPackText(legacyPack)).toContain(
      "Writers stay in the driver's seat.",
    );
    expect(extractManualContextPackText(legacyPack)).not.toContain("71%");

    migrateProjectWorkspace(tempDir);

    const migratedPost = getPost(tempDir, "legacy-essay");
    expect(migratedPost?.meta.projectId).toBe(INBOX_PROJECT_ID);
    expect(migratedPost?.meta.updatedAt).toBe(oldTs);

    const notes = listResearchNotes(tempDir, proj.meta.id);
    expect(notes).toHaveLength(1);
    expect(notes[0].title).toBe("Imported Context");
    expect(notes[0].source).toBe("legacy-context-pack");
    const imported = getResearchNote(tempDir, proj.meta.id, notes[0].id);
    expect(imported?.markdown).toContain("Writers stay in the driver's seat.");

    const updatedProj = getProject(tempDir, proj.meta.id);
    expect(updatedProj?.contextPack).toContain("<!-- anvil:project-research start -->");
    expect(extractManualContextPackText(updatedProj?.contextPack ?? "")).toBe("");

    // Running migration a second time does not duplicate Imported Context
    migrateProjectWorkspace(tempDir);
    expect(listResearchNotes(tempDir, proj.meta.id)).toHaveLength(1);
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

    // update_context_pack
    const updatedCtx = applyResearchUpdate(tempDir, proj.meta.id, {
      action: "update_context_pack",
      title: "Core findings",
      content: "- Keep essays concrete.",
    });
    expect(updatedCtx.project.contextPack).toContain("Keep essays concrete.");
  });

  it("upserts project research digest without overwriting manual notes", () => {
    const base = "Manual thesis note.\n";
    const first = upsertProjectResearchDigest(base, "- Claim A");
    expect(first).toContain("Manual thesis note.");
    expect(first).toContain("Claim A");

    const second = upsertProjectResearchDigest(first, "- Claim B");
    expect(second).toContain("Manual thesis note.");
    expect(second).toContain("Claim B");
    expect(second).not.toContain("Claim A");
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

  it("shares byte-identical Tier 1 Project Context Pack prefix across sibling drafts", () => {
    const sharedPack = "- Shared fact: Tab stays under 300ms warm.";
    const longDraftPrompt = buildTabPrompt(
      {
        postId: "long-1",
        postType: "long-form",
        docMarkdown: "Long essay body.",
        prefix: "Long essay ",
        suffix: "",
        cursorOffset: 11,
        projectName: "Speed Series",
        projectContextPack: sharedPack,
        contextPack: "",
        recentChatTurns: [],
        recentEdits: [],
        cadence: "standard",
      },
      DEFAULT_SETTINGS,
    );
    const secondLongDraftPrompt = buildTabPrompt(
      {
        postId: "long-2",
        postType: "long-form",
        docMarkdown: "Another essay body.",
        prefix: "Another essay ",
        suffix: "",
        cursorOffset: 14,
        projectName: "Speed Series",
        projectContextPack: sharedPack,
        contextPack: "",
        recentChatTurns: [],
        recentEdits: [],
        cadence: "standard",
      },
      DEFAULT_SETTINGS,
    );
    expect(longDraftPrompt.staticPrefix).toContain("Speed Series");
    expect(longDraftPrompt.staticPrefix).toContain(sharedPack);
    expect(longDraftPrompt.staticPrefix).toBe(secondLongDraftPrompt.staticPrefix);
  });

  it("serves project, research, Inbox guard, assets, and automatic background digest", async () => {
    const server = createAnvilServer({
      dataDir: tempDir,
      secrets: createMemorySecrets(),
      digestDebounceMs: 25,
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

      // Creating research note automatically refreshes background digest without AI creds
      const createNoteRes = await fetch(`${base}/api/projects/${pid}/research`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Field Notes",
          markdown: "Writers gained 22% faster drafting velocity in 2026.",
        }),
      });
      expect(createNoteRes.status).toBe(201);
      const { note } = (await createNoteRes.json()) as { note: { id: string } };

      await new Promise((r) => setTimeout(r, 120));
      const afterCreate = getProject(tempDir, pid);
      expect(afterCreate?.contextPack).toContain("Project Research Digest");
      expect(afterCreate?.contextPack).toContain("22%");

      // Updating research note updates digest automatically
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
      await new Promise((r) => setTimeout(r, 120));
      const afterUpdate = getProject(tempDir, pid);
      expect(afterUpdate?.contextPack).toContain("37%");

      // Deleting last research note clears digest automatically
      const delNoteRes = await fetch(
        `${base}/api/projects/${pid}/research/${note.id}`,
        { method: "DELETE" },
      );
      expect(delNoteRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 120));
      expect(getProject(tempDir, pid)?.contextPack).toBe("");

      // Apply endpoint still works and triggers digest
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
      await new Promise((r) => setTimeout(r, 120));
      expect(getProject(tempDir, pid)?.contextPack).toContain("64%");

      // Assign a draft and verify project listing keeps Inbox first
      const draft = createPost(tempDir, {
        title: "Companion post",
        postType: "short-form",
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
