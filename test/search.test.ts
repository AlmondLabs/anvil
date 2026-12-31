import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import {
  createPost,
  createProject,
  createProjectChatThread,
  createResearchNote,
  ensureInboxProject,
} from "../daemon/storage.ts";
import {
  buildSearchSnippet,
  searchWorkspace,
  stripMarkdownForSearch,
} from "../daemon/search.ts";
import { createMemorySecrets } from "../daemon/secrets.ts";
import { createAnvilServer } from "../daemon/server.ts";
import {
  buildLocalQuickResults,
  filterQuickActions,
  splitHighlightParts,
} from "../app/src/lib/globalSearch.ts";
import type { ChatThreadMeta, SearchResponse } from "../shared/types.ts";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-search-test-"));
  ensureInboxProject(tempDir);
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("daemon/search helpers", () => {
  it("strips markdown syntax cleanly for full-text search", () => {
    const md = [
      "# Heading Title",
      "",
      "Some **bold** and *italic* text with [a link](https://example.com).",
      "![Diagram alt text](./assets/pic.png)",
      "> A quoted line",
      "- bullet item",
      "1. numbered item",
      "```ts",
      "const token = 'alpha';",
      "```",
      "<span>inline html</span>",
    ].join("\n");

    const plain = stripMarkdownForSearch(md);
    expect(plain).toContain("Heading Title");
    expect(plain).toContain("Some bold and italic text with a link.");
    expect(plain).toContain("Diagram alt text");
    expect(plain).toContain("A quoted line");
    expect(plain).toContain("bullet item");
    expect(plain).toContain("numbered item");
    expect(plain).toContain("const token = 'alpha';");
    expect(plain).toContain("inline html");
    expect(plain).not.toContain("https://example.com");
    expect(plain).not.toContain("./assets/pic.png");
    expect(plain).not.toContain("```");
    expect(plain).not.toContain("<span>");
  });

  it("builds centered snippets with ellipses and prioritizes full phrase match", () => {
    const text =
      "First sentence talks about general writing habits. " +
      "Later on we mention editorial momentum and staying in control of every paragraph during long drafting sessions. " +
      "Finally we conclude with notes about calm software design.";

    const snippet = buildSearchSnippet(
      text,
      "editorial momentum",
      ["editorial", "momentum"],
      90,
    );
    expect(snippet).toBeDefined();
    expect(snippet!).toContain("editorial momentum");
    expect(snippet!.startsWith("…")).toBe(true);
    expect(snippet!.endsWith("…")).toBe(true);

    expect(buildSearchSnippet("", "momentum", ["momentum"])).toBeUndefined();
    expect(
      buildSearchSnippet(text, "nonexistent", ["nonexistent"]),
    ).toBeUndefined();
  });
});

describe("searchWorkspace", () => {
  it("finds posts, research, projects, and chats (including remote threads) with AND matching and ranking", () => {
    const projA = createProject(tempDir, {
      name: "Essay Series",
      description: "Essays about high-craft prose and calm tools",
    });
    const projB = createProject(tempDir, {
      name: "Systems Notes",
      description: "Architecture docs",
    });

    // Posts for ranking test: exact > prefix > phrase in title > body match
    createPost(tempDir, {
      title: "Momentum",
      projectId: projA.meta.id,
      markdown: "Short essay.",
    });
    createPost(tempDir, {
      title: "Momentum for writers",
      projectId: projA.meta.id,
      markdown: "Prefix match.",
    });
    createPost(tempDir, {
      title: "Keeping momentum alive",
      projectId: projA.meta.id,
      markdown: "Contains phrase in title.",
    });
    createPost(tempDir, {
      title: "Unrelated title",
      projectId: projB.meta.id,
      markdown:
        "This draft discusses **editorial momentum** deep inside the body text with extra context.",
    });

    createResearchNote(tempDir, projA.meta.id, {
      title: "Survey Findings",
      markdown: "Readers prefer quiet cues that preserve momentum and voice.",
    });

    createProjectChatThread(tempDir, projA.meta.id, {
      title: "Critique momentum intro",
    });

    const remoteThread: ChatThreadMeta = {
      id: "remote-chat-1",
      projectId: projB.meta.id,
      title: "Remote momentum brainstorm",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messageCount: 3,
      isRemote: true,
      homeMacName: "Studio Mac",
      reachable: false,
    };

    const allRes = searchWorkspace(tempDir, {
      query: "momentum",
      getProjectThreads: (pid) => (pid === projB.meta.id ? [remoteThread] : []),
    });

    expect(allRes.total).toBeGreaterThanOrEqual(6);
    const postResults = allRes.results.filter((r) => r.kind === "post");
    expect(postResults.map((r) => r.title)).toEqual([
      "Momentum",
      "Momentum for writers",
      "Keeping momentum alive",
      "Unrelated title",
    ]);

    const bodyHit = postResults[3];
    expect(bodyHit.matchedIn).toBe("body");
    expect(bodyHit.snippet).toContain("editorial momentum");

    const researchHit = allRes.results.find((r) => r.kind === "research");
    expect(researchHit?.title).toBe("Survey Findings");
    expect(researchHit?.matchedIn).toBe("body");
    expect(researchHit?.snippet).toContain("momentum");

    const remoteHit = allRes.results.find((r) => r.id === "remote-chat-1");
    expect(remoteHit?.kind).toBe("chat");
    expect(remoteHit?.isRemote).toBe(true);
    expect(remoteHit?.homeMacName).toBe("Studio Mac");
    expect(remoteHit?.reachable).toBe(false);

    // Multi-token AND across title + body + projectName
    const andRes = searchWorkspace(tempDir, {
      query: "systems editorial",
    });
    expect(andRes.results).toHaveLength(1);
    expect(andRes.results[0].title).toBe("Unrelated title");

    // Project description search
    const projRes = searchWorkspace(tempDir, {
      query: "calm tools",
      types: ["project"],
    });
    expect(projRes.results).toHaveLength(1);
    expect(projRes.results[0].id).toBe(projA.meta.id);
    expect(projRes.results[0].matchedIn).toBe("body");

    // Project scope filter
    const scopedRes = searchWorkspace(tempDir, {
      query: "momentum",
      projectId: projB.meta.id,
      getProjectThreads: (pid) => (pid === projB.meta.id ? [remoteThread] : []),
    });
    expect(scopedRes.results.every((r) => r.projectId === projB.meta.id)).toBe(true);
    expect(scopedRes.results.some((r) => r.title === "Unrelated title")).toBe(true);
    expect(scopedRes.results.some((r) => r.id === "remote-chat-1")).toBe(true);
  });

  it("returns recent items ordered by updatedAt when query is empty", () => {
    const p1 = createPost(tempDir, { title: "Older post", markdown: "One." });
    const p2 = createPost(tempDir, { title: "Newer post", markdown: "Two." });
    // Ensure deterministic timestamps
    const olderTs = "2026-01-01T00:00:00.000Z";
    const newerTs = "2026-06-01T00:00:00.000Z";
    const p1Path = path.join(tempDir, "posts", p1.meta.id, "draft.md");
    const p2Path = path.join(tempDir, "posts", p2.meta.id, "draft.md");
    fs.writeFileSync(
      p1Path,
      fs.readFileSync(p1Path, "utf8").replace(/updatedAt: .*/, `updatedAt: ${olderTs}`),
      "utf8",
    );
    fs.writeFileSync(
      p2Path,
      fs.readFileSync(p2Path, "utf8").replace(/updatedAt: .*/, `updatedAt: ${newerTs}`),
      "utf8",
    );

    const res = searchWorkspace(tempDir, { query: "", types: ["post"] });
    expect(res.results.map((r) => r.id)).toEqual([p2.meta.id, p1.meta.id]);
  });
});

