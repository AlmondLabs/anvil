import type http from "node:http";
import type { WorkspaceEvent } from "../shared/types.ts";

const HEARTBEAT_INTERVAL_MS = 25_000;

/**
 * Lightweight SSE fan-out bus pushing workspace/peer invalidation events to
 * open renderer windows.
 */
export class WorkspaceEventBus {
  private readonly clients = new Set<http.ServerResponse>();
  private readonly heartbeat: ReturnType<typeof setInterval>;

  constructor() {
    this.heartbeat = setInterval(() => {
      this.writeRaw(": ping\n\n");
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeat.unref?.();
  }

  addClient(_req: http.IncomingMessage, res: http.ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(": connected\n\n");
    this.clients.add(res);
    const cleanup = () => {
      this.clients.delete(res);
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
  }

  broadcast(event: WorkspaceEvent): void {
    if (this.clients.size === 0) return;
    this.writeRaw(`data: ${JSON.stringify(event)}\n\n`);
  }

  clientCount(): number {
    return this.clients.size;
  }

  closeAll(): void {
    clearInterval(this.heartbeat);
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        // Ignore closed socket.
      }
    }
    this.clients.clear();
  }

  private writeRaw(chunk: string): void {
    for (const res of this.clients) {
      if (res.writableEnded || res.destroyed) {
        this.clients.delete(res);
        continue;
      }
      try {
        res.write(chunk);
      } catch {
        this.clients.delete(res);
      }
    }
  }
}
