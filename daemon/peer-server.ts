import type { Server, ServerWebSocket } from "bun";
import type { PeerHello } from "../shared/types.ts";
import {
  PEER_PROTOCOL,
  isPeerToken,
  mintPeerToken,
  parsePeerHello,
  type PairingCodeManager,
  type PeerKeys,
  type PeerStore,
} from "./peers.ts";
import { isLoopbackIp, isTailscaleIp } from "./tailscale.ts";

export const PEER_WS_SUBPROTOCOL_PREFIX = "anvil.peer.";

export interface PeerWsData {
  peerId: string;
}

export type PeerFrameHandler = (
  peerId: string,
  frame: Record<string, unknown>,
  send: (reply: Record<string, unknown>) => void,
) => void | Promise<void>;

export type PeerHttpHandler = (
  peerId: string,
  req: Request,
  url: URL,
) => Response | null | Promise<Response | null>;

export interface PeerServerOptions {
  peerStore: PeerStore;
  getPeerKeys: () => Promise<PeerKeys>;
  pairing: PairingCodeManager;
  getSelfHello: () => PeerHello;
  allowLoopback?: boolean;
  onPaired?: (hello: PeerHello) => void;
  onUnpaired?: (macId: string) => void;
  onPeerFrame?: PeerFrameHandler;
  onPeerHttp?: PeerHttpHandler;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  return isPeerToken(token) ? token : null;
}

function extractWsSubprotocolToken(req: Request): {
  token: string;
  protocol: string;
} | null {
  const header = req.headers.get("sec-websocket-protocol");
  if (!header) return null;
  for (const raw of header.split(",")) {
    const proto = raw.trim();
    if (!proto.startsWith(PEER_WS_SUBPROTOCOL_PREFIX)) continue;
    const token = proto.slice(PEER_WS_SUBPROTOCOL_PREFIX.length);
    if (isPeerToken(token)) {
      return { token, protocol: proto };
    }
  }
  return null;
}

export class PeerServer {
  private readonly options: PeerServerOptions;
  private server: Server<PeerWsData> | null = null;
  private boundHost: string | null = null;
  private boundPort = 0;
  private readonly sockets = new Map<string, Set<ServerWebSocket<PeerWsData>>>();

  constructor(options: PeerServerOptions) {
    this.options = options;
  }

  isListening(): boolean {
    return this.server !== null;
  }

  hostname(): string | null {
    return this.boundHost;
  }

  port(): number {
    return this.boundPort;
  }

  start(hostname: string, port: number): void {
    if (this.server && this.boundHost === hostname) {
      return;
    }
    this.stop();

    const server = Bun.serve<PeerWsData>({
      hostname,
      port,
      fetch: async (req, srv) => {
        const ip = srv.requestIP(req)?.address ?? "";
        const allowed =
          isTailscaleIp(ip) || (this.options.allowLoopback === true && isLoopbackIp(ip));
        if (!allowed) {
          return jsonResponse(403, { error: "Peer endpoint is tailnet-only." });
        }

        const url = new URL(req.url);
        const method = req.method.toUpperCase();

        if (url.pathname === "/peer/pair" && method === "POST") {
          return this.handlePair(req);
        }

        if (url.pathname === "/peer/unpair" && method === "POST") {
          return this.handleUnpair(req);
        }

        if (url.pathname === "/peer/ws" && method === "GET") {
          const sub = extractWsSubprotocolToken(req);
          const token = sub?.token ?? extractBearerToken(req);
          if (!token) {
            return jsonResponse(401, { error: "Missing peer authentication token." });
          }
          const peer = this.options.peerStore.verify(token);
          if (!peer) {
            return jsonResponse(401, { error: "Invalid peer authentication token." });
          }
          const upgraded = srv.upgrade(req, {
            data: { peerId: peer.macId },
            headers: sub
              ? { "sec-websocket-protocol": sub.protocol }
              : undefined,
          });
          if (upgraded) return undefined;
          return jsonResponse(400, { error: "WebSocket upgrade failed." });
        }

        if (url.pathname.startsWith("/peer/") && this.options.onPeerHttp) {
          const bearer = extractBearerToken(req);
          if (!bearer) {
            return jsonResponse(401, { error: "Missing peer authentication token." });
          }
          const peer = this.options.peerStore.verify(bearer);
          if (!peer) {
            return jsonResponse(401, { error: "Invalid peer authentication token." });
          }
          const handled = await this.options.onPeerHttp(peer.macId, req, url);
          if (handled) return handled;
        }

        return jsonResponse(404, { error: `Unknown peer endpoint: ${method} ${url.pathname}` });
      },
      websocket: {
        open: (ws) => {
          const { peerId } = ws.data;
          let set = this.sockets.get(peerId);
          if (!set) {
            set = new Set();
            this.sockets.set(peerId, set);
          }
          set.add(ws);
        },
        message: (ws, message) => {
          const raw =
            typeof message === "string"
              ? message
              : Buffer.from(message).toString("utf8");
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
          const send = (reply: Record<string, unknown>) => {
            try {
              ws.send(JSON.stringify(reply));
            } catch {
              // Socket closed.
            }
          };
          if (frame.type === "peer_ping") {
            const hello = parsePeerHello(frame.hello);
            if (hello && hello.macId === ws.data.peerId) {
              this.options.peerStore.heard(hello);
            }
            const requestId =
              typeof frame.requestId === "string" ? frame.requestId : undefined;
            send({
              type: "peer_pong",
              ...(requestId ? { requestId } : {}),
              hello: this.options.getSelfHello(),
              compatible: hello ? hello.protocol === PEER_PROTOCOL : false,
            });
            return;
          }
          if (this.options.onPeerFrame) {
            void Promise.resolve(
              this.options.onPeerFrame(ws.data.peerId, frame, send),
            ).catch(() => {});
          }
        },
        close: (ws) => {
          const { peerId } = ws.data;
          const set = this.sockets.get(peerId);
          if (!set) return;
          set.delete(ws);
          if (set.size === 0) {
            this.sockets.delete(peerId);
          }
        },
      },
    });

    this.server = server;
    this.boundHost = hostname;
    this.boundPort = server.port ?? port;
  }

