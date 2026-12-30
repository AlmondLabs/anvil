import { Database, type Statement } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  validateSqliteSchemaPrefix,
  type SqliteDatabase,
  type SqliteExecutor,
  type SqliteValue,
} from "@earendil-works/chord/sqlite";
import type { Models } from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  type Extension,
  type Registry,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { ProposedToolCall } from "../shared/types.ts";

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

/**
 * Keeps long-lived pi-durable SQLite Harness instances alive per post so chat
 * context stays warm, compaction runs cleanly, and non-read-only MCP tools can
 * suspend inside `beforeTool` and resume seamlessly after writer approval.
 */
export class ChatHarnessManager {
  private readonly open = new Map<string, Promise<ManagedHarnessEntry>>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly getModels: () => Models;

  constructor(models: Models | (() => Models)) {
    this.getModels =
      typeof models === "function" ? models : () => models;
  }

  async getOrOpen(
    postId: string,
    storageFile: string,
    extensions: readonly Extension[],
  ): Promise<ManagedHarnessEntry> {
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
    for (const p of this.pendingApprovals.values()) {
      p.settle({ allow: false });
    }
    this.pendingApprovals.clear();
    const ids = Array.from(this.open.keys());
    await Promise.all(ids.map((id) => this.closePost(id)));
  }
}
