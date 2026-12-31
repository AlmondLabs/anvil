import path from "node:path";
import type {
  PairingCodeInfo,
  PeerHello,
  PeerSummary,
  PeersStatusResponse,
} from "../shared/types.ts";
import { AwakeGuard } from "./awake.ts";
import { PeerLinkManager } from "./peer-link.ts";
import {
  DEFAULT_PEER_PORT,
  PEER_PROTOCOL,
  PairingCodeManager,
  PeerKeys,
  PeerStore,
  isPeerToken,
  macName,
  mintPeerToken,
  normalizePeerHost,
  parsePeerHello,
  peerBaseUrl,
} from "./peers.ts";
import {
  PeerServer,
  type PeerFrameHandler,
  type PeerHttpHandler,
} from "./peer-server.ts";
import type { SecretBackend } from "./secrets.ts";
import { TailscaleService } from "./tailscale.ts";

export type PeerFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface AnvilPeeringOptions {
  dataDir: string;
  deviceId: () => string;
  getSecrets: () => Promise<SecretBackend>;
  peerPort?: number;
  bindHost?: string;
  allowLoopback?: boolean;
  tailscale?: TailscaleService;
  macNameFn?: () => string;
  awakeGuard?: AwakeGuard;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  fetchImpl?: PeerFetchFn;
  onPeerHttp?: PeerHttpHandler;
  onPeerFrame?: PeerFrameHandler;
  onPeerPush?: (macId: string, frame: Record<string, unknown>) => void;
  onReachabilityChange?: (macId: string, reachable: boolean) => void;
  onPeerUnpaired?: (macId: string) => void;
}

export class AnvilPeering {
  readonly tailscale: TailscaleService;
  readonly peerStore: PeerStore;
  readonly pairing: PairingCodeManager;
  readonly peerServer: PeerServer;
  readonly links: PeerLinkManager;
  readonly awakeGuard: AwakeGuard;

  private readonly deviceId: () => string;
  private readonly getSecrets: () => Promise<SecretBackend>;
  private readonly peerPort: number;
  private readonly bindHostOverride?: string;
  private readonly macNameFn: () => string;
  private readonly fetchImpl: PeerFetchFn;
  private lastAdvertiseHost: string | null = null;
  private peerError: string | null = null;
  private cachedPeerKeys: PeerKeys | null = null;
  private onPeerPushCb?: (macId: string, frame: Record<string, unknown>) => void;
  private onReachabilityChangeCb?: (macId: string, reachable: boolean) => void;
  private onPeerUnpairedCb?: (macId: string) => void;

  constructor(options: AnvilPeeringOptions) {
    this.deviceId = options.deviceId;
    this.getSecrets = options.getSecrets;
    this.peerPort =
      options.peerPort ??
      Number(process.env.ANVIL_PEER_PORT ?? DEFAULT_PEER_PORT);
    this.bindHostOverride = options.bindHost;
    this.macNameFn = options.macNameFn ?? macName;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.tailscale = options.tailscale ?? new TailscaleService();
    this.peerStore = new PeerStore(path.join(options.dataDir, "peers.json"));
    this.pairing = new PairingCodeManager();
    this.awakeGuard = options.awakeGuard ?? new AwakeGuard();
    this.onPeerPushCb = options.onPeerPush;
    this.onReachabilityChangeCb = options.onReachabilityChange;
    this.onPeerUnpairedCb = options.onPeerUnpaired;

    this.peerServer = new PeerServer({
      peerStore: this.peerStore,
      getPeerKeys: () => this.getPeerKeys(),
      pairing: this.pairing,
      getSelfHello: () => this.selfHello(),
      allowLoopback: options.allowLoopback,
      onPaired: (hello) => {
        this.awakeGuard.setHeld(true);
        this.links.connectPeer(hello.macId);
      },
      onUnpaired: (macId) => {
        this.links.disconnectPeer(macId);
        this.stopServerIfIdle();
        this.onPeerUnpairedCb?.(macId);
      },
      onPeerFrame: options.onPeerFrame,
      onPeerHttp: options.onPeerHttp,
    });

    this.links = new PeerLinkManager({
      peerStore: this.peerStore,
      getPeerKeys: () => this.getPeerKeys(),
      getSelfHello: () => this.selfHello(),
      baseBackoffMs: options.baseBackoffMs,
      maxBackoffMs: options.maxBackoffMs,
      onReachabilityChange: (macId, reachable) => {
        this.onReachabilityChangeCb?.(macId, reachable);
      },
      onPeerPush: (macId, frame) => {
        this.onPeerPushCb?.(macId, frame);
      },
    });
  }

