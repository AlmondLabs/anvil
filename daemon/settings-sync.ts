import fs from "node:fs";
import path from "node:path";
import type {
  McpServerConfig,
  VoiceProfile,
  WorkspaceSettings,
} from "../shared/types.ts";
import { getSettings, saveSettings } from "./storage.ts";

export interface Stamp {
  updatedAt: string;
  updatedBy: string;
}

export interface StampedValue<T> extends Stamp {
  value: T;
}

export interface StampedHttpMcpEntry extends Stamp {
  deleted?: boolean;
  config?: McpServerConfig;
}

/**
 * Shared workspace settings snapshot exchanged between paired Macs.
 * Model slots (`inlineModel`, `editorialModel`, `activeProvider`),
 * `providerConfigs`, `customEndpoints`, local MLX settings, `stdio` MCP
 * servers, and Keychain secrets are explicitly EXCLUDED so each Mac keeps its
 * own local inference & credential configuration.
 */
export interface SharedSettingsSnapshot {
  coreTabPrompt: StampedValue<string>;
  voiceProfile: StampedValue<VoiceProfile>;
  httpMcpServers: Record<string, StampedHttpMcpEntry>;
}

function metadataPath(dataDir: string): string {
  return path.join(dataDir, "settings-sync.json");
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

function stripMcpSecrets(server: McpServerConfig): McpServerConfig {
  return {
    ...server,
    bearerToken: "",
  };
}

function normalizeHttpMcpMap(
  servers: McpServerConfig[],
): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const s of servers) {
    if (s.transport !== "http") continue;
    out[s.id] = stripMcpSecrets(s);
  }
  return out;
}

