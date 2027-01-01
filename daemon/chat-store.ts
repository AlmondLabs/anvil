import { Database, type Statement } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdir } from "node:fs/promises";
import path, { dirname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  validateSqliteSchemaPrefix,
  type SqliteDatabase,
  type SqliteExecutor,
  type SqliteValue,
} from "@earendil-works/chord/sqlite";
import { createModels, type Models } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineDoc,
  Harness,
  type Cursor,
  type EntryDraft,
  type EntryId,
  type EntryRecord,
  type Extension,
  type Registry,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type {
  AppliedResearchWrite,
  ChatAttachment,
  ChatMessage,
  ChatThreadBundle,
  ChatThreadMeta,
  ChatToolTrace,
  ExportedChatEntry,
  MovedChatPayload,
  ProjectBundle,
  ProposedEdit,
  ProposedPostCreation,
  ProposedResearchUpdate,
  ProposedToolCall,
  ResearchNote,
} from "../shared/types.ts";
import {
  deleteResearchNote,
  deriveChatTitleFromMessage,
  getProject,
  getResearchNote,
  projectChatSqlitePath,
  readChatMessages,
  readChatThreadMeta,
  resolveProjectChatDir,
  saveResearchNote,
  writeChatThreadMeta,
} from "./storage.ts";

export type AnvilChatUiDocValue = {
  [key: string]: JsonValue;
  messages: JsonValue[];
};

export const AnvilChatUiDoc = defineDoc<AnvilChatUiDocValue>({
  kind: "anvil.chat_ui",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ messages: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

function toStrictJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const IDLE_SWEEP_INTERVAL_MS = 60_000;

const DEFAULT_WAL_AUTO_CHECKPOINT_PAGES = 1_000;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const STATEMENT_CACHE_LIMIT = 256;

const ignore = () => {};

class SerialOperationQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  run<T>(operation: () => T): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation);
    try {
      return Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  runAsync<T>(operation: () => Promise<T>): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation);
    this.pending++;
    let releaseBarrier: () => void = () => {};
    this.tail = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let started: Promise<T>;
    try {
      started = operation();
    } catch (error) {
      started = Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    return started.finally(() => {
      this.pending--;
      releaseBarrier();
    });
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    this.pending++;
    const settled = this.tail.then(operation).finally(() => {
      this.pending--;
    });
    this.tail = settled.then(ignore, ignore);
    return settled;
  }
}

abstract class BunSqliteExecutor implements SqliteExecutor {
  protected readonly database: Database;
  protected readonly statements: Map<string, Statement>;

  constructor(database: Database, statements: Map<string, Statement>) {
    this.database = database;
    this.statements = statements;
  }

  exec(sql: string): Promise<void> {
    return this.runOperation(() => {
      this.database.exec(sql);
    });
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.runOperation(() => {
      this.statement(sql).run(...params);
    });
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.runOperation(() => this.statement(sql).run(...params).changes);
  }

  get<T extends object>(
    sql: string,
    ...params: SqliteValue[]
  ): Promise<T | undefined> {
    return this.runOperation(
      () => (this.statement(sql).get(...params) as T | null) ?? undefined,
    );
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.runOperation(
      () => this.statement(sql).all(...params) as T[],
    );
  }

  protected statement(sql: string): Statement {
    const existing = this.statements.get(sql);
    if (existing !== undefined) {
      if (this.statements.size > STATEMENT_CACHE_LIMIT / 2) {
        this.statements.delete(sql);
        this.statements.set(sql, existing);
      }
      return existing;
    }
    const created = this.database.prepare(sql);
    this.statements.set(sql, created);
    if (this.statements.size > STATEMENT_CACHE_LIMIT) {
      const oldest = this.statements.keys().next().value;
      if (oldest !== undefined) {
        this.statements.get(oldest)?.finalize();
        this.statements.delete(oldest);
      }
    }
    return created;
  }

  protected abstract runOperation<T>(operation: () => T): Promise<T>;
}

class BunSqliteTransaction extends BunSqliteExecutor {
  private readonly scope: { active: boolean };

  constructor(
    database: Database,
    statements: Map<string, Statement>,
    scope: { active: boolean },
  ) {
    super(database, statements);
    this.scope = scope;
  }

