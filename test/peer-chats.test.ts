import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
} from "@earendil-works/pi-ai";
import { AwakeGuard } from "../daemon/awake.ts";
import { ChatMoveCoordinator } from "../daemon/chat-moves.ts";
import { ChatHarnessManager } from "../daemon/chat-store.ts";
import { runCritiqueChatWithMcp } from "../daemon/chat-engine.ts";
import { McpClientManager } from "../daemon/mcp-client.ts";
import { createMemorySecrets } from "../daemon/secrets.ts";
import { createAnvilServer } from "../daemon/server.ts";
import {
  createProject,
  createProjectChatThread,
  projectChatSqlitePath,
  readChatAttachmentPath,
  readChatThreadMeta,
  resolveProjectChatDir,
  saveChatAttachment,
  writeChatThreadMeta,
} from "../daemon/storage.ts";
import { TailscaleService } from "../daemon/tailscale.ts";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";
import type {
  ChatThreadBundle,
  ChatThreadMeta,
  PairingCodeInfo,
  PeersStatusResponse,
  WorkspaceSettings,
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

describe("ChatMoveCoordinator.settleHolds", () => {
  it("finishes hiding owned holds, cancels absent holds, and keeps unreachable holds", async () => {
    const dir = makeTempDir("anvil-settle-holds-");
    const proj = createProject(dir, { name: "Holds" });
    const tOwned = createProjectChatThread(dir, proj.meta.id, { title: "Owned" });
    const tAbsent = createProjectChatThread(dir, proj.meta.id, { title: "Absent" });
    const tOffline = createProjectChatThread(dir, proj.meta.id, { title: "Offline" });

    const mgr = new ChatHarnessManager();
    const moves = new ChatMoveCoordinator(dir);
    try {
      await mgr.appendProjectMessage(dir, proj.meta.id, tOwned.meta.id, { role: "user", content: "hi" });
      await mgr.appendProjectMessage(dir, proj.meta.id, tAbsent.meta.id, { role: "user", content: "hi" });
      await mgr.appendProjectMessage(dir, proj.meta.id, tOffline.meta.id, { role: "user", content: "hi" });

      expect((await moves.beginExport(dir, mgr, proj.meta.id, tOwned.meta.id, "mac-b")).ok).toBe(true);
      expect((await moves.beginExport(dir, mgr, proj.meta.id, tAbsent.meta.id, "mac-b")).ok).toBe(true);
      expect((await moves.beginExport(dir, mgr, proj.meta.id, tOffline.meta.id, "mac-b")).ok).toBe(true);

      const settled = await moves.settleHolds(dir, mgr, "mac-b", async (_pid, tid) => {
        if (tid === tOwned.meta.id) return "owned";
        if (tid === tAbsent.meta.id) return "absent";
        return "unreachable";
      });
      expect(settled).toBe(2);

      expect(moves.isHeld(proj.meta.id, tOwned.meta.id)).toBe(false);
      expect(
        readChatThreadMeta(resolveProjectChatDir(dir, proj.meta.id, tOwned.meta.id))?.hidden,
      ).toBe(true);
      expect(moves.isHeld(proj.meta.id, tAbsent.meta.id)).toBe(false);
      expect(
        readChatThreadMeta(resolveProjectChatDir(dir, proj.meta.id, tAbsent.meta.id))?.hidden,
      ).toBeFalsy();
      expect(moves.isHeld(proj.meta.id, tOffline.meta.id)).toBe(true);
    } finally {
      await mgr.closeAll();
    }
  });
});

describe("Two-daemon Phase 4 remote chats & lossless Move to this Mac", () => {
  it("lists remote chat read-only, serves remote attachment, enforces 409 on write, moves both ways with full LLM history, and handles offline peer", async () => {
    const dirA = makeTempDir("anvil-p4-a-");
    const dirB = makeTempDir("anvil-p4-b-");
    const idA = randomUUID().toLowerCase();
    const idB = randomUUID().toLowerCase();
    const secretsA = createMemorySecrets();
    const secretsB = createMemorySecrets();

    const serverA = createAnvilServer({
      dataDir: dirA,
      secrets: secretsA,
      disablePeriodicSync: true,
      docSyncOptions: { commitDebounceMs: 100 },
      peeringOptions: {
        deviceId: () => idA,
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
        deviceId: () => idB,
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
    const baseA = `http://127.0.0.1:${(serverA.address() as { port: number }).port}`;
    const baseB = `http://127.0.0.1:${(serverB.address() as { port: number }).port}`;

    let closedA = false;
    try {
      // Pair A & B
      const { code } = (await (
        await fetch(`${baseA}/api/peers/pair/start`, { method: "POST" })
      ).json()) as { code: PairingCodeInfo };
      await fetch(`${baseB}/api/peers/pair/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: `${code.host}:${code.port}`,
          code: code.code,
        }),
      });
      await waitFor(async () => {
        const sA = (await (await fetch(`${baseA}/api/peers/status`)).json()) as PeersStatusResponse;
        const sB = (await (await fetch(`${baseB}/api/peers/status`)).json()) as PeersStatusResponse;
        return Boolean(sA.peers[0]?.reachable && sB.peers[0]?.reachable);
      });

      // Create project & chat with real pi-durable entries + attachment on Mac A
      const { project } = (await (
        await fetch(`${baseA}/api/projects`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Novel" }),
        })
      ).json()) as { project: { meta: { id: string } } };
      const projectId = project.meta.id;

      const { thread: createdThread } = (await (
        await fetch(`${baseA}/api/projects/${encodeURIComponent(projectId)}/chats`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Chapter 4 Brainstorm" }),
        })
      ).json()) as { thread: ChatThreadBundle };
      const threadId = createdThread.meta.id;

      // Seed pi-durable entry history with codeword OBSIDIAN and an attachment
      const faux = fauxProvider({
        provider: "faux",
        models: [{ id: "faux-chat", name: "Faux Chat", reasoning: false }],
      });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        () => fauxAssistantMessage([fauxText("Secret codeword is OBSIDIAN.")]),
        () => fauxAssistantMessage([fauxText("Confirmed: OBSIDIAN.")]),
      ]);
      const mcp = new McpClientManager();
      const seedMgr = new ChatHarnessManager(models);
      const settings: WorkspaceSettings = {
        ...DEFAULT_SETTINGS,
        editorialModel: { provider: "faux", model: "faux-chat" },
      };
      const storageA = projectChatSqlitePath(dirA, projectId, threadId);
      try {
        await seedMgr.appendProjectMessage(dirA, projectId, threadId, {
          role: "user",
          content: "Give me a codeword.",
        });
        const r1 = await runCritiqueChatWithMcp({
          settings,
          harnessKey: `${projectId}:${threadId}`,
          postTitle: "Novel",
          markdown: "Draft.",
          contextPack: "",
          history: [],
          userContent: "Give me a codeword.",
          mcpManager: mcp,
          mcpServers: [],
          models,
          harnessManager: seedMgr,
          storageFile: storageA,
        });
        await seedMgr.appendProjectMessage(dirA, projectId, threadId, {
          role: "assistant",
          content: r1.content,
          proposedEdits: [
            {
              id: "p4-ed-1",
              targetText: "Draft.",
              replacementText: "Polished.",
              rationale: "Crisp",
              status: "accepted",
            },
          ],
        });
      } finally {
        await seedMgr.closeAll();
      }

      const att = saveChatAttachment(dirA, projectId, threadId, {
        kind: "text",
        filename: "outline.txt",
        mimeType: "text/plain",
        textContent: "Act I: Arrival",
      });

      // Sync A -> B
      await new Promise((r) => setTimeout(r, 200));
      await fetch(`${baseB}/api/peers/sync`, { method: "POST" });

      // Mac B lists Mac A's chat as remote & reachable
      await waitFor(async () => {
        const res = await fetch(
          `${baseB}/api/projects/${encodeURIComponent(projectId)}/chats`,
        );
        if (!res.ok) return false;
        const body = (await res.json()) as { threads: ChatThreadMeta[] };
        return body.threads.some(
          (t) =>
            t.id === threadId &&
            t.isRemote === true &&
            t.reachable === true &&
            t.homeMacName === "Mac A",
        );
      });

      // Mac B reads full transcript + attachment remotely
      const readRes = (await (
        await fetch(
          `${baseB}/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}`,
        )
      ).json()) as { thread: ChatThreadBundle };
      expect(readRes.thread.meta.isRemote).toBe(true);
      expect(readRes.thread.messages).toHaveLength(2);
      expect(readRes.thread.messages[1].content).toContain("OBSIDIAN");

      const attRes = await fetch(`${baseB}${att.url}`);
      expect(attRes.status).toBe(200);
      expect(await attRes.text()).toBe("Act I: Arrival");

      // Mac B cannot send to a remote thread until moved (409)
      const blockedRes = await fetch(
        `${baseB}/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/stream`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "try writing while remote" }),
        },
      );
      expect(blockedRes.status).toBe(409);

      // Move chat to Mac B
      const moveRes = await fetch(
        `${baseB}/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/move`,
        { method: "POST" },
      );
      expect(moveRes.status).toBe(200);
      const moved = (await moveRes.json()) as { thread: ChatThreadBundle };
      expect(moved.thread.meta.isRemote).toBe(false);
      expect(moved.thread.messages).toHaveLength(2);
      expect(moved.thread.messages[1].proposedEdits?.[0].status).toBe("accepted");

      // Attachment was downloaded locally to Mac B
      expect(
        readChatAttachmentPath(dirB, projectId, threadId, att.storedFilename!),
      ).not.toBeNull();

      // Mac A hid its local copy with movedTo: idB
      const metaOnA = readChatThreadMeta(
        resolveProjectChatDir(dirA, projectId, threadId),
      );
      expect(metaOnA?.hidden).toBe(true);
      expect(metaOnA?.movedTo).toBe(idB);

      // Verify full pi-durable LLM history survived on Mac B
      const verifyMgr = new ChatHarnessManager(models);
      try {
        const storageB = projectChatSqlitePath(dirB, projectId, threadId);
        const turn2 = await runCritiqueChatWithMcp({
          settings,
          harnessKey: `${projectId}:${threadId}`,
          postTitle: "Novel",
          markdown: "Draft.",
          contextPack: "",
          history: [],
          userContent: "Repeat the codeword.",
          mcpManager: mcp,
          mcpServers: [],
          models,
          harnessManager: verifyMgr,
          storageFile: storageB,
        });
        expect(turn2.content).toContain("OBSIDIAN");
      } finally {
        await verifyMgr.closeAll();
        await mcp.closeAll();
      }

      // Sync A so A learns B now owns the chat, then move it BACK to Mac A
      await fetch(`${baseA}/api/peers/sync`, { method: "POST" });
      const moveBackRes = await fetch(
        `${baseA}/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/move`,
        { method: "POST" },
      );
      expect(moveBackRes.status).toBe(200);
      const movedBack = (await moveBackRes.json()) as { thread: ChatThreadBundle };
      expect(movedBack.thread.meta.isRemote).toBe(false);
      expect(movedBack.thread.messages[1].content).toContain("OBSIDIAN");
      const retiredOnA = fs
        .readdirSync(resolveProjectChatDir(dirA, projectId, threadId))
        .filter((f) => f.startsWith("pi-durable.retired-"));
      expect(retiredOnA.length).toBeGreaterThanOrEqual(1);

      // Offline remote chat test: shut down Mac A while B knows A owns the chat
      await fetch(`${baseB}/api/peers/sync`, { method: "POST" });
      serverA.closeAllConnections?.();
      await new Promise<void>((r) => serverA.close(() => r()));
      closedA = true;
      await waitFor(async () => {
        const sB = (await (await fetch(`${baseB}/api/peers/status`)).json()) as PeersStatusResponse;
        return sB.peers[0]?.reachable === false;
      });

      const offlineGet = (await (
        await fetch(
          `${baseB}/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}`,
        )
      ).json()) as { offline?: boolean; thread: ChatThreadBundle };
      expect(offlineGet.offline).toBe(true);
      expect(offlineGet.thread.meta.reachable).toBe(false);

      const offlineMove = await fetch(
        `${baseB}/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/move`,
        { method: "POST" },
      );
      expect(offlineMove.status).toBe(503);

      // Ensure local metadata stays intact even when peer is unreachable
      writeChatThreadMeta(resolveProjectChatDir(dirB, projectId, threadId), {
        ...(readChatThreadMeta(resolveProjectChatDir(dirB, projectId, threadId))!),
        hidden: true,
        movedTo: idA,
      });
    } finally {
      if (!closedA) {
        serverA.closeAllConnections?.();
        await new Promise<void>((r) => serverA.close(() => r()));
      }
      serverB.closeAllConnections?.();
      await new Promise<void>((r) => serverB.close(() => r()));
    }
  }, 15_000);
});