function isNewer(candidate: Stamp, current: Stamp | undefined): boolean {
  if (!current) return true;
  if (candidate.updatedAt !== current.updatedAt) {
    return candidate.updatedAt.localeCompare(current.updatedAt) > 0;
  }
  return candidate.updatedBy.localeCompare(current.updatedBy) > 0;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export class SettingsSync {
  private readonly dataDir: string;
  private readonly deviceId: () => string;
  private readonly now: () => string;

  constructor(options: {
    dataDir: string;
    deviceId: () => string;
    now?: () => string;
  }) {
    this.dataDir = options.dataDir;
    this.deviceId = options.deviceId;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private readMeta(): SharedSettingsSnapshot | null {
    const filePath = metadataPath(this.dataDir);
    if (!fs.existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(
        fs.readFileSync(filePath, "utf8"),
      ) as Partial<SharedSettingsSnapshot>;
      if (!parsed || typeof parsed !== "object") return null;
      if (!parsed.coreTabPrompt || !parsed.voiceProfile || !parsed.httpMcpServers) {
        return null;
      }
      return parsed as SharedSettingsSnapshot;
    } catch {
      return null;
    }
  }

  private buildInitial(settings: WorkspaceSettings): SharedSettingsSnapshot {
    const stamp: Stamp = {
      updatedAt: "1970-01-01T00:00:00.000Z",
      updatedBy: this.deviceId().toLowerCase(),
    };
    const httpMcpServers: Record<string, StampedHttpMcpEntry> = {};
    for (const [id, cfg] of Object.entries(
      normalizeHttpMcpMap(settings.mcpServers),
    )) {
      httpMcpServers[id] = { ...stamp, config: cfg };
    }
    return {
      coreTabPrompt: { value: settings.coreTabPrompt, ...stamp },
      voiceProfile: { value: structuredClone(settings.voiceProfile), ...stamp },
      httpMcpServers,
    };
  }

  snapshot(): SharedSettingsSnapshot {
    const existing = this.readMeta();
    if (existing) return structuredClone(existing);
    const initial = this.buildInitial(getSettings(this.dataDir));
    writeJsonAtomic(metadataPath(this.dataDir), initial);
    return structuredClone(initial);
  }

  recordLocalUpdate(
    prev: WorkspaceSettings,
    next: WorkspaceSettings,
  ): boolean {
    const meta = this.snapshot();
    const stamp: Stamp = {
      updatedAt: this.now(),
      updatedBy: this.deviceId().toLowerCase(),
    };
    let changed = false;

    if (prev.coreTabPrompt !== next.coreTabPrompt) {
      meta.coreTabPrompt = { value: next.coreTabPrompt, ...stamp };
      changed = true;
    }

    if (!jsonEqual(prev.voiceProfile, next.voiceProfile)) {
      meta.voiceProfile = {
        value: structuredClone(next.voiceProfile),
        ...stamp,
      };
      changed = true;
    }

    const prevHttp = normalizeHttpMcpMap(prev.mcpServers);
    const nextHttp = normalizeHttpMcpMap(next.mcpServers);
    const allIds = new Set([...Object.keys(prevHttp), ...Object.keys(nextHttp)]);

    for (const id of allIds) {
      const pCfg = prevHttp[id];
      const nCfg = nextHttp[id];
      if (!pCfg && nCfg) {
        meta.httpMcpServers[id] = { config: nCfg, ...stamp };
        changed = true;
      } else if (pCfg && !nCfg) {
        meta.httpMcpServers[id] = { deleted: true, ...stamp };
        changed = true;
      } else if (pCfg && nCfg && !jsonEqual(pCfg, nCfg)) {
        meta.httpMcpServers[id] = { config: nCfg, ...stamp };
        changed = true;
      }
    }

    if (changed) {
      writeJsonAtomic(metadataPath(this.dataDir), meta);
    }
    return changed;
  }

  hasNewerThan(remote: SharedSettingsSnapshot): boolean {
    const local = this.snapshot();
    if (isNewer(local.coreTabPrompt, remote.coreTabPrompt)) return true;
    if (isNewer(local.voiceProfile, remote.voiceProfile)) return true;
    for (const [id, entry] of Object.entries(local.httpMcpServers)) {
      if (isNewer(entry, remote.httpMcpServers[id])) return true;
    }
    return false;
  }

  mergeRemote(remote: SharedSettingsSnapshot): {
    changed: boolean;
    mcpServersChanged: boolean;
    localHasNewer: boolean;
    settings: WorkspaceSettings;
  } {
    const localMeta = this.snapshot();
    const localDisk = getSettings(this.dataDir);
    let changed = false;
    let mcpServersChanged = false;
    let localHasNewer = false;

    const patch: Partial<WorkspaceSettings> = {};

    if (isNewer(remote.coreTabPrompt, localMeta.coreTabPrompt)) {
      localMeta.coreTabPrompt = structuredClone(remote.coreTabPrompt);
      patch.coreTabPrompt = remote.coreTabPrompt.value;
      changed = true;
    } else if (isNewer(localMeta.coreTabPrompt, remote.coreTabPrompt)) {
      localHasNewer = true;
    }

    if (isNewer(remote.voiceProfile, localMeta.voiceProfile)) {
      localMeta.voiceProfile = structuredClone(remote.voiceProfile);
      patch.voiceProfile = structuredClone(remote.voiceProfile.value);
      changed = true;
    } else if (isNewer(localMeta.voiceProfile, remote.voiceProfile)) {
      localHasNewer = true;
    }

    // Preserve local stdio servers and any existing bearerTokens on disk.
    const existingById = new Map(localDisk.mcpServers.map((s) => [s.id, s]));
    const nextServers = localDisk.mcpServers.map((s) => structuredClone(s));

    const allMcpIds = new Set([
      ...Object.keys(localMeta.httpMcpServers),
      ...Object.keys(remote.httpMcpServers ?? {}),
    ]);
    for (const id of allMcpIds) {
      const localEntry = localMeta.httpMcpServers[id];
      const remoteEntry = remote.httpMcpServers?.[id];
      if (!remoteEntry) {
        if (localEntry) localHasNewer = true;
        continue;
      }
      if (isNewer(remoteEntry, localEntry)) {
        localMeta.httpMcpServers[id] = structuredClone(remoteEntry);
        const existingIdx = nextServers.findIndex((s) => s.id === id);
        if (remoteEntry.deleted) {
          if (existingIdx !== -1 && nextServers[existingIdx].transport === "http") {
            nextServers.splice(existingIdx, 1);
            mcpServersChanged = true;
            changed = true;
          }
        } else if (remoteEntry.config && remoteEntry.config.transport === "http") {
          const preservedToken = existingById.get(id)?.bearerToken ?? "";
          const mergedServer: McpServerConfig = {
            ...remoteEntry.config,
            bearerToken: preservedToken,
          };
          if (existingIdx !== -1) {
            nextServers[existingIdx] = mergedServer;
          } else {
            nextServers.push(mergedServer);
          }
          mcpServersChanged = true;
          changed = true;
        }
      } else if (localEntry && isNewer(localEntry, remoteEntry)) {
        localHasNewer = true;
      }
    }

    if (mcpServersChanged) {
      patch.mcpServers = nextServers;
    }

    if (changed) {
      writeJsonAtomic(metadataPath(this.dataDir), localMeta);
      const saved = saveSettings(this.dataDir, patch);
      return { changed: true, mcpServersChanged, localHasNewer, settings: saved };
    }

    return {
      changed: false,
      mcpServersChanged: false,
      localHasNewer,
      settings: localDisk,
    };
  }
}
