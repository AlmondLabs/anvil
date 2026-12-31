import fs from "node:fs";
import path from "node:path";
import type {
  AssetManifestEntry,
  ChatThreadBundle,
  ChatThreadMeta,
  MovedChatPayload,
  WorkspaceSettings,
} from "../shared/types.ts";
import {
  listWorkspaceAssets,
  readWorkspaceAsset,
  writeWorkspaceAssetIfMissing,
} from "./asset-sync.ts";
import type { ChatDirectory, ChatOwnerInfo } from "./chat-directory.ts";
import type { ChatMoveCoordinator } from "./chat-moves.ts";
import type { ChatHarnessManager } from "./chat-store.ts";
import type { DocSync } from "./doc-sync.ts";
import type { WorkspaceEventBus } from "./events.ts";
import type { McpClientManager } from "./mcp-client.ts";
import type { AnvilPeering } from "./peering.ts";
import type { SecretBackend } from "./secrets.ts";
import { loadSettingsWithSecrets } from "./secrets.ts";
import type { SettingsSync, SharedSettingsSnapshot } from "./settings-sync.ts";
import {
  getProject,
  listProjectChatThreads,
  listProjects,
  readChatAttachmentPath,
  readChatThreadMeta,
  resolveProjectChatDir,
} from "./storage.ts";

export class PeerSyncError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const DEFAULT_PERIODIC_SYNC_MS = 5 * 60_000;

