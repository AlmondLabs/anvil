import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { TailnetDevice, TailscaleStatus } from "../shared/types.ts";

export type TailscaleExec = (
  bin: string,
  args: string[],
  timeoutMs?: number,
) => Promise<string>;

export interface TailscaleServiceOptions {
  bin?: string | null;
  exec?: TailscaleExec;
  ttlMs?: number;
  env?: NodeJS.ProcessEnv;
  existsFn?: (filePath: string) => boolean;
}

export interface ParsedTailscaleStatus {
  running: boolean;
  ip: string | null;
  dnsName: string | null;
  devices: TailnetDevice[];
}

const STATUS_TIMEOUT_MS = 3_000;
const DEFAULT_TTL_MS = 10_000;
const MAX_ERROR_LEN = 400;

export function findTailscale(
  env: NodeJS.ProcessEnv = process.env,
  existsFn: (filePath: string) => boolean = fs.existsSync,
): string | null {
  const candidates: string[] = [];
  if (env.ANVIL_TAILSCALE_BIN) candidates.push(env.ANVIL_TAILSCALE_BIN);
  candidates.push(
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
  );
  if (env.PATH) {
    for (const dir of env.PATH.split(path.delimiter)) {
      if (dir) candidates.push(path.join(dir, "tailscale"));
    }
  }
  for (const candidate of candidates) {
    if (existsFn(candidate)) return candidate;
  }
  return null;
}

function normalizeDnsName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/\.$/, "").toLowerCase();
  return cleaned || null;
}

function firstIpv4(ips: unknown): string | null {
  if (!Array.isArray(ips)) return null;
  for (const entry of ips) {
    if (typeof entry === "string" && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(entry.trim())) {
      return entry.trim();
    }
  }
  return null;
}

function stripIpv4Mapped(address: string): string {
  const trimmed = address.trim().toLowerCase();
  return trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
}

export function isTailscaleIp(address: string): boolean {
  const cleaned = stripIpv4Mapped(address);
  // Tailscale IPv4 CGNAT range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  const v4 = cleaned.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
  }
  // Tailscale IPv6 ULA prefix: fd7a:115c:a1e0::/48
  return cleaned.startsWith("fd7a:115c:a1e0:");
}

export function isLoopbackIp(address: string): boolean {
  const cleaned = stripIpv4Mapped(address);
  return cleaned === "127.0.0.1" || cleaned === "::1";
}

export function parseTailscaleStatus(json: string): ParsedTailscaleStatus {
  const empty: ParsedTailscaleStatus = {
    running: false,
    ip: null,
    dnsName: null,
    devices: [],
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object") return empty;
  const root = parsed as {
    BackendState?: unknown;
    Self?: { TailscaleIPs?: unknown; DNSName?: unknown } | null;
    Peer?: Record<string, unknown> | null;
  };
  const self = root.Self && typeof root.Self === "object" ? root.Self : null;
  const devices: TailnetDevice[] = [];
  if (root.Peer && typeof root.Peer === "object") {
    for (const rawPeer of Object.values(root.Peer)) {
      if (!rawPeer || typeof rawPeer !== "object") continue;
      const peer = rawPeer as {
        HostName?: unknown;
        DNSName?: unknown;
        TailscaleIPs?: unknown;
        OS?: unknown;
        Online?: unknown;
      };
      const address = normalizeDnsName(peer.DNSName);
      if (!address) continue;
      const name =
        typeof peer.HostName === "string" && peer.HostName.trim()
          ? peer.HostName.trim()
          : address.split(".")[0];
      devices.push({
        name,
        address,
        ip: firstIpv4(peer.TailscaleIPs),
        os: typeof peer.OS === "string" ? peer.OS : "",
        online: peer.Online === true,
      });
    }
  }
  devices.sort(
    (a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name),
  );
  return {
    running: root.BackendState === "Running",
    ip: firstIpv4(self?.TailscaleIPs),
    dnsName: normalizeDnsName(self?.DNSName),
    devices,
  };
}

function defaultExec(
  bin: string,
  args: string[],
  timeoutMs = STATUS_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: process.env },
      (err, stdout, stderr) => {
        if (err) {
          const detail = `${stderr}\n${stdout}`.trim();
          reject(new Error(detail || err.message));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function clipError(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err))
    .replace(/\s+/g, " ")
    .trim();
  return msg.length > MAX_ERROR_LEN ? `${msg.slice(0, MAX_ERROR_LEN - 1)}…` : msg;
}

export class TailscaleService {
  private readonly exec: TailscaleExec;
  private readonly ttlMs: number;
  private readonly givenBin: string | null | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly existsFn: (filePath: string) => boolean;
  private bin: string | null;
  private last: TailscaleStatus | null = null;
  private lastAt = 0;
  private inflight: Promise<TailscaleStatus> | null = null;

  constructor(options: TailscaleServiceOptions = {}) {
    this.exec = options.exec ?? defaultExec;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.givenBin = options.bin;
    this.env = options.env ?? process.env;
    this.existsFn = options.existsFn ?? fs.existsSync;
    this.bin =
      options.bin === undefined
        ? findTailscale(this.env, this.existsFn)
        : options.bin;
  }

  invalidate(): void {
    this.last = null;
    this.lastAt = 0;
  }

  async status(force = false): Promise<TailscaleStatus> {
    if (!force && this.last && Date.now() - this.lastAt < this.ttlMs) {
      return this.last;
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.readStatus().then((next) => {
      this.last = next;
      this.lastAt = Date.now();
      this.inflight = null;
      return next;
    });
    return this.inflight;
  }

  private async readStatus(): Promise<TailscaleStatus> {
    if (!this.bin && this.givenBin === undefined) {
      this.bin = findTailscale(this.env, this.existsFn);
    }
    if (!this.bin) {
      return {
        installed: false,
        running: false,
        ip: null,
        dnsName: null,
        devices: [],
        error: null,
      };
    }
    try {
      const stdout = await this.exec(this.bin, ["status", "--json"], STATUS_TIMEOUT_MS);
      const parsed = parseTailscaleStatus(stdout);
      return {
        installed: true,
        running: parsed.running,
        ip: parsed.ip,
        dnsName: parsed.dnsName,
        devices: parsed.devices,
        error: null,
      };
    } catch (err) {
      return {
        installed: true,
        running: false,
        ip: null,
        dnsName: null,
        devices: [],
        error: clipError(err),
      };
    }
  }
}