  setHandlers(handlers: {
    onPeerHttp?: PeerHttpHandler;
    onPeerFrame?: PeerFrameHandler;
    onPeerPush?: (macId: string, frame: Record<string, unknown>) => void;
    onReachabilityChange?: (macId: string, reachable: boolean) => void;
    onPeerUnpaired?: (macId: string) => void;
  }): void {
    if ("onPeerHttp" in handlers) {
      this.peerServer.setHttpHandler(handlers.onPeerHttp);
    }
    if ("onPeerFrame" in handlers) {
      this.peerServer.setFrameHandler(handlers.onPeerFrame);
    }
    if ("onPeerPush" in handlers) {
      this.onPeerPushCb = handlers.onPeerPush;
    }
    if ("onReachabilityChange" in handlers) {
      this.onReachabilityChangeCb = handlers.onReachabilityChange;
    }
    if ("onPeerUnpaired" in handlers) {
      this.onPeerUnpairedCb = handlers.onPeerUnpaired;
    }
  }

  selfName(): string {
    return this.macNameFn();
  }

  async getOutboundAuth(
    macId: string,
  ): Promise<{ baseUrl: string; token: string } | null> {
    const peer = this.peerStore.get(macId);
    if (!peer) return null;
    const baseUrl = peerBaseUrl(peer.host);
    if (!baseUrl) return null;
    const peerKeys = await this.getPeerKeys();
    const token = await peerKeys.get(peer.macId);
    if (!token) return null;
    return { baseUrl, token };
  }

  reachablePeerIds(): string[] {
    return this.peerStore
      .all()
      .filter((p) => this.links.isReachable(p.macId))
      .map((p) => p.macId);
  }

  private async getPeerKeys(): Promise<PeerKeys> {
    if (!this.cachedPeerKeys) {
      this.cachedPeerKeys = new PeerKeys(await this.getSecrets());
    }
    return this.cachedPeerKeys;
  }

  private selfPort(): number {
    return this.peerServer.isListening() ? this.peerServer.port() : this.peerPort;
  }

  private selfHello(): PeerHello {
    const port = this.selfPort();
    const host =
      this.lastAdvertiseHost ??
      this.bindHostOverride ??
      this.peerServer.hostname() ??
      "127.0.0.1";
    return {
      macId: this.deviceId().toLowerCase(),
      name: this.macNameFn(),
      host: `${host}:${port}`,
      protocol: PEER_PROTOCOL,
    };
  }

  private async resolveBindAndAdvertise(): Promise<{
    bindHost: string;
    advertiseHost: string;
  }> {
    if (this.bindHostOverride) {
      return {
        bindHost: this.bindHostOverride,
        advertiseHost: this.bindHostOverride,
      };
    }
    const ts = await this.tailscale.status();
    if (!ts.installed) {
      throw new Error(
        "Tailscale is not installed. Install Tailscale and sign in to pair Macs.",
      );
    }
    if (!ts.running || !ts.ip) {
      throw new Error(
        ts.error ||
          "Tailscale is not running. Open Tailscale and connect to your tailnet first.",
      );
    }
    return {
      bindHost: ts.ip,
      advertiseHost: ts.dnsName ?? ts.ip,
    };
  }

