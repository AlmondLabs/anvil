export interface EntitySaveQueueOptions {
  onError?: (key: string, error: unknown) => void;
}

interface PendingEntry {
  patch: Record<string, unknown>;
  saveFn: (merged: Record<string, unknown>, keepalive?: boolean) => Promise<void>;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Entity-keyed debounced save queue.
 *
 * Shallow-merges rapid field updates targeting the same entity key so e.g. a
 * title edit followed by a markdown edit within the debounce window never
 * drops the earlier field. Supports explicit flush on navigation/snapshots,
 * cancellation on delete, and best-effort keepalive flush on page unload.
 */
export class EntitySaveQueue {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly onError?: (key: string, error: unknown) => void;

  constructor(options?: EntitySaveQueueOptions) {
    this.onError = options?.onError;
  }

  enqueue<T extends Record<string, unknown>>(
    key: string,
    patch: T,
    saveFn: (merged: T, keepalive?: boolean) => Promise<void>,
    delayMs = 350,
  ): void {
    const existing = this.pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
    }
    const merged: Record<string, unknown> = {
      ...(existing?.patch ?? {}),
      ...patch,
    };
    const wrappedSave = saveFn as unknown as (
      m: Record<string, unknown>,
      keepalive?: boolean,
    ) => Promise<void>;
    const timer = setTimeout(() => {
      void this.flushKey(key);
    }, delayMs);
    this.pending.set(key, {
      patch: merged,
      saveFn: wrappedSave,
      timer,
    });
  }

  async flushKey(key: string): Promise<void> {
    const entry = this.pending.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(key);
    try {
      await entry.saveFn(entry.patch, false);
    } catch (err) {
      this.onError?.(key, err);
    }
  }

  async flushAll(): Promise<void> {
    const keys = Array.from(this.pending.keys());
    if (keys.length === 0) return;
    await Promise.allSettled(keys.map((key) => this.flushKey(key)));
  }

  flushAllBestEffort(): void {
    const entries = Array.from(this.pending.entries());
    this.pending.clear();
    for (const [key, entry] of entries) {
      clearTimeout(entry.timer);
      try {
        void entry.saveFn(entry.patch, true).catch((err) => {
          this.onError?.(key, err);
        });
      } catch (err) {
        this.onError?.(key, err);
      }
    }
  }

  cancelKey(key: string): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(key);
  }

  cancelPrefix(prefix: string): void {
    for (const key of Array.from(this.pending.keys())) {
      if (key.startsWith(prefix)) {
        this.cancelKey(key);
      }
    }
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  hasPendingKey(key: string): boolean {
    return this.pending.has(key);
  }
}