export interface PeerSyncCoordinatorOptions {
  dataDir: string;
  localMacId?: () => string;
  peering: AnvilPeering;
  docSync: DocSync;
  settingsSync: SettingsSync;
  chatDirectory: ChatDirectory;
  chatMoves: ChatMoveCoordinator;
  harnessManager: ChatHarnessManager;
  ensureModels: () => Promise<unknown>;
  eventBus: WorkspaceEventBus;
  mcpManager: McpClientManager;
  getSecrets: () => Promise<SecretBackend>;
  periodicSyncMs?: number;
  disablePeriodicSync?: boolean;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

export interface PeerSyncResult {
  docsChanged: boolean;
  assetsChanged: boolean;
  settingsChanged: boolean;
  chatsChanged: boolean;
  conflictsAdded: number;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export class PeerSyncCoordinator {
  private readonly options: PeerSyncCoordinatorOptions;
  private readonly fetchImpl: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
  private readonly peerQueues = new Map<string, Promise<unknown>>();
  private readonly lastNotifiedDocHead = new Map<string, string>();
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(options: PeerSyncCoordinatorOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;

    this.options.peering.setHandlers({
      onPeerHttp: (peerId, req, url) => this.handlePeerHttp(peerId, req, url),
      onPeerPush: (macId, frame) => {
        if (this.closed) return;
        const type = frame.type;
        if (
          type === "docs_changed" ||
          type === "assets_changed" ||
          type === "settings_changed" ||
          type === "chats_changed"
        ) {
          void this.syncWithPeer(macId).catch(() => {});
        }
      },
      onPeerFrame: (macId, frame) => {
        if (this.closed) return;
        const type = frame.type;
        if (
          type === "docs_changed" ||
          type === "assets_changed" ||
          type === "settings_changed" ||
          type === "chats_changed"
        ) {
          void this.syncWithPeer(macId).catch(() => {});
        }
      },
      onReachabilityChange: (macId, reachable) => {
        if (this.closed) return;
        this.options.eventBus.broadcast({ type: "peers_changed" });
        if (reachable) {
          this.lastNotifiedDocHead.delete(macId.toLowerCase());
          void this.syncWithPeer(macId).catch(() => {});
        }
      },
      onPeerUnpaired: (macId) => {
        if (this.closed) return;
        this.options.chatDirectory.clearPeer(macId);
        this.options.eventBus.broadcast({ type: "peers_changed" });
        this.options.eventBus.broadcast({
          type: "workspace_changed",
          reason: "sync",
          chats: true,
        });
      },
    });

    if (!options.disablePeriodicSync) {
      const intervalMs = options.periodicSyncMs ?? DEFAULT_PERIODIC_SYNC_MS;
      this.periodicTimer = setInterval(() => {
        void this.syncAllReachable().catch(() => {});
      }, intervalMs);
      this.periodicTimer.unref?.();
    }
  }

  private queueForPeer<T>(macId: string, fn: () => Promise<T>): Promise<T> {
    const key = macId.toLowerCase();
    const prev = this.peerQueues.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.peerQueues.set(key, tail);
    void tail.finally(() => {
      if (this.peerQueues.get(key) === tail) {
        this.peerQueues.delete(key);
      }
    });
    return run;
  }

  private notifyPeer(macId: string, frame: Record<string, unknown>): void {
    const sentOutbound = this.options.peering.links.isReachable(macId);
    if (sentOutbound) {
      void this.options.peering.links
        .request(macId, frame, 5_000)
        .catch(() => {});
    }
    this.options.peering.peerServer.sendToPeer(macId, frame);
  }

  notifyLocalDocsChanged(message = "Update workspace"): void {
    if (this.closed) return;
    this.options.docSync.markDirty(message);
  }

  notifyLocalDocsCommitted(head: string): void {
    if (this.closed) return;
    for (const id of this.options.peering.reachablePeerIds()) {
      this.lastNotifiedDocHead.set(id.toLowerCase(), head);
    }
    this.options.peering.links.notifyAll({ type: "docs_changed", head });
  }

  notifyLocalAssetAdded(): void {
    if (this.closed) return;
    this.options.peering.links.notifyAll({ type: "assets_changed" });
  }

  notifyLocalSettingsChanged(
    prev: WorkspaceSettings,
    next: WorkspaceSettings,
  ): void {
    if (this.closed) return;
    if (this.options.settingsSync.recordLocalUpdate(prev, next)) {
      this.options.peering.links.notifyAll({ type: "settings_changed" });
    }
  }

  notifyLocalChatsChanged(): void {
    if (this.closed) return;
    this.options.peering.links.notifyAll({ type: "chats_changed" });
  }

  listMergedProjectThreads(projectId: string): ChatThreadMeta[] {
    const selfId = (this.options.localMacId?.() ?? "").toLowerCase();
    const selfName = this.options.peering.selfName();
    return this.options.chatDirectory.mergedProjectThreads(
      this.options.dataDir,
      projectId,
      selfId,
      selfName,
      (macId) => this.options.peering.links.isReachable(macId),
    );
  }

  resolveChatOwner(projectId: string, threadId: string): ChatOwnerInfo {
    return this.options.chatDirectory.ownerOf(
      this.options.dataDir,
      projectId,
      threadId,
      (macId) => this.options.peering.links.isReachable(macId),
      (macId) => this.options.peering.peerStore.get(macId)?.name ?? "Paired Mac",
    );
  }

  async fetchRemoteChat(
    macId: string,
    projectId: string,
    threadId: string,
  ): Promise<ChatThreadBundle | null> {
    const auth = await this.options.peering.getOutboundAuth(macId);
    if (!auth) return null;
    const res = await this.fetchImpl(
      `${auth.baseUrl}/peer/chats/${encodeURIComponent(projectId)}/${encodeURIComponent(threadId)}`,
      {
        headers: { authorization: `Bearer ${auth.token}` },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new PeerSyncError(res.status, `Could not load chat from peer (HTTP ${res.status}).`);
    }
    const data = (await res.json()) as { thread?: ChatThreadBundle };
    return data.thread ?? null;
  }

  async fetchRemoteAttachment(
    macId: string,
    projectId: string,
    threadId: string,
    filename: string,
  ): Promise<{ data: Buffer; contentType: string } | null> {
    const auth = await this.options.peering.getOutboundAuth(macId);
    if (!auth) return null;
    const res = await this.fetchImpl(
      `${auth.baseUrl}/peer/chats/${encodeURIComponent(projectId)}/${encodeURIComponent(threadId)}/attachments/${encodeURIComponent(filename)}`,
      {
        headers: { authorization: `Bearer ${auth.token}` },
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      data: buf,
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  async moveChatToHere(
    projectId: string,
    threadId: string,
  ): Promise<ChatThreadBundle> {
    const owner = this.resolveChatOwner(projectId, threadId);
    if (owner.kind === "local") {
      await this.options.ensureModels();
      const existing = await this.options.harnessManager.getProjectThread(
        this.options.dataDir,
        projectId,
        threadId,
      );
      if (!existing) throw new PeerSyncError(404, "Chat thread not found.");
      return existing;
    }
    if (owner.kind === "none") {
      throw new PeerSyncError(404, "Chat thread not found.");
    }
    if (!owner.reachable) {
      throw new PeerSyncError(
        503,
        `${owner.macName} is offline. Connect it to Tailscale to move this chat.`,
      );
    }

    const auth = await this.options.peering.getOutboundAuth(owner.macId);
    if (!auth) {
      throw new PeerSyncError(503, `Could not authenticate with ${owner.macName}.`);
    }

    // Ensure the parent project exists locally before importing the thread.
    if (!getProject(this.options.dataDir, projectId)) {
      await this.syncWithPeer(owner.macId);
      if (!getProject(this.options.dataDir, projectId)) {
        throw new PeerSyncError(
          404,
          `Project "${projectId}" has not synced to this Mac yet.`,
        );
      }
    }

    const headers = {
      authorization: `Bearer ${auth.token}`,
      "content-type": "application/json",
    };
    const exportRes = await this.fetchImpl(
      `${auth.baseUrl}/peer/chats/${encodeURIComponent(projectId)}/${encodeURIComponent(threadId)}/move/export`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(30_000),
      },
    );
    const exportBody = (await exportRes.json().catch(() => ({}))) as {
      error?: string;
      payload?: MovedChatPayload;
    };
    if (!exportRes.ok || !exportBody.payload) {
      throw new PeerSyncError(
        exportRes.status || 502,
        exportBody.error || `Could not export chat from ${owner.macName}.`,
      );
    }
    const payload = exportBody.payload;

    const abortRemoteHold = async () => {
      await this.fetchImpl(
        `${auth.baseUrl}/peer/chats/${encodeURIComponent(projectId)}/${encodeURIComponent(threadId)}/move/abort`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(5_000),
        },
      ).catch(() => {});
    };

    try {
      // Download all referenced attachments into local thread folder.
      if (payload.attachments.length > 0) {
        const threadDir = resolveProjectChatDir(
          this.options.dataDir,
          projectId,
          threadId,
        );
        const attDir = path.resolve(threadDir, "attachments");
        fs.mkdirSync(attDir, { recursive: true });
        for (const rawName of payload.attachments) {
          const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, "");
          if (!safeName) continue;
          const target = path.resolve(attDir, safeName);
          if (!target.startsWith(`${attDir}${path.sep}`)) continue;
          if (fs.existsSync(target)) continue;
          const fetched = await this.fetchRemoteAttachment(
            owner.macId,
            projectId,
            threadId,
            safeName,
          );
          if (fetched) {
            const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmp, fetched.data);
            fs.renameSync(tmp, target);
          }
        }
      }

      await this.options.ensureModels();
      const imported = await this.options.harnessManager.importChat(
        this.options.dataDir,
        payload,
      );

      // Acknowledge so the previous home hides its local copy and clears its hold.
      await this.fetchImpl(
        `${auth.baseUrl}/peer/chats/${encodeURIComponent(projectId)}/${encodeURIComponent(threadId)}/move/ack`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(10_000),
        },
      ).catch(() => {});

      this.options.chatDirectory.removeRemoteThread(projectId, threadId);
      this.notifyLocalChatsChanged();
      this.options.eventBus.broadcast({
        type: "workspace_changed",
        reason: "sync",
        chats: true,
      });

      const selfId = (this.options.localMacId?.() ?? "").toLowerCase();
      return {
        meta: {
          ...imported.meta,
          homeMacId: selfId,
          homeMacName: this.options.peering.selfName(),
          reachable: true,
          isRemote: false,
        },
        messages: imported.messages,
      };
    } catch (err) {
      await abortRemoteHold();
      throw err;
    }
  }