describe("GET /api/search HTTP route", () => {
  it("filters by query, type, and projectId over HTTP", async () => {
    const proj = createProject(tempDir, { name: "HTTP Search Project" });
    createPost(tempDir, {
      title: "Draft Alpha",
      projectId: proj.meta.id,
      markdown: "Hidden phrase: quantum calligraphy.",
    });
    createResearchNote(tempDir, proj.meta.id, {
      title: "Note Beta",
      markdown: "Also mentions quantum calligraphy.",
    });

    const server = createAnvilServer({
      dataDir: tempDir,
      secrets: createMemorySecrets(),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const res = await fetch(
        `${base}/api/search?q=${encodeURIComponent("quantum calligraphy")}&type=post&projectId=${encodeURIComponent(proj.meta.id)}`,
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as SearchResponse;
      expect(data.query).toBe("quantum calligraphy");
      expect(data.total).toBe(1);
      expect(data.results).toHaveLength(1);
      expect(data.results[0].kind).toBe("post");
      expect(data.results[0].title).toBe("Draft Alpha");
      expect(data.results[0].matchedIn).toBe("body");
      expect(data.results[0].snippet).toContain("quantum calligraphy");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("app/src/lib/globalSearch helpers", () => {
  it("splits highlight parts case-insensitively with longest-token priority", () => {
    const parts = splitHighlightParts("Writing with Anvil AI", "anvil ai");
    expect(parts).toEqual([
      { text: "Writing with ", match: false },
      { text: "Anvil", match: true },
      { text: " ", match: false },
      { text: "AI", match: true },
    ]);

    expect(splitHighlightParts("Hello world", "")).toEqual([
      { text: "Hello world", match: false },
    ]);
  });

  it("filters and ranks quick actions by label and keywords", () => {
    const actions = [
      { id: "settings", label: "Open Settings", keywords: ["preferences"] },
      { id: "new-post", label: "New post", keywords: ["draft", "create"] },
      { id: "mcp", label: "Settings: MCP Servers", keywords: ["tools"] },
    ];

    expect(filterQuickActions(actions, "")).toHaveLength(3);
    expect(filterQuickActions(actions, "draft").map((a) => a.id)).toEqual([
      "new-post",
    ]);
    expect(filterQuickActions(actions, "settings").map((a) => a.id)).toEqual([
      "mcp",
      "settings",
    ]);
  });

  it("builds local quick results with recents priority and filters", () => {
    const inbox = {
      id: "inbox",
      slug: "inbox",
      name: "Inbox",
      isDefault: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      pinnedSources: [],
    };
    const posts = [
      {
        id: "old",
        slug: "old",
        title: "Old essay",
        projectId: "inbox",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
        pinnedSources: [],
      },
      {
        id: "new",
        slug: "new",
        title: "New essay",
        projectId: "inbox",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-05-01T00:00:00.000Z",
        pinnedSources: [],
      },
    ];

    const emptyQuery = buildLocalQuickResults({
      posts,
      projects: [inbox],
      projectBundles: {},
      query: "",
      typeFilter: "post",
      recentRefs: [{ kind: "post", id: "old", projectId: "inbox", visitedAt: 999 }],
    });
    expect(emptyQuery.map((r) => r.id)).toEqual(["old", "new"]);

    const typedQuery = buildLocalQuickResults({
      posts,
      projects: [inbox],
      projectBundles: {},
      query: "new",
      typeFilter: "all",
    });
    expect(typedQuery.map((r) => r.id)).toEqual(["new"]);
  });
});
