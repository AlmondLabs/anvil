import fs from "node:fs";
import type { AssetManifestEntry, WorkspaceSettings } from "../shared/types.ts";
import {
  listWorkspaceAssets,
  readWorkspaceAsset,
  writeWorkspaceAssetIfMissing,
} from "./asset-sync.ts";
import type { DocSync } from "./doc-sync.ts";
import type { WorkspaceEventBus } from "./events.ts";
import type { McpClientManager } from "./mcp-client.ts";
import type { AnvilPeering } from "./peering.ts";
import type { SecretBackend } from "./secrets.ts";
import { loadSettingsWithSecrets } from "./secrets.ts";
import type { SettingsSync, SharedSettingsSnapshot } from "./settings-sync.ts";

const DEFAULT_PERIODIC_SYNC_MS = 5 * 60_000;

export interface PeerSyncCoordinatorOptions {
  dataDir: string;
  localMacId?: () => string;
  peering: AnvilPeering;
  docSync: DocSync;
  settingsSync: SettingsSync;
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
          type === "settings_changed"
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
          type === "settings_changed"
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

      if (docsChanged || assetsChanged || settingsChanged || conflictsAdded > 0) {
        this.options.eventBus.broadcast({
          type: "workspace_changed",
          reason: "sync",
          ...(docsChanged ? { docs: true } : {}),
          ...(assetsChanged ? { assets: true } : {}),
          ...(settingsChanged ? { settings: true } : {}),
          conflicts: this.options.docSync.listConflicts().length,
        });
      }

      return { docsChanged, assetsChanged, settingsChanged, conflictsAdded };
    });
  }

  private async handlePeerHttp(
    _peerId: string,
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