  setHttpHandler(handler: PeerHttpHandler | undefined): void {
    this.options.onPeerHttp = handler;
  }

  setFrameHandler(handler: PeerFrameHandler | undefined): void {
    this.options.onPeerFrame = handler;
  }

  sendToPeer(peerId: string, frame: Record<string, unknown>): boolean {
    const set = this.sockets.get(peerId.toLowerCase());
    if (!set || set.size === 0) return false;
    const encoded = JSON.stringify(frame);
    let sent = false;
    for (const ws of set) {
      try {
        ws.send(encoded);
        sent = true;
      } catch {
        // Ignore closed socket.
      }
    }
    return sent;
  }

  stop(): void {
    for (const set of this.sockets.values()) {
      for (const ws of set) {
        try {
          ws.close();
        } catch {
          // Ignore close error.
        }
      }
    }
    this.sockets.clear();
    if (this.server) {
      void this.server.stop(true);
      this.server = null;
    }
    this.boundHost = null;
    this.boundPort = 0;
  }

  private async handlePair(req: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      const parsed = (await req.json()) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonResponse(400, { error: "Invalid JSON pairing request." });
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return jsonResponse(400, { error: "Invalid JSON pairing request." });
    }

    const hello = parsePeerHello(body.hello);
    if (!hello) {
      return jsonResponse(400, { error: "Invalid peer hello payload." });
    }
    if (!isPeerToken(body.token)) {
      return jsonResponse(400, { error: "Invalid peer token." });
    }

    const selfHello = this.options.getSelfHello();
    if (hello.macId === selfHello.macId.toLowerCase()) {
      return jsonResponse(400, { error: "Cannot pair a Mac with itself." });
    }

    const consumed = this.options.pairing.consume(body.code);
    if (!consumed.ok) {
      return jsonResponse(403, { error: consumed.error });
    }

    const ourToken = mintPeerToken();
    this.options.peerStore.add(hello, ourToken);
    const peerKeys = await this.options.getPeerKeys();
    await peerKeys.set(hello.macId, body.token);
    this.options.onPaired?.(hello);

    return jsonResponse(200, {
      hello: selfHello,
      token: ourToken,
    });
  }

  private async handleUnpair(req: Request): Promise<Response> {
    const token = extractBearerToken(req);
    if (!token) {
      return jsonResponse(401, { error: "Missing peer authentication token." });
    }
    const peer = this.options.peerStore.verify(token);
    if (!peer) {
      return jsonResponse(401, { error: "Invalid peer authentication token." });
    }
    this.options.peerStore.forget(peer.macId, true);
    const peerKeys = await this.options.getPeerKeys();
    await peerKeys.delete(peer.macId);

    const openSockets = this.sockets.get(peer.macId);
    if (openSockets) {
      for (const ws of openSockets) {
        try {
          ws.close();
        } catch {
          // Ignore close error.
        }
      }
      this.sockets.delete(peer.macId);
    }

    this.options.onUnpaired?.(peer.macId);
    return jsonResponse(200, { ok: true });
  }
}