  async syncAllReachable(): Promise<Record<string, PeerSyncResult>> {
    const ids = this.options.peering.reachablePeerIds();
    const out: Record<string, PeerSyncResult> = {};
    await Promise.all(
      ids.map(async (id) => {
        try {
          out[id] = await this.syncWithPeer(id);
        } catch {
          // Best-effort across peers.
        }
      }),
    );
    return out;
  }

  syncWithPeer(macId: string): Promise<PeerSyncResult> {
    return this.queueForPeer(macId, async () => {
      const empty: PeerSyncResult = {
        docsChanged: false,
        assetsChanged: false,
        settingsChanged: false,
        chatsChanged: false,
        conflictsAdded: 0,
      };
      if (this.closed) return empty;
      const auth = await this.options.peering.getOutboundAuth(macId);
      if (!auth) return empty;
      const peer = this.options.peering.peerStore.get(macId);
      const fromMacName = peer?.name ?? "Paired Mac";

      const headers = {
        authorization: `Bearer ${auth.token}`,
        "content-type": "application/json",
      };

      let docsChanged = false;
      let assetsChanged = false;
      let settingsChanged = false;
      let chatsChanged = false;
      let conflictsAdded = 0;

      // 1. Documents via git bundle
      try {
        const have = await this.options.docSync.knownRefs();
        const bundleRes = await this.fetchImpl(`${auth.baseUrl}/peer/docs/bundle`, {
          method: "POST",
          headers,
          body: JSON.stringify({ have }),
          signal: AbortSignal.timeout(20_000),
        });
        if (bundleRes.ok) {
          const data = (await bundleRes.json()) as {
            head: string | null;
            bundle: string | null;
          };
          if (data.bundle) {
            const applied = await this.options.docSync.applyBundle(data.bundle, {
              fromMacId: macId,
              fromMacName,
              localMacId: this.options.localMacId?.(),
            });
            docsChanged = applied.status !== "unchanged";
            conflictsAdded = applied.conflicts.length;
            if (
              applied.head &&
              data.head &&
              applied.head !== data.head &&
              this.lastNotifiedDocHead.get(macId.toLowerCase()) !== applied.head
            ) {
              this.lastNotifiedDocHead.set(macId.toLowerCase(), applied.head);
              this.notifyPeer(macId, { type: "docs_changed", head: applied.head });
            }
          } else {
            const localHead = await this.options.docSync.head();
            if (
              localHead &&
              localHead !== data.head &&
              this.lastNotifiedDocHead.get(macId.toLowerCase()) !== localHead
            ) {
              this.lastNotifiedDocHead.set(macId.toLowerCase(), localHead);
              this.notifyPeer(macId, { type: "docs_changed", head: localHead });
            }
          }
        }
      } catch {
        // Peer may have gone offline mid-sync; retry on next push/reconnect.
      }

      // 2. Binary workspace assets (posts/*/assets, projects/*/assets)
      try {
        const manifestRes = await this.fetchImpl(
          `${auth.baseUrl}/peer/assets/manifest`,
          {
            headers: { authorization: `Bearer ${auth.token}` },
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (manifestRes.ok) {
          const data = (await manifestRes.json()) as {
            assets?: AssetManifestEntry[];
          };
          const localAssets = listWorkspaceAssets(this.options.dataDir);
          const localKeys = new Set(
            localAssets.map((a) => `${a.scope}:${a.ownerId}:${a.filename}`),
          );
          for (const remote of data.assets ?? []) {
            const key = `${remote.scope}:${remote.ownerId}:${remote.filename}`;
            if (localKeys.has(key)) continue;
            const fileRes = await this.fetchImpl(
              `${auth.baseUrl}/peer/assets/${encodeURIComponent(remote.scope)}/${encodeURIComponent(remote.ownerId)}/${encodeURIComponent(remote.filename)}`,
              {
                headers: { authorization: `Bearer ${auth.token}` },
                signal: AbortSignal.timeout(20_000),
              },
            );
            if (!fileRes.ok) continue;
            const buf = Buffer.from(await fileRes.arrayBuffer());
            if (
              writeWorkspaceAssetIfMissing(
                this.options.dataDir,
                remote.scope,
                remote.ownerId,
                remote.filename,
                buf,
              )
            ) {
              assetsChanged = true;
            }
          }
        }
      } catch {
        // Ignore transient asset fetch errors.
      }

      // 3. Shared workspace settings (voiceProfile, coreTabPrompt, HTTP MCPs)
      try {
        const settingsRes = await this.fetchImpl(`${auth.baseUrl}/peer/settings`, {
          headers: { authorization: `Bearer ${auth.token}` },
          signal: AbortSignal.timeout(10_000),
        });
        if (settingsRes.ok) {
          const data = (await settingsRes.json()) as {
            snapshot?: SharedSettingsSnapshot;
          };
          if (data.snapshot) {
            const merged = this.options.settingsSync.mergeRemote(data.snapshot);
            if (merged.changed) {
              settingsChanged = true;
              if (merged.mcpServersChanged) {
                const { resolved } = await loadSettingsWithSecrets(
                  this.options.dataDir,
                  await this.options.getSecrets(),
                );
                await this.options.mcpManager
                  .syncServers(resolved.mcpServers)
                  .catch(() => {});
              }
            }
            if (merged.localHasNewer) {
              this.notifyPeer(macId, { type: "settings_changed" });
            }
          }
        }
      } catch {
        // Ignore transient settings sync errors.
      }

      // 4. Remote chat metadata directory + settle outgoing move holds
      try {
        const settled = await this.options.chatMoves.settleHolds(
          this.options.dataDir,
          this.options.harnessManager,
          macId,
          async (projectId, threadId) => {
            try {
              const whereRes = await this.fetchImpl(
                `${auth.baseUrl}/peer/chats/${encodeURIComponent(projectId)}/${encodeURIComponent(threadId)}/where`,
                {
                  headers: { authorization: `Bearer ${auth.token}` },
                  signal: AbortSignal.timeout(5_000),
                },
              );
              if (!whereRes.ok) return "unreachable";
              const body = (await whereRes.json()) as { owned?: boolean };
              return body.owned ? "owned" : "absent";
            } catch {
              return "unreachable";
            }
          },
        );
        if (settled > 0) chatsChanged = true;

        const chatsRes = await this.fetchImpl(`${auth.baseUrl}/peer/chats/list`, {
          headers: { authorization: `Bearer ${auth.token}` },
          signal: AbortSignal.timeout(10_000),
        });
        if (chatsRes.ok) {
          const data = (await chatsRes.json()) as { threads?: ChatThreadMeta[] };
          if (
            Array.isArray(data.threads) &&
            this.options.chatDirectory.setPeerThreads(
              macId,
              fromMacName,
              data.threads,
            )
          ) {
            chatsChanged = true;
          }
        }
      } catch {
        // Ignore transient chat directory sync errors.
      }

      if (
        docsChanged ||
        assetsChanged ||
        settingsChanged ||
        chatsChanged ||
        conflictsAdded > 0
      ) {
        this.options.eventBus.broadcast({
          type: "workspace_changed",
          reason: "sync",
          ...(docsChanged ? { docs: true } : {}),
          ...(assetsChanged ? { assets: true } : {}),
          ...(settingsChanged ? { settings: true } : {}),
          ...(chatsChanged ? { chats: true } : {}),
          conflicts: this.options.docSync.listConflicts().length,
        });
      }

      return {
        docsChanged,
        assetsChanged,
        settingsChanged,
        chatsChanged,
        conflictsAdded,
      };
    });
  }

  private async handlePeerHttp(
    peerId: string,
    req: Request,
    url: URL,
  ): Promise<Response | null> {
    const method = req.method.toUpperCase();

    if (url.pathname === "/peer/docs/head" && method === "GET") {
      const head = await this.options.docSync.head();
      return jsonResponse(200, { head });
    }

    if (url.pathname === "/peer/docs/bundle" && method === "POST") {
      let have: string[] = [];
      try {
        const body = (await req.json()) as { have?: unknown };
        if (Array.isArray(body.have)) {
          have = body.have.filter((s): s is string => typeof s === "string");
        }
      } catch {
        have = [];
      }
      const result = await this.options.docSync.createBundle(have);
      return jsonResponse(200, result);
    }

    if (url.pathname === "/peer/assets/manifest" && method === "GET") {
      return jsonResponse(200, {
        assets: listWorkspaceAssets(this.options.dataDir),
      });
    }

    const assetMatch = url.pathname.match(
      /^\/peer\/assets\/(post|project)\/([^/]+)\/([^/]+)$/,
    );
    if (assetMatch && method === "GET") {
      const scope = assetMatch[1] as "post" | "project";
      const ownerId = decodeURIComponent(assetMatch[2]);
      const filename = decodeURIComponent(assetMatch[3]);
      const filePath = readWorkspaceAsset(
        this.options.dataDir,
        scope,
        ownerId,
        filename,
      );
      if (!filePath) {
        return jsonResponse(404, { error: "Asset not found" });
      }
      const data = fs.readFileSync(filePath);
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(data.byteLength),
        },
      });
    }

