import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AwakeGuard } from "../daemon/awake.ts";
import { DocSync } from "../daemon/doc-sync.ts";
import { createMemorySecrets, loadSettingsWithSecrets } from "../daemon/secrets.ts";
import { createAnvilServer } from "../daemon/server.ts";
import { SettingsSync } from "../daemon/settings-sync.ts";
import {
  createPost,
  createProject,
  createResearchNote,
  createSnapshot,
  getPost,
  getResearchNote,
  getSettings,
  listSnapshots,
  savePostDraft,
  saveSettings,
} from "../daemon/storage.ts";
import { TailscaleService } from "../daemon/tailscale.ts";
import type {
  PairingCodeInfo,
  PeersStatusResponse,
  SyncConflict,
} from "../shared/types.ts";

let tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fakeAwakeGuard(): AwakeGuard {
  return new AwakeGuard({
    platform: "darwin",
    spawnFn: () => ({
      kill: () => true,
      once: () => undefined as never,
    }),
  });
}

function fakeTailscale(ip: string, dnsName: string): TailscaleService {
  return new TailscaleService({
    bin: "/fake/tailscale",
    exec: async () =>
      JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: `${dnsName}.`, TailscaleIPs: [ip] },
        Peer: {},
      }),
  });
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

beforeEach(() => {
  tempDirs = [];
});

