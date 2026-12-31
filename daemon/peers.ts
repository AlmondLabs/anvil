import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  PairingCodeInfo,
  PeerHello,
  PeerSummary,
} from "../shared/types.ts";
import type { SecretBackend } from "./secrets.ts";

export const PEER_PROTOCOL = 1;
export const DEFAULT_PEER_PORT = 42426;

const MAC_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PEER_TOKEN_RE = /^[0-9a-f]{64}$/i;
const SEEN_WRITE_INTERVAL_MS = 60_000;
const PAIRING_TTL_MS = 5 * 60_000;
const MAX_PAIRING_ATTEMPTS = 5;

export interface PeerRecord extends PeerHello {
  tokenHash: string;
  pairedAt: string;
  lastSeenAt: string;
}

export function mintPeerToken(): string {
  return randomBytes(32).toString("hex");
}

export function isPeerToken(value: unknown): value is string {
  return typeof value === "string" && PEER_TOKEN_RE.test(value);
}

export function hashPeerToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function hashesEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), "utf8");
  const bufB = Buffer.from(b.toLowerCase(), "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function peerBaseUrl(host: string): string | null {
  const trimmed = host.trim();
  if (!trimmed || /[\s/?#@]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    return null;
  }
  if (!parsed.hostname || !parsed.port) return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
    return null;
  }
  return `http://${parsed.hostname}:${port}`;
}

export function normalizePeerHost(host: string): string | null {
  const base = peerBaseUrl(host);
  if (!base) return null;
  return base.slice("http://".length);
}

export function parsePeerHello(value: unknown): PeerHello | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.macId !== "string" || !MAC_ID_RE.test(raw.macId)) return null;
  if (typeof raw.name !== "string" || !raw.name.trim()) return null;
  if (typeof raw.host !== "string") return null;
  const host = normalizePeerHost(raw.host);
  if (!host || host.length > 255) return null;
  if (typeof raw.protocol !== "number" || !Number.isInteger(raw.protocol)) return null;
  return {
    macId: raw.macId.toLowerCase(),
    name: raw.name.trim().slice(0, 64),
    host,
    protocol: raw.protocol,
  };
}

export function macName(): string {
  try {
    const out = execFileSync("/usr/sbin/scutil", ["--get", "ComputerName"], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) return out.slice(0, 64);
  } catch {
    // Fall back to hostname below.
  }
  try {
    const host = os.hostname().replace(/\.local$/i, "").trim();
    if (host) return host.slice(0, 64);
  } catch {
    // Fall back to generic label.
  }
  return "This Mac";
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath: string): unknown {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  } catch {
    return null;
  }
}

export type PairingConsumeResult =
  | { ok: true }
  | { ok: false; error: string };

interface ActivePairingCode {
  code: string;
  expiresAtMs: number;
  host: string;
  port: number;
  failedAttempts: number;
}

export class PairingCodeManager {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxAttempts: number;
  private active: ActivePairingCode | null = null;

  constructor(options?: {
    now?: () => number;
    ttlMs?: number;
    maxAttempts?: number;
  }) {
    this.now = options?.now ?? Date.now;
    this.ttlMs = options?.ttlMs ?? PAIRING_TTL_MS;
    this.maxAttempts = options?.maxAttempts ?? MAX_PAIRING_ATTEMPTS;
  }

  start(host: string, port: number): PairingCodeInfo {
    const code = String(randomInt(100_000, 1_000_000));
    const expiresAtMs = this.now() + this.ttlMs;
    this.active = {
      code,
      expiresAtMs,
      host,
      port,
      failedAttempts: 0,
    };
    return this.toInfo(this.active);
  }

  current(): PairingCodeInfo | null {
    if (!this.active) return null;
    if (this.now() >= this.active.expiresAtMs) {
      this.active = null;
      return null;
    }
    return this.toInfo(this.active);
  }

  cancel(): void {
    this.active = null;
  }

  consume(rawCode: unknown): PairingConsumeResult {
    if (!this.active) {
      return { ok: false, error: "No active pairing code on this Mac." };
    }
    if (this.now() >= this.active.expiresAtMs) {
      this.active = null;
      return { ok: false, error: "Pairing code expired. Generate a new code." };
    }
    const normalized =
      typeof rawCode === "string" ? rawCode.replace(/[\s-]+/g, "") : "";
    if (!/^\d{6}$/.test(normalized) || !hashesEqual(normalized, this.active.code)) {
      this.active.failedAttempts += 1;
      if (this.active.failedAttempts >= this.maxAttempts) {
        this.active = null;
        return {
          ok: false,
          error: "Too many incorrect pairing codes. Generate a new code.",
        };
      }
      return { ok: false, error: "Incorrect pairing code." };
    }
    this.active = null;
    return { ok: true };
  }

  private toInfo(entry: ActivePairingCode): PairingCodeInfo {
    return {
      code: entry.code,
      expiresAt: new Date(entry.expiresAtMs).toISOString(),
      host: entry.host,
      port: entry.port,
    };
  }
}

