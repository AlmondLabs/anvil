import { randomUUID } from "node:crypto";
import type { PeerHello } from "../shared/types.ts";
import { PEER_PROTOCOL, type PeerKeys, type PeerStore } from "./peers.ts";
import { PEER_WS_SUBPROTOCOL_PREFIX } from "./peer-server.ts";

export interface PeerLinkManagerOptions {
  peerStore: PeerStore;
  getPeerKeys: () => Promise<PeerKeys>;
  getSelfHello: () => PeerHello;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  onReachabilityChange?: (macId: string, reachable: boolean) => void;
  onPeerPush?: (macId: string, frame: Record<string, unknown>) => void;
}

interface PendingRequest {
  resolve: (frame: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PeerConnection {
  macId: string;
  ws: WebSocket | null;
  reachable: boolean;
  outdated: boolean;
  attempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  connecting: boolean;
  closedByManager: boolean;
  pending: Map<string, PendingRequest>;
}

const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export class PeerLinkManager {
  private readonly options: PeerLinkManagerOptions;
  private readonly connections = new Map<string, PeerConnection>();
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private closed = false;

  constructor(options: PeerLinkManagerOptions) {
    this.options = options;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  }

  syncConnections(): void {
    if (this.closed) return;
    const peers = this.options.peerStore.all();
    const activeIds = new Set(peers.map((p) => p.macId));

    for (const id of Array.from(this.connections.keys())) {
      if (!activeIds.has(id)) {
        this.disconnectPeer(id);
      }
    }

    for (const peer of peers) {
      this.connectPeer(peer.macId);
    }
  }

  connectPeer(macId: string): void {
    if (this.closed) return;
    const key = macId.toLowerCase();
    const existing = this.connections.get(key);
    if (existing && (existing.ws || existing.connecting)) {
      return;
    }

    const conn: PeerConnection = existing ?? {
      macId: key,
      ws: null,
      reachable: false,
      outdated: false,
      attempts: 0,
      reconnectTimer: null,
      connecting: false,
      closedByManager: false,
      pending: new Map(),
    };
    conn.closedByManager = false;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    this.connections.set(key, conn);
    void this.openSocket(conn);
  }

  disconnectPeer(macId: string): void {
    const key = macId.toLowerCase();
    const conn = this.connections.get(key);
    if (!conn) return;
    conn.closedByManager = true;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    this.failPending(conn, new Error("Peer disconnected."));
    const wasReachable = conn.reachable;
    conn.reachable = false;
    if (conn.ws) {
      try {
        conn.ws.close();
      } catch {
        // Ignore close error.
      }
      conn.ws = null;
    }
    this.connections.delete(key);
    if (wasReachable) {
      this.options.onReachabilityChange?.(key, false);
    }
  }

  isReachable(macId: string): boolean {
    const conn = this.connections.get(macId.toLowerCase());
    return Boolean(conn && conn.reachable && !conn.outdated);
  }

  async request(
    macId: string,
    frame: Record<string, unknown>,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    const key = macId.toLowerCase();
    const conn = this.connections.get(key);
    if (!conn || !conn.ws || conn.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Peer is not connected.");
    }
    if (conn.outdated) {
      throw new Error("Peer protocol version is incompatible.");
    }
    const requestId =
      typeof frame.requestId === "string" ? frame.requestId : randomUUID();
    const payload = { ...frame, requestId };

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(requestId);
        reject(new Error(`Peer request timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();
      conn.pending.set(requestId, { resolve, reject, timer });
      try {
        conn.ws!.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        conn.pending.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notifyAll(frame: Record<string, unknown>): void {
    const encoded = JSON.stringify(frame);
    for (const conn of this.connections.values()) {
      if (!conn.reachable || conn.outdated) continue;
      if (!conn.ws || conn.ws.readyState !== WebSocket.OPEN) continue;
      try {
        conn.ws.send(encoded);
      } catch {
        // Ignore send failure; close handler schedules reconnect.
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const id of Array.from(this.connections.keys())) {
      this.disconnectPeer(id);
    }
  }

  private async openSocket(conn: PeerConnection): Promise<void> {
    if (this.closed || conn.closedByManager || conn.connecting || conn.ws) return;
    const peer = this.options.peerStore.get(conn.macId);
    if (!peer) {
      this.disconnectPeer(conn.macId);
      return;
    }

    conn.connecting = true;
    try {
      const peerKeys = await this.options.getPeerKeys();
      const token = await peerKeys.get(conn.macId);
      if (this.closed || conn.closedByManager) return;
      if (!token) {
        this.scheduleReconnect(conn);
        return;
      }

      const url = `ws://${peer.host}/peer/ws`;
      const ws = new WebSocket(url, `${PEER_WS_SUBPROTOCOL_PREFIX}${token}`);
      conn.ws = ws;

      ws.addEventListener("open", () => {
        if (conn.ws !== ws || conn.closedByManager || this.closed) {
          try {
            ws.close();
          } catch {}
          return;
        }
        conn.attempts = 0;
        const pingId = randomUUID();
        const pingFrame = {
          type: "peer_ping",
          requestId: pingId,
          hello: this.options.getSelfHello(),
        };
        try {
          ws.send(JSON.stringify(pingFrame));
        } catch {
          // Close event will trigger reconnect.
        }
      });

      ws.addEventListener("message", (event) => {
        if (conn.ws !== ws) return;
        const raw =
          typeof event.data === "string"
            ? event.data
            : event.data instanceof ArrayBuffer
              ? new TextDecoder().decode(event.data)
              : "";
        if (!raw) return;
        let frame: Record<string, unknown>;
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return;
          }
          frame = parsed as Record<string, unknown>;
        } catch {
          return;
        }

        if (frame.type === "peer_pong") {
          const hello = frame.hello as PeerHello | undefined;
          if (hello && typeof hello.macId === "string" && hello.macId.toLowerCase() === conn.macId) {
            this.options.peerStore.heard(hello);
          }
          const compatible =
            frame.compatible === true &&
            (!hello || hello.protocol === PEER_PROTOCOL);
          conn.outdated = !compatible;
          const prev = conn.reachable;
          conn.reachable = compatible;
          if (prev !== conn.reachable) {
            this.options.onReachabilityChange?.(conn.macId, conn.reachable);
          }
        }

        const requestId =
          typeof frame.requestId === "string" ? frame.requestId : null;
        if (requestId && conn.pending.has(requestId)) {
          const pending = conn.pending.get(requestId)!;
          clearTimeout(pending.timer);
          conn.pending.delete(requestId);
          pending.resolve(frame);
          return;
        }

        if (frame.type !== "peer_pong") {
          this.options.onPeerPush?.(conn.macId, frame);
        }
      });

      const handleClose = () => {
        if (conn.ws !== ws) return;
        conn.ws = null;
        this.failPending(conn, new Error("Peer connection closed."));
        const wasReachable = conn.reachable;
        conn.reachable = false;
        if (wasReachable) {
          this.options.onReachabilityChange?.(conn.macId, false);
        }
        if (!this.closed && !conn.closedByManager && this.options.peerStore.get(conn.macId)) {
          this.scheduleReconnect(conn);
        }
      };

      ws.addEventListener("close", handleClose);
      ws.addEventListener("error", () => {
        // Browsers/Bun emit `close` right after `error`, so reconnect happens there.
      });
    } catch {
      conn.ws = null;
      if (!this.closed && !conn.closedByManager) {
        this.scheduleReconnect(conn);
      }
    } finally {
      conn.connecting = false;
    }
  }

  private scheduleReconnect(conn: PeerConnection): void {
    if (this.closed || conn.closedByManager || conn.reconnectTimer) return;
    if (!this.options.peerStore.get(conn.macId)) return;
    const delay = Math.min(
      this.baseBackoffMs * 2 ** Math.min(conn.attempts, 8),
      this.maxBackoffMs,
    );
    conn.attempts += 1;
    const timer = setTimeout(() => {
      conn.reconnectTimer = null;
      void this.openSocket(conn);
    }, delay);
    timer.unref?.();
    conn.reconnectTimer = timer;
  }

  private failPending(conn: PeerConnection, err: Error): void {
    for (const [id, pending] of conn.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      conn.pending.delete(id);
    }
  }
}
