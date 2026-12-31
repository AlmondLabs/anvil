import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AwakeGuard } from "../daemon/awake.ts";
import { AnvilPeering } from "../daemon/peering.ts";
import {
  PEER_PROTOCOL,
  PairingCodeManager,
  PeerStore,
  mintPeerToken,
} from "../daemon/peers.ts";
import { createMemorySecrets } from "../daemon/secrets.ts";
import { createAnvilServer } from "../daemon/server.ts";
import {
  TailscaleService,
  isLoopbackIp,
  isTailscaleIp,
  parseTailscaleStatus,
} from "../daemon/tailscale.ts";
import type { PeersStatusResponse } from "../shared/types.ts";

let tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fakeAwakeGuard(): { guard: AwakeGuard; held: () => boolean } {
  let held = false;
  const guard = new AwakeGuard({
    platform: "darwin",
    spawnFn: () => {
      held = true;
      return {
        kill: () => {
          held = false;
          return true;
        },
        once: () => undefined as never,
      };
    },
  });
  return { guard, held: () => held };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4_000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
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

describe("tailscale helpers", () => {
  it("parses tailscale status --json and sorts online peers first", () => {
    const raw = JSON.stringify({
      BackendState: "Running",
      Self: {
        DNSName: "MacBook-Pro.Tail123.ts.net.",
        TailscaleIPs: ["fd7a:115c:a1e0::1", "100.64.10.2"],
      },
      Peer: {
        offlineOne: {
          HostName: "alpha-mini",
          DNSName: "alpha-mini.tail123.ts.net.",
          TailscaleIPs: ["100.64.10.9"],
          OS: "macOS",
          Online: false,
        },
        onlineB: {
          HostName: "studio",
          DNSName: "Studio.Tail123.ts.net.",
          TailscaleIPs: ["100.64.10.5"],
          OS: "macOS",
          Online: true,
        },
        onlineA: {
          HostName: "air",
          DNSName: "air.tail123.ts.net.",
          TailscaleIPs: ["100.64.10.4"],
          OS: "macOS",
          Online: true,
        },
      },
    });
    const parsed = parseTailscaleStatus(raw);
    expect(parsed.running).toBe(true);
    expect(parsed.ip).toBe("100.64.10.2");
    expect(parsed.dnsName).toBe("macbook-pro.tail123.ts.net");
    expect(parsed.devices.map((d) => d.name)).toEqual([
      "air",
      "studio",
      "alpha-mini",
    ]);
    expect(parsed.devices[0].address).toBe("air.tail123.ts.net");
    expect(parsed.devices[0].ip).toBe("100.64.10.4");
  });

  it("handles invalid json or stopped tailscale gracefully", () => {
    expect(parseTailscaleStatus("not json")).toEqual({
      running: false,
      ip: null,
      dnsName: null,
      devices: [],
    });
    expect(
      parseTailscaleStatus(JSON.stringify({ BackendState: "Stopped" })),
    ).toEqual({
      running: false,
      ip: null,
      dnsName: null,
      devices: [],
    });
  });

  it("validates tailscale and loopback IP ranges", () => {
    expect(isTailscaleIp("100.64.0.1")).toBe(true);
    expect(isTailscaleIp("100.127.255.254")).toBe(true);
    expect(isTailscaleIp("::ffff:100.88.1.9")).toBe(true);
    expect(isTailscaleIp("fd7a:115c:a1e0::42")).toBe(true);
    expect(isTailscaleIp("100.63.255.255")).toBe(false);
    expect(isTailscaleIp("100.128.0.1")).toBe(false);
    expect(isTailscaleIp("192.168.1.10")).toBe(false);
    expect(isTailscaleIp("127.0.0.1")).toBe(false);

    expect(isLoopbackIp("127.0.0.1")).toBe(true);
    expect(isLoopbackIp("::1")).toBe(true);
    expect(isLoopbackIp("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackIp("100.64.0.1")).toBe(false);
  });
});

describe("PairingCodeManager", () => {
  it("normalizes whitespace/dashes and consumes codes once", () => {
    let now = 1_000_000;
    const manager = new PairingCodeManager({ now: () => now, ttlMs: 60_000 });
    const issued = manager.start("mac-a.ts.net", 42426);
    expect(issued.code).toMatch(/^\d{6}$/);

    const formatted = `${issued.code.slice(0, 3)}-${issued.code.slice(3)}`;
    expect(manager.consume(formatted)).toEqual({ ok: true });
    expect(manager.current()).toBeNull();
    expect(manager.consume(issued.code).ok).toBe(false);
  });

  it("expires codes and locks out after 5 wrong attempts", () => {
    let now = 1_000_000;
    const manager = new PairingCodeManager({
      now: () => now,
      ttlMs: 10_000,
      maxAttempts: 5,
    });
    const issued = manager.start("mac-a.ts.net", 42426);
    now += 10_001;
    expect(manager.current()).toBeNull();
    expect(manager.consume(issued.code).ok).toBe(false);

    const second = manager.start("mac-a.ts.net", 42426);
    const wrong = second.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i += 1) {
      expect(manager.consume(wrong).ok).toBe(false);
      expect(manager.current()).not.toBeNull();
    }
    const fifth = manager.consume(wrong);
    expect(fifth.ok).toBe(false);
    expect(manager.current()).toBeNull();
  });
});

describe("PeerStore", () => {
  it("persists peers atomically, verifies tokens, and tracks forgotten peers", () => {
    const dir = makeTempDir("anvil-peer-store-");
    const file = path.join(dir, "peers.json");
    const macId = randomUUID().toLowerCase();
    const token = mintPeerToken();

    const store = new PeerStore(file);
    store.add(
      {
        macId,
        name: "Mac Studio",
        host: "studio.ts.net:42426",
        protocol: PEER_PROTOCOL,
      },
      token,
    );

    const reloaded = new PeerStore(file);
    expect(reloaded.size()).toBe(1);
    expect(reloaded.verify(token)?.macId).toBe(macId);
    expect(reloaded.verify(mintPeerToken())).toBeNull();

    expect(reloaded.forget(macId, true)).toBe(true);
    expect(reloaded.size()).toBe(0);
    expect(reloaded.isForgotten(macId)).toBe(true);

    const afterForget = new PeerStore(file);
    expect(afterForget.size()).toBe(0);
    expect(afterForget.isForgotten(macId)).toBe(true);
  });
});

describe("AnvilPeering end-to-end", () => {
  it("pairs two peers over loopback, connects via WS peer_ping, and unpairs cleanly", async () => {
    const dirA = makeTempDir("anvil-peer-a-");
    const dirB = makeTempDir("anvil-peer-b-");
    const idA = randomUUID().toLowerCase();
    const idB = randomUUID().toLowerCase();
    const secretsA = createMemorySecrets();
    const secretsB = createMemorySecrets();
    const awakeA = fakeAwakeGuard();
    const awakeB = fakeAwakeGuard();

    const makeTs = (ip: string, dnsName: string) =>
      new TailscaleService({
        bin: "/fake/tailscale",
        exec: async () =>
          JSON.stringify({
            BackendState: "Running",
            Self: { DNSName: `${dnsName}.`, TailscaleIPs: [ip] },
            Peer: {},
          }),
      });

    const peerA = new AnvilPeering({
      dataDir: dirA,
      deviceId: () => idA,
      getSecrets: async () => secretsA,
      peerPort: 0,
      bindHost: "127.0.0.1",
      allowLoopback: true,
      tailscale: makeTs("100.64.0.1", "mac-a.ts.net"),
      macNameFn: () => "Mac A",
      awakeGuard: awakeA.guard,
      baseBackoffMs: 50,
    });

    const peerB = new AnvilPeering({
      dataDir: dirB,
      deviceId: () => idB,
      getSecrets: async () => secretsB,
      peerPort: 0,
      bindHost: "127.0.0.1",
      allowLoopback: true,
      tailscale: makeTs("100.64.0.2", "mac-b.ts.net"),
      macNameFn: () => "Mac B",
      awakeGuard: awakeB.guard,
      baseBackoffMs: 50,
    });

    try {
      const codeInfo = await peerA.startPairing();
      expect(peerA.peerServer.isListening()).toBe(true);
      expect(codeInfo.port).toBeGreaterThan(0);

      const joined = await peerB.joinPeer({
        host: `${codeInfo.host}:${codeInfo.port}`,
        code: codeInfo.code,
      });
      expect(joined.macId).toBe(idA);
      expect(joined.name).toBe("Mac A");

      await waitFor(
        () => peerA.links.isReachable(idB) && peerB.links.isReachable(idA),
      );

      expect(awakeA.held()).toBe(true);
      expect(awakeB.held()).toBe(true);

      const statusA = await peerA.status();
      const statusB = await peerB.status();
      expect(statusA.peers).toHaveLength(1);
      expect(statusA.peers[0].reachable).toBe(true);
      expect(statusB.peers).toHaveLength(1);
      expect(statusB.peers[0].reachable).toBe(true);

      const unpaired = await peerB.unpair(idA);
      expect(unpaired).toBe(true);

      await waitFor(() => peerA.peerStore.size() === 0);
      expect(peerB.peerStore.size()).toBe(0);
      expect(peerA.peerServer.isListening()).toBe(false);
      expect(peerB.peerServer.isListening()).toBe(false);
      expect(awakeA.held()).toBe(false);
      expect(awakeB.held()).toBe(false);
    } finally {
      await peerA.close();
      await peerB.close();
    }
  });

  it("exposes /api/peers/* endpoints via createAnvilServer", async () => {
    const dataDir = makeTempDir("anvil-server-peers-");
    const secrets = createMemorySecrets();
    const awake = fakeAwakeGuard();
    const server = createAnvilServer({
      dataDir,
      secrets,
      peeringOptions: {
        peerPort: 0,
        bindHost: "127.0.0.1",
        allowLoopback: true,
        awakeGuard: awake.guard,
        macNameFn: () => "Test Mac",
        tailscale: new TailscaleService({
          bin: "/fake/tailscale",
          exec: async () =>
            JSON.stringify({
              BackendState: "Running",
              Self: {
                DNSName: "test-mac.ts.net.",
                TailscaleIPs: ["100.64.5.6"],
              },
              Peer: {},
            }),
        }),
      },
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Expected TCP server address");
      }
      const base = `http://127.0.0.1:${addr.port}`;

      const statusRes = await fetch(`${base}/api/peers/status`);
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as PeersStatusResponse;
      expect(status.tailscale.running).toBe(true);
      expect(status.tailscale.ip).toBe("100.64.5.6");
      expect(status.peers).toEqual([]);
      expect(status.activeCode).toBeNull();

      const startRes = await fetch(`${base}/api/peers/pair/start`, {
        method: "POST",
      });
      expect(startRes.status).toBe(200);
      const startBody = (await startRes.json()) as {
        code: { code: string; port: number };
      };
      expect(startBody.code.code).toMatch(/^\d{6}$/);
      expect(startBody.code.port).toBeGreaterThan(0);

      const cancelRes = await fetch(`${base}/api/peers/pair/cancel`, {
        method: "POST",
      });
      expect(cancelRes.status).toBe(200);

      const afterRes = await fetch(`${base}/api/peers/status`);
      const after = (await afterRes.json()) as PeersStatusResponse;
      expect(after.activeCode).toBeNull();
      expect(after.listening).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
