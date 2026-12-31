import fs from "node:fs";
import path from "node:path";
import type { MovedChatPayload } from "../shared/types.ts";
import type { ChatHarnessManager } from "./chat-store.ts";
import {
  readChatThreadMeta,
  resolveProjectChatDir,
  writeChatThreadMeta,
} from "./storage.ts";

export interface OutgoingMoveHold {
  projectId: string;
  threadId: string;
  targetMacId: string;
  startedAt: string;
}

type HoldsMap = Record<string, OutgoingMoveHold>;

function holdsFilePath(dataDir: string): string {
  return path.join(dataDir, "chat-moves.json");
}

function threadKey(projectId: string, threadId: string): string {
  return `${projectId}:${threadId}`;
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
 * Durable coordinator for outgoing chat moves (`chat-moves.json`, mirroring
 * Loki's Plan 096 hold semantics). A thread held for move rejects local writes
 * until the destination Mac acknowledges import or `settleHolds()` confirms
 * whether the destination received it after reconnect.
 */
export class ChatMoveCoordinator {
  private readonly filePath: string;
  private holds: HoldsMap = {};

  constructor(dataDir: string) {
    this.filePath = holdsFilePath(dataDir);
    if (fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(this.filePath, "utf8"),
        ) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          this.holds = parsed as HoldsMap;
        }
      } catch {
        this.holds = {};
      }
    }
  }

  isHeld(projectId: string, threadId: string): boolean {
    return threadKey(projectId, threadId) in this.holds;
  }

  getHold(projectId: string, threadId: string): OutgoingMoveHold | null {
    return this.holds[threadKey(projectId, threadId)] ?? null;
  }

  async beginExport(
    dataDir: string,
    harnessManager: ChatHarnessManager,
    projectId: string,
    threadId: string,
    targetMacId: string,
  ): Promise<
    | { ok: true; payload: MovedChatPayload }
    | { ok: false; status: number; error: string }
  > {
    const key = threadKey(projectId, threadId);
    const target = targetMacId.toLowerCase();
    const existingHold = this.holds[key];
    if (existingHold && existingHold.targetMacId !== target) {
      return {
        ok: false,
        status: 409,
        error: "This chat is already being moved to another Mac.",
      };
    }
    if (harnessManager.isBusy(key)) {
      return {
        ok: false,
        status: 409,
        error: "This chat is currently generating a reply. Try again when it finishes.",
      };
    }

    this.holds[key] = {
      projectId,
      threadId,
      targetMacId: target,
      startedAt: new Date().toISOString(),
    };
    this.persist();

    const payload = await harnessManager.exportChat(dataDir, projectId, threadId);
    if (!payload) {
      delete this.holds[key];
      this.persist();
      return { ok: false, status: 404, error: "Chat thread not found." };
    }
    return { ok: true, payload };
  }

  async completeExport(
    dataDir: string,
    harnessManager: ChatHarnessManager,
    projectId: string,
    threadId: string,
    targetMacId: string,
  ): Promise<void> {
    const key = threadKey(projectId, threadId);
    const target = targetMacId.toLowerCase();
    await harnessManager.closePost(key);
    const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
    const meta = readChatThreadMeta(threadDir);
    if (meta) {
      writeChatThreadMeta(threadDir, {
        ...meta,
        hidden: true,
        movedTo: target,
      });
    }
    if (key in this.holds) {
      delete this.holds[key];
      this.persist();
    }
  }

  cancelHold(projectId: string, threadId: string): void {
    const key = threadKey(projectId, threadId);
    if (!(key in this.holds)) return;
    delete this.holds[key];
    this.persist();
  }

  async settleHolds(
    dataDir: string,
    harnessManager: ChatHarnessManager,
    targetMacId: string,
    checkPeerOwns: (
      projectId: string,
      threadId: string,
    ) => Promise<"owned" | "absent" | "unreachable">,
  ): Promise<number> {
    const target = targetMacId.toLowerCase();
    const matching = Object.values(this.holds).filter(
      (h) => h.targetMacId === target,
    );
    let settled = 0;
    for (const hold of matching) {
      const outcome = await checkPeerOwns(hold.projectId, hold.threadId);
      if (outcome === "owned") {
        await this.completeExport(
          dataDir,
          harnessManager,
          hold.projectId,
          hold.threadId,
          target,
        );
        settled += 1;
      } else if (outcome === "absent") {
        this.cancelHold(hold.projectId, hold.threadId);
        settled += 1;
      }
      // If "unreachable", keep hold intact for the next reconnect.
    }
    return settled;
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.holds);
  }
}
