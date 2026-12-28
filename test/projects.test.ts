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
  getPost,
  getProject,
  getResearchNote,
  listProjects,
  savePostDraft,
  saveProjectContextPack,
  saveResearchNote,
} from "../daemon/storage.ts";
import { upsertProjectResearchDigest } from "../daemon/context-pack.ts";
import { parseChatProposals } from "../daemon/chat-engine.ts";
import { buildTabPrompt } from "../daemon/tab-engine.ts";
import { createMemorySecrets } from "../daemon/secrets.ts";
import { createAnvilServer } from "../daemon/server.ts";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-projects-test-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("projects & research storage", () => {
  it("creates projects, assigns/unassigns drafts, and keeps drafts on project deletion", () => {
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

    // Deleting project unassigns draft instead of deleting it
    expect(deleteProject(tempDir, proj.meta.id)).toBe(true);
    expect(listProjects(tempDir)).toHaveLength(0);
    const orphan = getPost(tempDir, post.meta.id);
    expect(orphan).not.toBeNull();
    expect(orphan?.meta.projectId).toBeUndefined();
    expect(orphan?.markdown).toBe("Draft body.");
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

  it("serves project, research, apply, and distill HTTP endpoints", async () => {
    const server = createAnvilServer({
      dataDir: tempDir,
      secrets: createMemorySecrets(),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    try {
      const createRes = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "API Project" }),
      });
      expect(createRes.status).toBe(201);
      const { project } = (await createRes.json()) as {
        project: { meta: { id: string } };
      };
      const pid = project.meta.id;

      const applyRes = await fetch(`${base}/api/projects/${pid}/research/apply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "create_note",
          title: "Field Notes",
          content: "Writers gained 22% faster drafting velocity in 2026.",
        }),
      });
      expect(applyRes.status).toBe(200);

      const distillRes = await fetch(`${base}/api/projects/${pid}/context-pack/distill`, {
        method: "POST",
      });
      expect(distillRes.status).toBe(200);
      const distilled = (await distillRes.json()) as {
        project: { contextPack: string };
      };
      expect(distilled.project.contextPack).toContain("Project Research Digest");
      expect(distilled.project.contextPack).toContain("22%");

      // Assign a draft and verify server-side hydration check doesn't fail
      const draft = createPost(tempDir, {
        title: "Companion post",
        postType: "short-form",
        projectId: pid,
      });
      savePostDraft(tempDir, draft.meta.id, { markdown: "Hello world." });
      saveProjectContextPack(tempDir, pid, distilled.project.contextPack);
      expect(getProject(tempDir, pid)?.researchNotes).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