  private async ensureServerListening(): Promise<{
    advertiseHost: string;
    port: number;
  }> {
    try {
      const { bindHost, advertiseHost } = await this.resolveBindAndAdvertise();
      this.peerServer.start(bindHost, this.peerPort);
      this.lastAdvertiseHost = advertiseHost;
      this.peerError = null;
      return {
        advertiseHost,
        port: this.peerServer.port(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.peerError = msg;
      throw err instanceof Error ? err : new Error(msg);
    }
  }

  private stopServerIfIdle(): void {
    if (this.peerStore.size() === 0 && !this.pairing.current()) {
      this.awakeGuard.setHeld(false);
      this.peerServer.stop();
    }
  }

  async start(): Promise<void> {
    if (this.peerStore.size() === 0) return;
    try {
      await this.ensureServerListening();
      this.awakeGuard.setHeld(true);
      this.links.syncConnections();
    } catch {
      // Leave peerError set so Devices UI surfaces why the tailnet listener isn't up yet.
    }
  }

  async status(forceTailscale = false): Promise<PeersStatusResponse> {
    const tailscale = await this.tailscale.status(forceTailscale);
    const port = this.selfPort();
    const advertiseHost =
      this.lastAdvertiseHost ??
      this.bindHostOverride ??
      tailscale.dnsName ??
      tailscale.ip ??
      null;
    const activeCode = this.pairing.current();
    return {
      self: {
        macId: this.deviceId().toLowerCase(),
        name: this.macNameFn(),
        host: advertiseHost,
        port,
      },
      tailscale,
      peers: this.peerStore.list((id) => this.links.isReachable(id)),
      activeCode,
      listening: this.peerServer.isListening(),
      peerError: this.peerError,
    };
  }

  async startPairing(): Promise<PairingCodeInfo> {
    const { advertiseHost, port } = await this.ensureServerListening();
    return this.pairing.start(advertiseHost, port);
  }

  cancelPairing(): void {
    this.pairing.cancel();
    this.stopServerIfIdle();
  }

  async joinPeer(input: { host: string; code: string }): Promise<PeerSummary> {
    const normalizedHost = normalizePeerHost(input.host);
    const baseUrl = peerBaseUrl(input.host);
    if (!normalizedHost || !baseUrl) {
      throw new Error(
        "Enter a valid peer address with port (for example: macbook.tailnet.ts.net:42426).",
      );
    }
    const cleanCode = input.code.replace(/[\s-]+/g, "");
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new Error("Enter the 6-digit pairing code shown on the other Mac.");
    }

    await this.ensureServerListening();
    const ourInboundToken = mintPeerToken();
    const res = await this.fetchImpl(`${baseUrl}/peer/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: cleanCode,
        hello: this.selfHello(),
        token: ourInboundToken,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      hello?: unknown;
      token?: unknown;
    };
    if (!res.ok) {
      throw new Error(data.error || `Pairing failed (HTTP ${res.status}).`);
    }

    const remoteHello = parsePeerHello(data.hello);
    if (!remoteHello || !isPeerToken(data.token)) {
      throw new Error("Invalid pairing response from peer.");
    }
    if (remoteHello.macId === this.deviceId().toLowerCase()) {
      throw new Error("Cannot pair a Mac with itself.");
    }

    this.peerStore.add(remoteHello, ourInboundToken);
    const peerKeys = await this.getPeerKeys();
    await peerKeys.set(remoteHello.macId, data.token);
    this.awakeGuard.setHeld(true);
    this.links.connectPeer(remoteHello.macId);

    const summary = this.peerStore
      .list((id) => this.links.isReachable(id))
      .find((p) => p.macId === remoteHello.macId);
    if (!summary) {
      throw new Error("Failed to record paired Mac.");
    }
    return summary;
  }

  async unpair(macId: string): Promise<boolean> {
    const peer = this.peerStore.get(macId);
    if (!peer) return false;

    const peerKeys = await this.getPeerKeys();
    const outboundToken = await peerKeys.get(peer.macId);
    const baseUrl = peerBaseUrl(peer.host);
    if (outboundToken && baseUrl) {
      try {
        await this.fetchImpl(`${baseUrl}/peer/unpair`, {
          method: "POST",
          headers: { authorization: `Bearer ${outboundToken}` },
          signal: AbortSignal.timeout(3_000),
        });
      } catch {
        // Peer may be offline; still forget locally.
      }
    }

    this.links.disconnectPeer(peer.macId);
    const removed = this.peerStore.forget(peer.macId, true);
    await peerKeys.delete(peer.macId);
    this.stopServerIfIdle();
    if (removed) this.onPeerUnpairedCb?.(peer.macId);
    return removed;
  }

  async close(): Promise<void> {
    this.pairing.cancel();
    this.links.close();
    this.peerServer.stop();
    this.awakeGuard.dispose();
  }
}
