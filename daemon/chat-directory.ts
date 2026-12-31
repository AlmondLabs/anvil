import fs from "node:fs";
import path from "node:path";
import type { ChatThreadMeta } from "../shared/types.ts";
import {
  listProjectChatThreads,
  readChatThreadMeta,
  resolveProjectChatDir,
} from "./storage.ts";

interface RemotePeerChats {
  macName: string;
  threads: ChatThreadMeta[];
}

type RemoteChatsMap = Record<string, RemotePeerChats>;

export type ChatOwnerInfo =
  | { kind: "local" }
  | {
      kind: "remote";
      macId: string;
      macName: string;
      reachable: boolean;
      meta?: ChatThreadMeta;
    }
  | { kind: "none" };

function directoryFilePath(dataDir: string): string {
  return path.join(dataDir, "remote-chats.json");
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

/**
 * Persists lightweight metadata ONLY (never message transcripts) about chat
 * threads living on paired Macs so offline peers' threads still appear in the
 * project picker as "On <Mac> (offline)".
 */
export class ChatDirectory {
  private readonly filePath: string;
  private remoteByMac: RemoteChatsMap = {};

  constructor(dataDir: string) {
    this.filePath = directoryFilePath(dataDir);
    if (fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(this.filePath, "utf8"),
        ) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          this.remoteByMac = parsed as RemoteChatsMap;
        }
      } catch {
        this.remoteByMac = {};
      }
    }
  }

  setPeerThreads(
    macId: string,
    macName: string,
    threads: ChatThreadMeta[],
  ): boolean {
    const key = macId.toLowerCase();
    const cleaned = threads
      .filter((t) => t && typeof t.id === "string" && typeof t.projectId === "string" && !t.hidden)
      .map((t) => ({
        ...t,
        homeMacId: key,
        homeMacName: macName,
        isRemote: true,
      }));
    const prev = this.remoteByMac[key];
    const next: RemotePeerChats = { macName, threads: cleaned };
    if (JSON.stringify(prev) === JSON.stringify(next)) {
      return false;
    }
    this.remoteByMac[key] = next;
    this.persist();
    return true;
  }

  clearPeer(macId: string): boolean {
    const key = macId.toLowerCase();
    if (!(key in this.remoteByMac)) return false;
    delete this.remoteByMac[key];
    this.persist();
    return true;
  }

  removeRemoteThread(projectId: string, threadId: string): boolean {
    let changed = false;
    for (const [macId, entry] of Object.entries(this.remoteByMac)) {
      const before = entry.threads.length;
      const filtered = entry.threads.filter(
        (t) => !(t.projectId === projectId && t.id === threadId),
      );
      if (filtered.length !== before) {
        this.remoteByMac[macId] = { ...entry, threads: filtered };
        changed = true;
      }
    }
    if (changed) this.persist();
    return changed;
  }

  ownerOf(
    dataDir: string,
    projectId: string,
    threadId: string,
    isReachable: (macId: string) => boolean,
    peerName: (macId: string) => string,
  ): ChatOwnerInfo {
    let localMeta: ChatThreadMeta | null = null;
    try {
      localMeta = readChatThreadMeta(
        resolveProjectChatDir(dataDir, projectId, threadId),
      );
    } catch {
      localMeta = null;
    }

    if (localMeta && !localMeta.hidden) {
      return { kind: "local" };
    }

    for (const [macId, entry] of Object.entries(this.remoteByMac)) {
      const match = entry.threads.find(
        (t) => t.projectId === projectId && t.id === threadId,
      );
      if (match) {
        return {
          kind: "remote",
          macId,
          macName: entry.macName || peerName(macId),
          reachable: isReachable(macId),
          meta: {
            ...match,
            homeMacId: macId,
            homeMacName: entry.macName || peerName(macId),
            reachable: isReachable(macId),
            isRemote: true,
          },
        };
      }
    }

    if (localMeta?.hidden && localMeta.movedTo) {
      const targetId = localMeta.movedTo.toLowerCase();
      return {
        kind: "remote",
        macId: targetId,
        macName: peerName(targetId),
        reachable: isReachable(targetId),
        meta: {
          ...localMeta,
          hidden: false,
          homeMacId: targetId,
          homeMacName: peerName(targetId),
          reachable: isReachable(targetId),
          isRemote: true,
        },
      };
    }

    return { kind: "none" };
  }

  mergedProjectThreads(
    dataDir: string,
    projectId: string,
    selfId: string,
    selfName: string,
    isReachable: (macId: string) => boolean,
  ): ChatThreadMeta[] {
    const selfKey = selfId.toLowerCase();
    const localThreads: ChatThreadMeta[] = listProjectChatThreads(
      dataDir,
      projectId,
    ).map((t) => ({
      ...t,
      homeMacId: selfKey,
      homeMacName: selfName,
      reachable: true,
      isRemote: false,
    }));

    const localIds = new Set(localThreads.map((t) => t.id));
    const remoteThreads: ChatThreadMeta[] = [];
    for (const [macId, entry] of Object.entries(this.remoteByMac)) {
      const online = isReachable(macId);
      for (const t of entry.threads) {
        if (t.projectId !== projectId || localIds.has(t.id)) continue;
        remoteThreads.push({
          ...t,
          homeMacId: macId,
          homeMacName: entry.macName,
          reachable: online,
          isRemote: true,
        });
      }
    }

    return [...localThreads, ...remoteThreads].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.remoteByMac);
  }
}