  protected runOperation<T>(operation: () => T): Promise<T> {
    if (!this.scope.active) {
      return Promise.reject(
        new Error("SQLite transaction handle is no longer active"),
      );
    }
    try {
      return Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }
}

export class BunSqliteDatabase
  extends BunSqliteExecutor
  implements SqliteDatabase
{
  private readonly access = new SerialOperationQueue();
  private closed = false;

  constructor(database: Database) {
    super(database, new Map());
  }

  transaction<T>(
    callback: (transaction: SqliteExecutor) => Promise<T>,
  ): Promise<T> {
    return this.access.runAsync(async () => {
      this.database.exec("BEGIN IMMEDIATE");
      const scope = { active: true };
      try {
        const result = await callback(
          new BunSqliteTransaction(this.database, this.statements, scope),
        );
        scope.active = false;
        this.database.exec("COMMIT");
        return result;
      } catch (error) {
        scope.active = false;
        try {
          this.database.exec("ROLLBACK");
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "SQLite transaction failed and rollback failed",
          );
        }
        throw error;
      }
    });
  }

  close(): Promise<void> {
    return this.access.run(() => {
      if (this.closed) return;
      this.closed = true;
      for (const stmt of this.statements.values()) stmt.finalize();
      this.statements.clear();
      try {
        this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        this.database.close(true);
      }
    });
  }

  protected runOperation<T>(operation: () => T): Promise<T> {
    return this.access.run(operation);
  }
}

export async function openBunSqliteStorage(
  filePath: string,
  prefix?: string,
): Promise<SqliteStorage> {
  if (prefix !== undefined) validateSqliteSchemaPrefix(prefix);
  if (filePath !== ":memory:") {
    await mkdir(dirname(filePath), { recursive: true });
  }
  const database = new Database(filePath);
  const adapter = new BunSqliteDatabase(database);
  try {
    await adapter.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
    await adapter.exec("PRAGMA journal_mode = WAL");
    await adapter.exec("PRAGMA synchronous = NORMAL");
    await adapter.exec(
      `PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTO_CHECKPOINT_PAGES}`,
    );
    return await SqliteStorage.open(adapter, { prefix });
  } catch (error) {
    await adapter.close().catch(() => {});
    throw error;
  }
}

export interface ManagedHarnessEntry {
  harness: Harness;
  registry: Registry;
}

interface PendingApproval {
  postId: string;
  call: ProposedToolCall;
  settle: (decision: { allow: boolean }) => void;
}

export interface ChatHarnessManagerOptions {
  idleTimeoutMs?: number;
  sweepIntervalMs?: number;
}

/**
 * Keeps long-lived pi-durable SQLite Harness instances alive per thread so chat
 * context stays warm, compaction runs cleanly, and non-read-only MCP tools can
 * suspend inside `beforeTool` and resume seamlessly after writer approval.
 * Also acts as the single store for project chat UI messages (`AnvilChatUiDoc`)
 * so `messages.jsonl` is no longer duplicated.
 */
export class ChatHarnessManager {
  private readonly open = new Map<string, Promise<ManagedHarnessEntry>>();
  private readonly lastUsedAt = new Map<string, number>();
  private readonly busyCounts = new Map<string, number>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly getModels: () => Models;
  private readonly idleTimeoutMs: number;
  private readonly sweepTimer: ReturnType<typeof setInterval> | null;
  private readonly threadLocks = new Map<string, Promise<void>>();

  constructor(
    models?: Models | (() => Models),
    options?: ChatHarnessManagerOptions,
  ) {
    if (typeof models === "function") {
      this.getModels = models;
    } else if (models) {
      this.getModels = () => models;
    } else {
      const empty = createModels();
      this.getModels = () => empty;
    }
    this.idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (this.idleTimeoutMs > 0) {
      const sweepMs = options?.sweepIntervalMs ?? IDLE_SWEEP_INTERVAL_MS;
      this.sweepTimer = setInterval(() => {
        void this.evictIdle();
      }, sweepMs);
      this.sweepTimer.unref?.();
    } else {
      this.sweepTimer = null;
    }
  }