afterEach(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("DocSync allowlist, git bundles, and conflict resolution", () => {
  it("tracks only workspace Markdown/YAML files and ignores runtime, secrets, sqlite, and assets", async () => {
    const dir = makeTempDir("anvil-docsync-allow-");
    const sync = new DocSync({ dataDir: dir, commitDebounceMs: 60_000 });
    try {
      const proj = createProject(dir, { name: "Essays" });
      const post = createPost(dir, {
        title: "First draft",
        projectId: proj.meta.id,
        markdown: "Hello world\n",
      });
      createResearchNote(dir, proj.meta.id, {
        title: "Notes",
        markdown: "Source quote\n",
      });
      createSnapshot(dir, post.meta.id, "v1");

      // Files that must NEVER enter git history
      fs.writeFileSync(path.join(dir, "daemon.lock"), "12345\n", "utf8");
      fs.writeFileSync(path.join(dir, "device-id"), `${randomUUID()}\n`, "utf8");
      fs.writeFileSync(path.join(dir, "peers.json"), "[]\n", "utf8");
      fs.writeFileSync(path.join(dir, "settings.json"), "{}\n", "utf8");
      fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
      fs.writeFileSync(path.join(dir, "logs", "daemon.log"), "log\n", "utf8");
      fs.mkdirSync(path.join(dir, "trajectories"), { recursive: true });
      fs.writeFileSync(path.join(dir, "trajectories", "events.jsonl"), "{}\n", "utf8");
      fs.writeFileSync(
        path.join(dir, "posts", post.meta.id, "assets", "pic.png"),
        Buffer.from([1, 2, 3]),
      );
      fs.mkdirSync(path.join(dir, "projects", proj.meta.id, "chats", "chat-1"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(dir, "projects", proj.meta.id, "chats", "chat-1", "pi-durable.sqlite"),
        Buffer.from("sqlite"),
      );

      const head = await sync.flushCommit("initial");
      expect(head).toMatch(/^[0-9a-f]{40}$/);

      const tracked = execFileSync("git", ["ls-files"], {
        cwd: dir,
        encoding: "utf8",
      })
        .split(/\r?\n/)
        .filter(Boolean)
        .sort();

      expect(tracked.some((f) => f === `posts/${post.meta.id}/draft.md`)).toBe(true);
      expect(tracked.some((f) => f === `projects/${proj.meta.id}/project.yaml`)).toBe(true);
      expect(tracked.some((f) => f === `projects/${proj.meta.id}/research/notes.md`)).toBe(true);
      expect(tracked.some((f) => f.startsWith(`posts/${post.meta.id}/snapshots/`) && f.endsWith(".md"))).toBe(true);

      // Strictly excluded
      expect(tracked.some((f) => f.includes("daemon.lock"))).toBe(false);
      expect(tracked.some((f) => f.includes("device-id"))).toBe(false);
      expect(tracked.some((f) => f.includes("peers.json"))).toBe(false);
      expect(tracked.some((f) => f.includes("settings.json"))).toBe(false);
      expect(tracked.some((f) => f.includes("logs/"))).toBe(false);
      expect(tracked.some((f) => f.includes("trajectories/"))).toBe(false);
      expect(tracked.some((f) => f.includes("assets/"))).toBe(false);
      expect(tracked.some((f) => f.includes("chats/"))).toBe(false);
      expect(tracked.some((f) => f.includes("sqlite"))).toBe(false);
      expect(tracked.some((f) => f.endsWith("snapshots/index.json"))).toBe(false);
    } finally {
      sync.dispose();
    }
  });

  it("cleanly 3-way merges non-overlapping edits and records conflicts on same-line edits", async () => {
    const dirA = makeTempDir("anvil-docsync-a-");
    const dirB = makeTempDir("anvil-docsync-b-");
    const syncA = new DocSync({ dataDir: dirA, commitDebounceMs: 60_000 });
    const syncB = new DocSync({ dataDir: dirB, commitDebounceMs: 60_000 });
    try {
      const postA = createPost(dirA, {
        title: "Shared Essay",
        markdown: "Paragraph one.\n\nParagraph two.\n\nParagraph three.\n",
      });
      await syncA.flushCommit("create shared essay");

      // Initial clone A -> B
      const initial = await syncA.createBundle(await syncB.knownRefs());
      expect(initial.bundle).toBeTruthy();
      const cloned = await syncB.applyBundle(initial.bundle!, {
        fromMacId: "mac-a",
        fromMacName: "Mac A",
      });
      expect(cloned.status).toBe("cloned");
      expect(getPost(dirB, postA.meta.id)?.markdown).toContain("Paragraph two.");

      // Non-overlapping edits on both Macs (keep frontmatter updatedAt aligned for clean body merge)
      const draftPathA = path.join(dirA, "posts", postA.meta.id, "draft.md");
      const draftPathB = path.join(dirB, "posts", postA.meta.id, "draft.md");
      fs.writeFileSync(
        draftPathA,
        fs.readFileSync(draftPathA, "utf8").replace("Paragraph one.", "Paragraph one edited on A."),
        "utf8",
      );
      fs.writeFileSync(
        draftPathB,
        fs.readFileSync(draftPathB, "utf8").replace("Paragraph three.", "Paragraph three edited on B."),
        "utf8",
      );

      const bundleFromA = await syncA.createBundle(await syncB.knownRefs());
      const merged = await syncB.applyBundle(bundleFromA.bundle!, {
        fromMacId: "mac-a",
        fromMacName: "Mac A",
      });
      expect(merged.status).toBe("merged");
      expect(merged.conflicts).toEqual([]);
      const mergedMd = getPost(dirB, postA.meta.id)?.markdown ?? "";
      expect(mergedMd).toContain("Paragraph one edited on A.");
      expect(mergedMd).toContain("Paragraph three edited on B.");

      // Sync merged commit back to A
      const mergeBack = await syncB.createBundle(await syncA.knownRefs());
      const backRes = await syncA.applyBundle(mergeBack.bundle!, {
        fromMacId: "mac-b",
        fromMacName: "Mac B",
      });
      expect(backRes.status).toBe("merged");

      // Same-line conflicting edit
      fs.writeFileSync(
        draftPathA,
        fs.readFileSync(draftPathA, "utf8").replace("Paragraph two.", "Paragraph two FROM A."),
        "utf8",
      );
      fs.writeFileSync(
        draftPathB,
        fs.readFileSync(draftPathB, "utf8").replace("Paragraph two.", "Paragraph two FROM B."),
        "utf8",
      );
      const conflictBundle = await syncA.createBundle(await syncB.knownRefs());
      const conflictRes = await syncB.applyBundle(conflictBundle.bundle!, {
        fromMacId: "mac-a",
        fromMacName: "Mac A",
      });
      expect(conflictRes.status).toBe("conflicted");
      expect(conflictRes.conflicts).toHaveLength(1);
      // Local text kept in place
      expect(getPost(dirB, postA.meta.id)?.markdown).toContain("Paragraph two FROM B.");

      // Resolve by adopting remote content
      const conflictId = conflictRes.conflicts[0].id;
      const resolved = syncB.resolveConflict(conflictId, "use_remote");
      expect(resolved?.id).toBe(conflictId);
      expect(syncB.listConflicts()).toEqual([]);
      expect(getPost(dirB, postA.meta.id)?.markdown).toContain("Paragraph two FROM A.");
    } finally {
      syncA.dispose();
      syncB.dispose();
    }
  });
});

describe("snapshots derived from disk without index.json", () => {
  it("lists snapshots from *.md frontmatter even when index.json is absent", () => {
    const dir = makeTempDir("anvil-snaps-");
    const post = createPost(dir, { title: "Draft", markdown: "v1" });
    const s1 = createSnapshot(dir, post.meta.id, "First cut");
    savePostDraft(dir, post.meta.id, { markdown: "v2" });
    const s2 = createSnapshot(dir, post.meta.id, "Second cut");

    const indexPath = path.join(dir, "posts", post.meta.id, "snapshots", "index.json");
    fs.unlinkSync(indexPath);

    const listed = listSnapshots(dir, post.meta.id);
    expect(listed.map((s) => s.id)).toContain(s1.id);
    expect(listed.map((s) => s.id)).toContain(s2.id);
    expect(listed.find((s) => s.id === s1.id)?.name).toBe("First cut");
    expect(listed.find((s) => s.id === s2.id)?.name).toBe("Second cut");
  });
});

describe("SettingsSync field-level LWW", () => {
  it("syncs voiceProfile, coreTabPrompt, and HTTP MCPs while keeping model slots, providerConfigs, stdio MCPs, and tokens local", () => {
    const dirA = makeTempDir("anvil-settings-a-");
    const dirB = makeTempDir("anvil-settings-b-");
    let clock = Date.parse("2026-12-31T10:00:00.000Z");
    const nextIso = () => {
      clock += 1000;
      return new Date(clock).toISOString();
    };

    const syncA = new SettingsSync({ dataDir: dirA, deviceId: () => "mac-a", now: nextIso });
    const syncB = new SettingsSync({ dataDir: dirB, deviceId: () => "mac-b", now: nextIso });

    // Initialize B with its own local MLX model, stdio MCP, and local HTTP token
    const prevB = getSettings(dirB);
    saveSettings(dirB, {
      inlineModel: { provider: "mlx-local", model: "mlx-local-model-b" },
      editorialModel: { provider: "anthropic", model: "claude-local-b" },
      mcpServers: [
        {
          id: "local-stdio",
          name: "Local Stdio",
          enabled: true,
          transport: "stdio",
          command: "/opt/local/mcp",
        },
        {
          id: "shared-http",
          name: "Shared HTTP",
          enabled: true,
          transport: "http",
          url: "http://old.example/mcp",
          bearerToken: "mac-b-secret-token",
        },
      ],
    });
    syncB.recordLocalUpdate(prevB, getSettings(dirB));

    // Advance A after B
    const prevA = getSettings(dirA);
    const nextA = saveSettings(dirA, {
      inlineModel: { provider: "openai", model: "gpt-mac-a" },
      editorialModel: { provider: "openai", model: "gpt-editorial-a" },
      coreTabPrompt: "Shared Tab prompt from Mac A",
      voiceProfile: {
        styleRules: "Be crisp and concrete.",
        excerpts: "Sample excerpt.",
        maxCompletionWords: 18,
      },
      mcpServers: [
        {
          id: "shared-http",
          name: "Shared HTTP Updated",
          enabled: true,
          transport: "http",
          url: "https://new.example/mcp",
          bearerToken: "mac-a-secret-token",
        },
        {
          id: "a-stdio",
          name: "Mac A Stdio",
          enabled: true,
          transport: "stdio",
          command: "/Users/a/mcp",
        },
      ],
    });
    expect(syncA.recordLocalUpdate(prevA, nextA)).toBe(true);

    // Snapshot from A must never include secrets or stdio servers
    const snapA = syncA.snapshot();
    expect(snapA.httpMcpServers["shared-http"]?.config?.bearerToken).toBe("");
    expect(snapA.httpMcpServers["a-stdio"]).toBeUndefined();

    // Merge A into B
    const merged = syncB.mergeRemote(snapA);
    expect(merged.changed).toBe(true);
    expect(merged.mcpServersChanged).toBe(true);

    const afterB = getSettings(dirB);
    // Shared fields updated from A
    expect(afterB.coreTabPrompt).toBe("Shared Tab prompt from Mac A");
    expect(afterB.voiceProfile.styleRules).toBe("Be crisp and concrete.");
    expect(afterB.voiceProfile.maxCompletionWords).toBe(18);
    // HTTP server config updated, Mac B's token preserved
    const httpB = afterB.mcpServers.find((s) => s.id === "shared-http");
    expect(httpB?.name).toBe("Shared HTTP Updated");
    expect(httpB?.url).toBe("https://new.example/mcp");
    expect(httpB?.bearerToken).toBe("mac-b-secret-token");
    // Local stdio kept, A's stdio NOT imported
    expect(afterB.mcpServers.some((s) => s.id === "local-stdio")).toBe(true);
    expect(afterB.mcpServers.some((s) => s.id === "a-stdio")).toBe(false);
    // Model slots stay strictly per-Mac
    expect(afterB.inlineModel).toMatchObject({
      provider: "mlx-local",
      model: "mlx-local-model-b",
    });
    expect(afterB.editorialModel).toMatchObject({
      provider: "anthropic",
      model: "claude-local-b",
    });

    // Delete tombstone sync
    const beforeDelA = getSettings(dirA);
    const afterDelA = saveSettings(dirA, {
      mcpServers: beforeDelA.mcpServers.filter((s) => s.id !== "shared-http"),
    });
    syncA.recordLocalUpdate(beforeDelA, afterDelA);
    const mergedDel = syncB.mergeRemote(syncA.snapshot());
    expect(mergedDel.mcpServersChanged).toBe(true);
    expect(getSettings(dirB).mcpServers.some((s) => s.id === "shared-http")).toBe(false);
    expect(getSettings(dirB).mcpServers.some((s) => s.id === "local-stdio")).toBe(true);
  });
});

describe("Two-daemon Phase 2 end-to-end sync", () => {
  it("syncs projects, drafts, research, snapshots, assets, shared settings, SSE events, and enforces 409 conflicts", async () => {
    const dirA = makeTempDir("anvil-e2e-sync-a-");
    const dirB = makeTempDir("anvil-e2e-sync-b-");
    const secretsA = createMemorySecrets();
    const secretsB = createMemorySecrets();

    const serverA = createAnvilServer({
      dataDir: dirA,
      secrets: secretsA,
      disablePeriodicSync: true,
      docSyncOptions: { commitDebounceMs: 100 },
      peeringOptions: {
        peerPort: 0,
        bindHost: "127.0.0.1",
        allowLoopback: true,
        awakeGuard: fakeAwakeGuard(),
        macNameFn: () => "Mac A",
        tailscale: fakeTailscale("100.64.0.1", "mac-a.ts.net"),
        baseBackoffMs: 50,
      },
    });
    const serverB = createAnvilServer({
      dataDir: dirB,
      secrets: secretsB,
      disablePeriodicSync: true,
      docSyncOptions: { commitDebounceMs: 100 },
      peeringOptions: {
        peerPort: 0,
        bindHost: "127.0.0.1",
        allowLoopback: true,
        awakeGuard: fakeAwakeGuard(),
        macNameFn: () => "Mac B",
        tailscale: fakeTailscale("100.64.0.2", "mac-b.ts.net"),
        baseBackoffMs: 50,
      },
    });

    await new Promise<void>((r) => serverA.listen(0, "127.0.0.1", () => r()));
    await new Promise<void>((r) => serverB.listen(0, "127.0.0.1", () => r()));

    const addrA = serverA.address();
    const addrB = serverB.address();
    if (!addrA || typeof addrA === "string" || !addrB || typeof addrB === "string") {
      throw new Error("Expected TCP server addresses");
    }
    const baseA = `http://127.0.0.1:${addrA.port}`;
    const baseB = `http://127.0.0.1:${addrB.port}`;

    const sseController = new AbortController();
    const receivedEvents: Array<{ type: string; reason?: string; docs?: boolean; assets?: boolean; settings?: boolean }> = [];
    const ssePromise = (async () => {
      const res = await fetch(`${baseB}/api/events`, { signal: sseController.signal });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let sep = buf.indexOf("\n\n");
          while (sep !== -1) {
            const frame = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            for (const line of frame.split("\n")) {
              if (line.startsWith("data:")) {
                receivedEvents.push(JSON.parse(line.slice(5).trim()));
              }
            }
            sep = buf.indexOf("\n\n");
          }
        }
      } catch {
        // Aborted during cleanup.
      }
    })();

    try {
      // Set distinct model slots on B before pairing
      await fetch(`${baseB}/api/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inlineModel: { provider: "mlx-local", model: "local-b-inline" },
        }),
      });

      // Pair A and B
      const startPair = (await (
        await fetch(`${baseA}/api/peers/pair/start`, { method: "POST" })
      ).json()) as { code: PairingCodeInfo };
      const joinRes = await fetch(`${baseB}/api/peers/pair/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: `${startPair.code.host}:${startPair.code.port}`,
          code: startPair.code.code,
        }),
      });
      expect(joinRes.status).toBe(200);

      await waitFor(async () => {
        const sA = (await (await fetch(`${baseA}/api/peers/status`)).json()) as PeersStatusResponse;
        const sB = (await (await fetch(`${baseB}/api/peers/status`)).json()) as PeersStatusResponse;
        return Boolean(sA.peers[0]?.reachable && sB.peers[0]?.reachable);
      });

      // Create project, post, research note, snapshot, asset, and shared setting on A
      const projRes = (await (
        await fetch(`${baseA}/api/projects`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Field Notes" }),
        })
      ).json()) as { project: { meta: { id: string } } };
      const projectId = projRes.project.meta.id;

      const postRes = (await (
        await fetch(`${baseA}/api/posts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "Synced Essay",
            projectId,
            markdown: "Initial synced prose.\n",
          }),
        })
      ).json()) as { post: { meta: { id: string; updatedAt: string } } };
      const postId = postRes.post.meta.id;

      await fetch(`${baseA}/api/projects/${encodeURIComponent(projectId)}/research`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Key Quote", markdown: "Sharp detail." }),
      });

      await fetch(`${baseA}/api/posts/${encodeURIComponent(postId)}/snapshots`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Before edits" }),
      });

      const imageBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 42]);
      const assetRes = (await (
        await fetch(`${baseA}/api/posts/${encodeURIComponent(postId)}/assets`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            filename: "diagram.png",
            base64: imageBytes.toString("base64"),
          }),
        })
      ).json()) as { filename: string };

      await fetch(`${baseA}/api/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inlineModel: { provider: "openai", model: "cloud-a-inline" },
          coreTabPrompt: "Synced Tab prompt",
        }),
      });

      // Trigger sync on B (and allow A's doc commit debounce to settle first)
      await new Promise((r) => setTimeout(r, 200));
      await fetch(`${baseB}/api/peers/sync`, { method: "POST" });

      await waitFor(() => {
        const syncedPost = getPost(dirB, postId);
        const syncedNote = getResearchNote(dirB, projectId, "key-quote");
        const syncedAsset = path.join(dirB, "posts", postId, "assets", assetRes.filename);
        return Boolean(
          syncedPost?.markdown.includes("Initial synced prose.") &&
            syncedNote?.markdown.includes("Sharp detail.") &&
            fs.existsSync(syncedAsset),
        );
      });

      // Verify binary asset bytes match
      const syncedBytes = fs.readFileSync(
        path.join(dirB, "posts", postId, "assets", assetRes.filename),
      );
      expect(Buffer.compare(syncedBytes, imageBytes)).toBe(0);

      // Verify snapshot arrived and is listed
      expect(listSnapshots(dirB, postId).some((s) => s.name === "Before edits")).toBe(true);

      // Verify shared setting synced while B's inlineModel stayed local
      const loadedB = await loadSettingsWithSecrets(dirB, secretsB);
      expect(loadedB.resolved.coreTabPrompt).toBe("Synced Tab prompt");
      expect(loadedB.resolved.inlineModel).toMatchObject({
        provider: "mlx-local",
        model: "local-b-inline",
      });

      // Verify SSE workspace_changed arrived on B
      expect(
        receivedEvents.some((e) => e.type === "workspace_changed" && e.reason === "sync"),
      ).toBe(true);

      // Verify expectedUpdatedAt returns 409 when stale
      const staleSave = await fetch(
        `${baseB}/api/posts/${encodeURIComponent(postId)}/draft`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            markdown: "Stale overwrite",
            expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
          }),
        },
      );
      expect(staleSave.status).toBe(409);
      const staleBody = (await staleSave.json()) as { conflict: boolean };
      expect(staleBody.conflict).toBe(true);

      // Verify conflicts endpoint responds cleanly
      const conflictsRes = (await (
        await fetch(`${baseB}/api/sync/conflicts`)
      ).json()) as { conflicts: SyncConflict[] };
      expect(conflictsRes.conflicts).toEqual([]);
    } finally {
      sseController.abort();
      await ssePromise.catch(() => {});
      await new Promise<void>((r) => serverA.close(() => r()));
      await new Promise<void>((r) => serverB.close(() => r()));
    }
  });
});