    if (url.pathname === "/peer/settings" && method === "GET") {
      return jsonResponse(200, {
        snapshot: this.options.settingsSync.snapshot(),
      });
    }

    if (url.pathname === "/peer/chats/list" && method === "GET") {
      const threads: ChatThreadMeta[] = [];
      for (const proj of listProjects(this.options.dataDir)) {
        for (const t of listProjectChatThreads(this.options.dataDir, proj.id)) {
          threads.push(t);
        }
      }
      return jsonResponse(200, { threads });
    }

    const chatWhereMatch = url.pathname.match(
      /^\/peer\/chats\/([^/]+)\/([^/]+)\/where$/,
    );
    if (chatWhereMatch && method === "GET") {
      const projectId = decodeURIComponent(chatWhereMatch[1]);
      const threadId = decodeURIComponent(chatWhereMatch[2]);
      let meta: ChatThreadMeta | null = null;
      try {
        meta = readChatThreadMeta(
          resolveProjectChatDir(this.options.dataDir, projectId, threadId),
        );
      } catch {
        meta = null;
      }
      return jsonResponse(200, {
        owned: Boolean(meta && !meta.hidden),
        ...(meta?.movedTo ? { movedTo: meta.movedTo } : {}),
      });
    }

    const chatMoveMatch = url.pathname.match(
      /^\/peer\/chats\/([^/]+)\/([^/]+)\/move\/(export|ack|abort)$/,
    );
    if (chatMoveMatch && method === "POST") {
      const projectId = decodeURIComponent(chatMoveMatch[1]);
      const threadId = decodeURIComponent(chatMoveMatch[2]);
      const action = chatMoveMatch[3] as "export" | "ack" | "abort";
      if (action === "export") {
        await this.options.ensureModels();
        const result = await this.options.chatMoves.beginExport(
          this.options.dataDir,
          this.options.harnessManager,
          projectId,
          threadId,
          peerId,
        );
        if (!result.ok) {
          return jsonResponse(result.status, { error: result.error });
        }
        return jsonResponse(200, { payload: result.payload });
      }
      if (action === "ack") {
        await this.options.chatMoves.completeExport(
          this.options.dataDir,
          this.options.harnessManager,
          projectId,
          threadId,
          peerId,
        );
        this.notifyLocalChatsChanged();
        this.options.eventBus.broadcast({
          type: "workspace_changed",
          reason: "sync",
          chats: true,
        });
        return jsonResponse(200, { ok: true });
      }
      this.options.chatMoves.cancelHold(projectId, threadId);
      return jsonResponse(200, { ok: true });
    }