export class PeerStore {
  private readonly filePath: string;
  private readonly forgottenPath: string;
  private readonly now: () => number;
  private peers: PeerRecord[] = [];
  private forgotten = new Set<string>();

  constructor(filePath: string, options?: { now?: () => number }) {
    this.filePath = filePath;
    this.forgottenPath = filePath.replace(/\.json$/, "") + "-forgotten.json";
    this.now = options?.now ?? Date.now;

    const rawForgotten = readJsonSafe(this.forgottenPath);
    if (Array.isArray(rawForgotten)) {
      for (const item of rawForgotten) {
        if (typeof item === "string" && item.trim()) {
          this.forgotten.add(item.toLowerCase());
        }
      }
    }

    const rawPeers = readJsonSafe(this.filePath);
    if (Array.isArray(rawPeers)) {
      const loaded: PeerRecord[] = [];
      for (const item of rawPeers) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Partial<PeerRecord>;
        const hello = parsePeerHello(rec);
        if (
          hello &&
          isPeerToken(rec.tokenHash) &&
          typeof rec.pairedAt === "string" &&
          typeof rec.lastSeenAt === "string"
        ) {
          loaded.push({
            ...hello,
            tokenHash: rec.tokenHash.toLowerCase(),
            pairedAt: rec.pairedAt,
            lastSeenAt: rec.lastSeenAt,
          });
        }
      }
      this.peers = loaded;
    }
  }

  add(hello: PeerHello, inboundToken: string): PeerRecord {
    const at = new Date(this.now()).toISOString();
    const record: PeerRecord = {
      ...hello,
      macId: hello.macId.toLowerCase(),
      tokenHash: hashPeerToken(inboundToken),
      pairedAt: at,
      lastSeenAt: at,
    };
    this.peers = [
      ...this.peers.filter((p) => p.macId !== record.macId),
      record,
    ];
    this.persist();
    if (this.forgotten.delete(record.macId)) {
      this.persistForgotten();
    }
    return record;
  }

  verify(token: string): PeerRecord | null {
    if (!isPeerToken(token)) return null;
    const candidateHash = hashPeerToken(token);
    const peer = this.peers.find((p) => hashesEqual(p.tokenHash, candidateHash));
    if (!peer) return null;
    this.touch(peer);
    return peer;
  }

  heard(hello: PeerHello): void {
    const peer = this.get(hello.macId);
    if (!peer) return;
    peer.name = hello.name;
    peer.host = hello.host;
    peer.protocol = hello.protocol;
    peer.lastSeenAt = new Date(this.now()).toISOString();
    this.persist();
  }

  forget(macId: string, onPurpose = false): boolean {
    const key = macId.toLowerCase();
    if (onPurpose && !this.forgotten.has(key)) {
      this.forgotten.add(key);
      this.persistForgotten();
    }
    const before = this.peers.length;
    this.peers = this.peers.filter((p) => p.macId !== key);
    if (this.peers.length === before) return false;
    this.persist();
    return true;
  }

  isForgotten(macId: string): boolean {
    return this.forgotten.has(macId.toLowerCase());
  }

  get(macId: string): PeerRecord | null {
    const key = macId.toLowerCase();
    return this.peers.find((p) => p.macId === key) ?? null;
  }

  all(): PeerRecord[] {
    return this.peers.map((p) => ({ ...p }));
  }

  size(): number {
    return this.peers.length;
  }

  list(isReachable: (macId: string) => boolean = () => false): PeerSummary[] {
    return this.peers.map((p) => ({
      macId: p.macId,
      name: p.name,
      host: p.host,
      pairedAt: p.pairedAt,
      lastSeenAt: p.lastSeenAt,
      outdated: p.protocol !== PEER_PROTOCOL,
      reachable: isReachable(p.macId),
    }));
  }

  private touch(peer: PeerRecord): void {
    const nowMs = this.now();
    const prevMs = Date.parse(peer.lastSeenAt);
    if (Number.isFinite(prevMs) && nowMs - prevMs < SEEN_WRITE_INTERVAL_MS) {
      return;
    }
    peer.lastSeenAt = new Date(nowMs).toISOString();
    this.persist();
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.peers);
  }

  private persistForgotten(): void {
    writeJsonAtomic(this.forgottenPath, Array.from(this.forgotten));
  }
}

export class PeerKeys {
  private readonly secrets: SecretBackend;

  constructor(secrets: SecretBackend) {
    this.secrets = secrets;
  }

  private account(macId: string): string {
    return `peer:${macId.toLowerCase()}`;
  }

  async get(macId: string): Promise<string | null> {
    const raw = await this.secrets.get(this.account(macId));
    return isPeerToken(raw) ? raw : null;
  }

  async set(macId: string, token: string): Promise<void> {
    await this.secrets.set(this.account(macId), token);
  }

  async delete(macId: string): Promise<void> {
    try {
      await this.secrets.delete(this.account(macId));
    } catch {
      // Best-effort cleanup.
    }
  }
}