  private async withThreadLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.threadLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(ignore, ignore);
    this.threadLocks.set(key, tail);
    try {
      return await next;
    } finally {
      if (this.threadLocks.get(key) === tail) {
        this.threadLocks.delete(key);
      }
    }
  }

  markBusy(key: string): void {
    this.busyCounts.set(key, (this.busyCounts.get(key) ?? 0) + 1);
    this.lastUsedAt.set(key, Date.now());
  }

  markIdle(key: string): void {
    const next = (this.busyCounts.get(key) ?? 1) - 1;
    if (next <= 0) this.busyCounts.delete(key);
    else this.busyCounts.set(key, next);
    this.lastUsedAt.set(key, Date.now());
  }

  isBusy(key: string): boolean {
    if ((this.busyCounts.get(key) ?? 0) > 0) return true;
    for (const p of this.pendingApprovals.values()) {
      if (p.postId === key) return true;
    }
    return false;
  }

  isOpen(key: string): boolean {
    return this.open.has(key);
  }

  async evictIdle(nowMs = Date.now()): Promise<string[]> {
    const evicted: string[] = [];
    for (const key of Array.from(this.open.keys())) {
      if (this.isBusy(key)) continue;
      const last = this.lastUsedAt.get(key) ?? 0;
      if (nowMs - last >= this.idleTimeoutMs) {
        await this.closePost(key);
        evicted.push(key);
      }
    }
    return evicted;
  }

  async getOrOpen(
    postId: string,
    storageFile: string,
    extensions: readonly Extension[],
  ): Promise<ManagedHarnessEntry> {
    this.lastUsedAt.set(postId, Date.now());
    const existing = this.open.get(postId);
    if (existing) {
      const entry = await existing;
      for (const ext of extensions) {
        entry.registry.install(ext);
      }
      return entry;
    }

    const opening = (async (): Promise<ManagedHarnessEntry> => {
      const registry = createRegistry();
      for (const ext of extensions) {
        registry.install(ext);
      }
      const storage = await openBunSqliteStorage(storageFile);
      const harness = await Harness.open(
        storage,
        {
          models: this.getModels,
          registry,
          identity: {
            attribution: {
              name: "Anvil",
              url: "https://github.com/AlmondLabs/anvil",
            },
          },
          settings: {
            retry: { enabled: true, maxRetries: 1, baseDelayMs: 300 },
            progress: {
              partialIntervalMs: 40,
              outputIntervalMs: 120,
              persistWithinMs: 500,
            },
            compaction: {
              enabled: true,
              reserveTokens: 16_384,
              keepRecentTokens: 20_000,
              backgroundTokens: 12_000,
            },
          },
        },
        BACKGROUND_CONTEXT,
      );
      harness.resume();
      return { harness, registry };
    })();

    this.open.set(postId, opening);
    opening.catch(() => {
      if (this.open.get(postId) === opening) {
        this.open.delete(postId);
      }
    });
    return opening;
  }

  getIfOpen(postId: string): Promise<ManagedHarnessEntry> | undefined {
    return this.open.get(postId);
  }

  waitForApproval(
    postId: string,
    call: ProposedToolCall,
    signal?: AbortSignal,
  ): Promise<{ allow: boolean }> {
    return new Promise<{ allow: boolean }>((resolve, reject) => {
      const cleanup = () => {
        this.pendingApprovals.delete(call.id);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("Turn stopped while awaiting tool approval."));
      };
      if (signal?.aborted) {
        reject(new Error("Turn stopped while awaiting tool approval."));
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingApprovals.set(call.id, {
        postId,
        call,
        settle: (decision) => {
          cleanup();
          resolve(decision);
        },
      });
    });
  }

  resolveApproval(callId: string, allow: boolean): ProposedToolCall | null {
    const pending = this.pendingApprovals.get(callId);
    if (!pending) return null;
    pending.settle({ allow });
    return pending.call;
  }

  async closePost(postId: string): Promise<void> {
    for (const [id, p] of this.pendingApprovals) {
      if (p.postId === postId) {
        p.settle({ allow: false });
        this.pendingApprovals.delete(id);
      }
    }
    const opening = this.open.get(postId);
    if (!opening) return;
    this.open.delete(postId);
    this.lastUsedAt.delete(postId);
    const entry = await opening.catch(() => null);
    if (entry) {
      await entry.harness.close(BACKGROUND_CONTEXT).catch(() => {});
    }
  }

  async closePrefix(prefix: string): Promise<void> {
    const keys = Array.from(this.open.keys()).filter((k) => k.startsWith(prefix));
    await Promise.all(keys.map((k) => this.closePost(k)));
    for (const [id, p] of this.pendingApprovals) {
      if (p.postId.startsWith(prefix)) {
        p.settle({ allow: false });
        this.pendingApprovals.delete(id);
      }
    }
  }

  async closeAll(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
    }
    for (const p of this.pendingApprovals.values()) {
      p.settle({ allow: false });
    }
    this.pendingApprovals.clear();
    const ids = Array.from(this.open.keys());
    await Promise.all(ids.map((id) => this.closePost(id)));
  }

  // -------------------------------------------------------------------------
  // Single-store project chat persistence (AnvilChatUiDoc inside pi-durable)
  // -------------------------------------------------------------------------

  private async ensureLegacyMessagesMigrated(
    harness: Harness,
    threadDir: string,
  ): Promise<ChatMessage[]> {
    const ctx = BACKGROUND_CONTEXT;
    const root = await harness.root(ctx);
    const snapshot = await harness.snapshot(AnvilChatUiDoc, root.id, ctx);
    let messages = (snapshot?.messages ?? []) as unknown as ChatMessage[];
    const legacyPath = path.join(threadDir, "messages.jsonl");
    if (fs.existsSync(legacyPath)) {
      const legacy = readChatMessages(legacyPath);
      if (legacy.length > 0 && messages.length === 0) {
        messages = legacy;
        await root.commit(async (tx) => {
          const doc = await tx.doc(AnvilChatUiDoc, root.id);
          doc.messages = toStrictJson(legacy) as JsonValue[];
        }, ctx);
      }
      fs.renameSync(legacyPath, path.join(threadDir, "messages.jsonl.migrated"));
    }
    return structuredClone(messages);
  }

  private async writeUiMessages(
    harness: Harness,
    messages: ChatMessage[],
  ): Promise<void> {
    const ctx = BACKGROUND_CONTEXT;
    const root = await harness.root(ctx);
    const encoded = toStrictJson(messages) as JsonValue[];
    await root.commit(async (tx) => {
      const doc = await tx.doc(AnvilChatUiDoc, root.id);
      doc.messages = encoded;
    }, ctx);
  }

  async getProjectThread(
    dataDir: string,
    projectId: string,
    threadId: string,
  ): Promise<ChatThreadBundle | null> {
    const key = `${projectId}:${threadId}`;
    return this.withThreadLock(key, async () => {
      const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
      const meta = readChatThreadMeta(threadDir);
      if (!meta) return null;
      const storageFile = projectChatSqlitePath(dataDir, projectId, threadId);
      const { harness } = await this.getOrOpen(key, storageFile, []);
      const messages = await this.ensureLegacyMessagesMigrated(harness, threadDir);
      return { meta, messages };
    });
  }

  async appendProjectMessage(
    dataDir: string,
    projectId: string,
    threadId: string,
    message: {
      role: "user" | "assistant";
      content: string;
      kind?: "compaction";
      attachments?: ChatAttachment[];
      thinking?: string;
      model?: string;
      usage?: ChatMessage["usage"];
      proposedEdits?: ProposedEdit[];
      proposedPostCreations?: ProposedPostCreation[];
      proposedResearchUpdates?: ProposedResearchUpdate[];
      appliedResearchWrites?: AppliedResearchWrite[];
      proposedToolCalls?: ProposedToolCall[];
      toolTraces?: ChatToolTrace[];
    },
  ): Promise<{ message: ChatMessage; threadMeta: ChatThreadMeta }> {
    const key = `${projectId}:${threadId}`;
    return this.withThreadLock(key, async () => {
      const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
      const existingMeta = readChatThreadMeta(threadDir);
      if (!existingMeta) throw new Error(`Chat thread not found: ${threadId}`);
      const storageFile = projectChatSqlitePath(dataDir, projectId, threadId);
      const { harness } = await this.getOrOpen(key, storageFile, []);
      const currentMessages = await this.ensureLegacyMessagesMigrated(
        harness,
        threadDir,
      );

      const now = new Date().toISOString();
      const entry: ChatMessage = {
        id: randomUUID(),
        role: message.role,
        content: message.content,
        createdAt: now,
        ...(message.kind ? { kind: message.kind } : {}),
        ...(message.attachments && message.attachments.length > 0
          ? { attachments: message.attachments }
          : {}),
        ...(message.thinking ? { thinking: message.thinking } : {}),
        ...(message.model ? { model: message.model } : {}),
        ...(message.usage ? { usage: message.usage } : {}),
        ...(message.proposedEdits && message.proposedEdits.length > 0
          ? { proposedEdits: message.proposedEdits }
          : {}),
        ...(message.proposedPostCreations && message.proposedPostCreations.length > 0
          ? { proposedPostCreations: message.proposedPostCreations }
          : {}),
        ...(message.proposedResearchUpdates && message.proposedResearchUpdates.length > 0
          ? { proposedResearchUpdates: message.proposedResearchUpdates }
          : {}),
        ...(message.appliedResearchWrites && message.appliedResearchWrites.length > 0
          ? { appliedResearchWrites: message.appliedResearchWrites }
          : {}),
        ...(message.proposedToolCalls && message.proposedToolCalls.length > 0
          ? { proposedToolCalls: message.proposedToolCalls }
          : {}),
        ...(message.toolTraces && message.toolTraces.length > 0
          ? { toolTraces: message.toolTraces }
          : {}),
      };

      const nextMessages = [...currentMessages, entry];
      await this.writeUiMessages(harness, nextMessages);

      const shouldAutoTitle =
        message.role === "user" &&
        message.kind !== "compaction" &&
        (existingMeta.title === "New chat" || existingMeta.title === "Untitled chat") &&
        message.content.trim().length > 0;
      const nextMeta: ChatThreadMeta = {
        ...existingMeta,
        title: shouldAutoTitle
          ? deriveChatTitleFromMessage(message.content)
          : existingMeta.title,
        updatedAt: now,
        messageCount: nextMessages.length,
      };
      writeChatThreadMeta(threadDir, nextMeta);
      return { message: entry, threadMeta: nextMeta };
    });
  }

  async truncateProjectThreadForRetry(
    dataDir: string,
    projectId: string,
    threadId: string,
    assistantMessageId: string,
  ): Promise<{
    keptMessages: ChatMessage[];
    priorTurnsBeforeUser: ChatMessage[];
    retryUserMessage: ChatMessage;
    threadMeta: ChatThreadMeta;
  } | null> {
    const key = `${projectId}:${threadId}`;
    return this.withThreadLock(key, async () => {
      const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
      const existingMeta = readChatThreadMeta(threadDir);
      if (!existingMeta) return null;
      const storageFile = projectChatSqlitePath(dataDir, projectId, threadId);
      const { harness } = await this.getOrOpen(key, storageFile, []);
      const messages = await this.ensureLegacyMessagesMigrated(harness, threadDir);

      const targetIdx = messages.findIndex(
        (m) =>
          m.id === assistantMessageId &&
          m.role === "assistant" &&
          m.kind !== "compaction",
      );
      if (targetIdx === -1) return null;

      let userIdx = -1;
      for (let i = targetIdx - 1; i >= 0; i -= 1) {
        if (messages[i].role === "user" && messages[i].kind !== "compaction") {
          userIdx = i;
          break;
        }
      }
      if (userIdx === -1) return null;

      const keptMessages = messages.slice(0, targetIdx);
      const priorTurnsBeforeUser = messages.slice(0, userIdx);
      const retryUserMessage = messages[userIdx];
      await this.writeUiMessages(harness, keptMessages);

      const nextMeta: ChatThreadMeta = {
        ...existingMeta,
        updatedAt: new Date().toISOString(),
        messageCount: keptMessages.length,
      };
      writeChatThreadMeta(threadDir, nextMeta);
      return {
        keptMessages,
        priorTurnsBeforeUser,
        retryUserMessage,
        threadMeta: nextMeta,
      };
    });
  }

  async findProjectToolCall(
    dataDir: string,
    projectId: string,
    threadId: string,
    callId: string,
  ): Promise<ProposedToolCall | null> {
    const thread = await this.getProjectThread(dataDir, projectId, threadId);
    if (!thread) return null;
    for (const msg of thread.messages) {
      const match = msg.proposedToolCalls?.find((c) => c.id === callId);
      if (match) return match;
    }
    return null;
  }

  async findProjectPostCreation(
    dataDir: string,
    projectId: string,
    threadId: string,
    proposalId: string,
  ): Promise<ProposedPostCreation | null> {
    const thread = await this.getProjectThread(dataDir, projectId, threadId);
    if (!thread) return null;
    for (const msg of thread.messages) {
      const match = msg.proposedPostCreations?.find((p) => p.id === proposalId);
      if (match) return match;
    }
    return null;
  }

  async updateProjectProposalStatus(
    dataDir: string,
    projectId: string,
    threadId: string,
    proposalId: string,
    update: {
      status:
        | "pending"
        | "accepted"
        | "rejected"
        | "applied"
        | "dismissed"
        | "approved"
        | "created"
        | "undone";
      appliedTarget?: { projectId: string; noteId?: string };
      createdPostId?: string;
      resultPreview?: string;
      isError?: boolean;
    },
  ): Promise<ChatMessage[] | null> {
    const key = `${projectId}:${threadId}`;
    return this.withThreadLock(key, async () => {
      const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
      if (!readChatThreadMeta(threadDir)) return null;
      const storageFile = projectChatSqlitePath(dataDir, projectId, threadId);
      const { harness } = await this.getOrOpen(key, storageFile, []);
      const messages = await this.ensureLegacyMessagesMigrated(harness, threadDir);
      let found = false;

      const nextMessages = messages.map((msg) => {
        let changed = false;
        let proposedEdits = msg.proposedEdits;
        if (proposedEdits?.some((e) => e.id === proposalId)) {
          found = true;
          changed = true;
          const editStatus =
            update.status === "accepted" || update.status === "rejected"
              ? update.status
              : update.status === "dismissed"
                ? "rejected"
                : "pending";
          proposedEdits = proposedEdits.map((e) =>
            e.id === proposalId ? { ...e, status: editStatus } : e,
          );
        }

        let proposedPostCreations = msg.proposedPostCreations;
        if (proposedPostCreations?.some((p) => p.id === proposalId)) {
          found = true;
          changed = true;
          const postStatus =
            update.status === "created" || update.status === "dismissed"
              ? update.status
              : update.status === "accepted"
                ? "created"
                : update.status === "rejected"
                  ? "dismissed"
                  : "pending";
          proposedPostCreations = proposedPostCreations.map((p) =>
            p.id === proposalId
              ? {
                  ...p,
                  status: postStatus,
                  ...(update.createdPostId
                    ? { createdPostId: update.createdPostId }
                    : {}),
                }
              : p,
          );
        }

        let proposedResearchUpdates = msg.proposedResearchUpdates;
        if (proposedResearchUpdates?.some((r) => r.id === proposalId)) {
          found = true;
          changed = true;
          const researchStatus =
            update.status === "applied" || update.status === "dismissed"
              ? update.status
              : update.status === "accepted"
                ? "applied"
                : update.status === "rejected"
                  ? "dismissed"
                  : "pending";
          proposedResearchUpdates = proposedResearchUpdates.map((r) =>
            r.id === proposalId
              ? {
                  ...r,
                  status: researchStatus,
                  ...(update.appliedTarget
                    ? { appliedTarget: update.appliedTarget }
                    : {}),
                }
              : r,
          );
        }

        let appliedResearchWrites = msg.appliedResearchWrites;
        if (appliedResearchWrites?.some((w) => w.id === proposalId)) {
          found = true;
          changed = true;
          const writeStatus = update.status === "undone" ? "undone" : "applied";
          appliedResearchWrites = appliedResearchWrites.map((w) =>
            w.id === proposalId ? { ...w, status: writeStatus } : w,
          );
        }

        let proposedToolCalls = msg.proposedToolCalls;
        if (proposedToolCalls?.some((c) => c.id === proposalId)) {
          found = true;
          changed = true;
          const toolStatus =
            update.status === "approved" || update.status === "rejected"
              ? update.status
              : update.status === "accepted"
                ? "approved"
                : update.status === "dismissed"
                  ? "rejected"
                  : "pending";
          proposedToolCalls = proposedToolCalls.map((c) =>
            c.id === proposalId
              ? {
                  ...c,
                  status: toolStatus,
                  ...(update.resultPreview !== undefined
                    ? { resultPreview: update.resultPreview }
                    : {}),
                  ...(update.isError !== undefined
                    ? { isError: update.isError }
                    : {}),
                }
              : c,
          );
        }

        if (!changed) return msg;
        return {
          ...msg,
          ...(proposedEdits ? { proposedEdits } : {}),
          ...(proposedPostCreations ? { proposedPostCreations } : {}),
          ...(proposedResearchUpdates ? { proposedResearchUpdates } : {}),
          ...(appliedResearchWrites ? { appliedResearchWrites } : {}),
          ...(proposedToolCalls ? { proposedToolCalls } : {}),
        };
      });

      if (!found) return null;
      await this.writeUiMessages(harness, nextMessages);
      return nextMessages;
    });
  }

  async undoProjectResearchWrite(
    dataDir: string,
    projectId: string,
    threadId: string,
    writeId: string,
  ): Promise<
    | {
        ok: true;
        messages: ChatMessage[];
        project: ProjectBundle;
        note?: ResearchNote | null;
      }
    | {
        ok: false;
        status: number;
        manuallyEdited?: boolean;
        error: string;
      }
  > {
    const thread = await this.getProjectThread(dataDir, projectId, threadId);
    if (!thread) {
      return { ok: false, status: 404, error: "Chat thread not found" };
    }
    let targetWrite: AppliedResearchWrite | null = null;
    for (const msg of thread.messages) {
      const match = msg.appliedResearchWrites?.find((w) => w.id === writeId);
      if (match) {
        targetWrite = match;
        break;
      }
    }
    if (!targetWrite) {
      return { ok: false, status: 404, error: "Research write record not found" };
    }
    const targetProjectId = targetWrite.projectId || projectId;
    if (targetWrite.status === "undone") {
      return {
        ok: true,
        messages: thread.messages,
        project: getProject(dataDir, targetProjectId)!,
        note: getResearchNote(dataDir, targetProjectId, targetWrite.noteId),
      };
    }

    const currentNote = getResearchNote(dataDir, targetProjectId, targetWrite.noteId);
    if (!currentNote || currentNote.updatedAt !== targetWrite.writtenUpdatedAt) {
      return {
        ok: false,
        status: 409,
        manuallyEdited: true,
        error: "This research note was edited manually after chat wrote to it.",
      };
    }

    let restoredNote: ResearchNote | null = null;
    if (targetWrite.previousState === null) {
      deleteResearchNote(dataDir, targetProjectId, targetWrite.noteId);
    } else {
      restoredNote = saveResearchNote(dataDir, targetProjectId, targetWrite.noteId, {
        title: targetWrite.previousState.title,
        markdown: targetWrite.previousState.markdown,
      });
    }

    const messages = await this.updateProjectProposalStatus(
      dataDir,
      projectId,
      threadId,
      writeId,
      { status: "undone" },
    );
    return {
      ok: true,
      messages: messages ?? thread.messages,
      project: getProject(dataDir, targetProjectId)!,
      note: restoredNote,
    };
  }

  // -------------------------------------------------------------------------
  // Lossless exportChat / importChat (used by Phase 4 chat move over Tailscale)
  // -------------------------------------------------------------------------

  async exportChat(
    dataDir: string,
    projectId: string,
    threadId: string,
  ): Promise<MovedChatPayload | null> {
    const key = `${projectId}:${threadId}`;
    return this.withThreadLock(key, async () => {
      const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
      const meta = readChatThreadMeta(threadDir);
      if (!meta) return null;
      const storageFile = projectChatSqlitePath(dataDir, projectId, threadId);
      const { harness } = await this.getOrOpen(key, storageFile, []);
      const messages = await this.ensureLegacyMessagesMigrated(harness, threadDir);

      const ctx = BACKGROUND_CONTEXT;
      const root = await harness.root(ctx);
      const rawEntries = await root.commit(async (tx) => {
        const collected: EntryRecord[] = [];
        let cursor: Cursor | undefined;
        while (true) {
          const page = await tx.scanEntries(
            { conversationId: root.id, order: "ascending" },
            200,
            cursor,
          );
          collected.push(...page.items);
          if (!page.next) break;
          cursor = page.next;
        }
        return collected;
      }, ctx);

      const entries: ExportedChatEntry[] = rawEntries.map((e, line) => ({
        sourceId: String(e.id),
        line,
        kind: e.kind,
        ...(e.model ? { model: toStrictJson(e.model) } : {}),
        ...(e.data !== undefined ? { data: toStrictJson(e.data) } : {}),
        ...(e.head !== undefined ? { headSourceId: String(e.head) } : {}),
      }));

      const attachmentsDir = path.join(threadDir, "attachments");
      const attachments: string[] = [];
      if (fs.existsSync(attachmentsDir)) {
        for (const item of fs.readdirSync(attachmentsDir, { withFileTypes: true })) {
          if (item.isFile() && !item.name.startsWith(".")) {
            attachments.push(item.name);
          }
        }
      }

      return {
        projectId,
        threadId,
        meta: { ...meta, messageCount: messages.length },
        messages,
        entries,
        attachments,
      };
    });
  }

  async importChat(
    dataDir: string,
    payload: MovedChatPayload,
  ): Promise<ChatThreadBundle> {
    if (!getProject(dataDir, payload.projectId)) {
      throw new Error(`Project not found: ${payload.projectId}`);
    }
    const key = `${payload.projectId}:${payload.threadId}`;
    return this.withThreadLock(key, async () => {
      await this.closePost(key);
      const threadDir = resolveProjectChatDir(
        dataDir,
        payload.projectId,
        payload.threadId,
      );
      fs.mkdirSync(path.join(threadDir, "attachments"), { recursive: true });

      // Retire any prior local SQLite DB (e.g. a chat returning to a previous home).
      const storageFile = projectChatSqlitePath(
        dataDir,
        payload.projectId,
        payload.threadId,
      );
      if (fs.existsSync(storageFile)) {
        const stamp = Date.now();
        const retiredBase = path.join(
          threadDir,
          `pi-durable.retired-${stamp}.sqlite`,
        );
        fs.renameSync(storageFile, retiredBase);
        for (const suffix of ["-wal", "-shm"]) {
          const sidecar = `${storageFile}${suffix}`;
          if (fs.existsSync(sidecar)) {
            fs.renameSync(sidecar, `${retiredBase}${suffix}`);
          }
        }
      }

      const { harness } = await this.getOrOpen(key, storageFile, []);
      const ctx = BACKGROUND_CONTEXT;
      const root = await harness.root(ctx);
      const strictMessages = toStrictJson(payload.messages) as JsonValue[];

      await root.commit(async (tx) => {
        const doc = await tx.doc(AnvilChatUiDoc, root.id);
        const bySource = new Map<string, EntryId>();
        for (const entry of payload.entries) {
          const head: EntryId | "self" | undefined =
            entry.kind === "pi.reset"
              ? "self"
              : entry.headSourceId === undefined
                ? undefined
                : entry.headSourceId === entry.sourceId
                  ? "self"
                  : bySource.get(entry.headSourceId);
          if (entry.kind === "pi.compaction" && (head === undefined || head === "self")) {
            continue;
          }
          const draft: EntryDraft = {
            kind: entry.kind,
            ...(entry.model !== undefined
              ? { model: entry.model as EntryRecord["model"] }
              : {}),
            ...(entry.data !== undefined ? { data: entry.data as JsonValue } : {}),
            ...(head !== undefined ? { head } : {}),
          };
          const written = await tx.appendEntry(root.id, draft);
          bySource.set(entry.sourceId, written.id);
        }
        doc.messages = strictMessages;
      }, ctx);

      const nextMeta: ChatThreadMeta = {
        ...payload.meta,
        projectId: payload.projectId,
        id: payload.threadId,
        messageCount: payload.messages.length,
        updatedAt: payload.meta.updatedAt || new Date().toISOString(),
      };
      delete nextMeta.hidden;
      delete nextMeta.movedTo;
      writeChatThreadMeta(threadDir, nextMeta);
      return { meta: nextMeta, messages: structuredClone(payload.messages) };
    });
  }
}