    const chatAttachMatch = url.pathname.match(
      /^\/peer\/chats\/([^/]+)\/([^/]+)\/attachments\/([^/]+)$/,
    );
    if (chatAttachMatch && method === "GET") {
      const projectId = decodeURIComponent(chatAttachMatch[1]);
      const threadId = decodeURIComponent(chatAttachMatch[2]);
      const filename = decodeURIComponent(chatAttachMatch[3]);
      const filePath = readChatAttachmentPath(
        this.options.dataDir,
        projectId,
        threadId,
        filename,
      );
      if (!filePath) {
        return jsonResponse(404, { error: "Attachment not found" });
      }
      const data = fs.readFileSync(filePath);
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(data.byteLength),
        },
      });
    }

    const chatGetMatch = url.pathname.match(/^\/peer\/chats\/([^/]+)\/([^/]+)$/);
    if (chatGetMatch && method === "GET") {
      const projectId = decodeURIComponent(chatGetMatch[1]);
      const threadId = decodeURIComponent(chatGetMatch[2]);
      let meta: ChatThreadMeta | null = null;
      try {
        meta = readChatThreadMeta(
          resolveProjectChatDir(this.options.dataDir, projectId, threadId),
        );
      } catch {
        meta = null;
      }
      if (!meta || meta.hidden) {
        return jsonResponse(404, { error: "Chat thread not found" });
      }
      await this.options.ensureModels();
      const thread = await this.options.harnessManager.getProjectThread(
        this.options.dataDir,
        projectId,
        threadId,
      );
      if (!thread) {
        return jsonResponse(404, { error: "Chat thread not found" });
      }
      return jsonResponse(200, { thread });
    }

    return null;
  }

  close(): void {
    this.closed = true;
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }
}
