import type {
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";
import type { SecretBackend } from "./secrets.ts";

const INDEX_ACCOUNT = "providers:index";

function isCredentialObject(value: unknown): value is Credential {
  if (!value || typeof value !== "object") return false;
  const t = (value as { type?: unknown }).type;
  return t === "api_key" || t === "oauth";
}

function parseStoredCredential(raw: string): Credential | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isCredentialObject(parsed)) return parsed;
    } catch {
      // Fall through and treat non-JSON secrets as legacy plaintext API keys.
    }
  }
  return { type: "api_key", key: trimmed };
}

class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.finally(() => {
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    });
    return next;
  }
}

/**
 * Keychain/SecretBackend-backed pi-ai CredentialStore.
 * Supports arbitrary provider IDs, OAuth + API key credentials, per-provider
 * serialization (so concurrent OAuth refreshes never race), and transparent
 * reads of legacy plaintext Anvil API keys (including `provider:gemini` -> `google`).
 */
export class AnvilCredentialStore implements CredentialStore {
  private readonly backend: SecretBackend;
  private readonly serial = new KeyedSerialQueue();
  private readonly cache = new Map<string, Credential | undefined>();
  private cachedIndex: string[] | null = null;

  constructor(backend: SecretBackend) {
    this.backend = backend;
  }

  private account(providerId: string): string {
    return `provider:${providerId}`;
  }

  private async index(): Promise<string[]> {
    if (this.cachedIndex !== null) return this.cachedIndex;
    try {
      const raw = await this.backend.get(INDEX_ACCOUNT);
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      const list = Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === "string")
        : [];
      this.cachedIndex = list;
      return list;
    } catch {
      this.cachedIndex = [];
      return [];
    }
  }

  private async addToIndex(providerId: string): Promise<void> {
    await this.serial.run(INDEX_ACCOUNT, async () => {
      const ids = await this.index();
      if (!ids.includes(providerId)) {
        const updated = [...ids, providerId];
        await this.backend.set(INDEX_ACCOUNT, JSON.stringify(updated));
        this.cachedIndex = updated;
      }
    });
  }

  private async removeFromIndex(providerId: string): Promise<void> {
    await this.serial.run(INDEX_ACCOUNT, async () => {
      const ids = await this.index();
      if (ids.includes(providerId)) {
        const updated = ids.filter((id) => id !== providerId);
        await this.backend.set(INDEX_ACCOUNT, JSON.stringify(updated));
        this.cachedIndex = updated;
      }
    });
  }

  invalidate(providerId?: string): void {
    if (providerId) {
      this.cache.delete(providerId);
    } else {
      this.cache.clear();
      this.cachedIndex = null;
    }
  }

  async read(providerId: string): Promise<Credential | undefined> {
    if (this.cache.has(providerId)) {
      return this.cache.get(providerId);
    }
    let raw = await this.backend.get(this.account(providerId));
    // Transparent migration from Anvil's legacy "gemini" key name to pi-ai's "google".
    if (!raw && providerId === "google") {
      raw = await this.backend.get(this.account("gemini"));
    }
    if (!raw && providerId === "gemini") {
      raw = await this.backend.get(this.account("google"));
    }
    const parsed = raw ? parseStoredCredential(raw) : undefined;
    this.cache.set(providerId, parsed);
    return parsed;
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const out: CredentialInfo[] = [];
    const seen = new Set<string>();
    const ids = await this.index();
    for (const providerId of ids) {
      if (seen.has(providerId)) continue;
      seen.add(providerId);
      const cred = await this.read(providerId);
      if (cred) out.push({ providerId, type: cred.type });
    }
    // Check Anvil's legacy well-known slots in case keys predate the index.
    for (const legacy of ["anthropic", "openai-compatible", "gemini", "mlx-local"]) {
      if (seen.has(legacy)) continue;
      const raw = await this.backend.get(this.account(legacy));
      const parsed = raw ? parseStoredCredential(raw) : undefined;
      if (parsed) {
        this.cache.set(legacy, parsed);
        out.push({ providerId: legacy, type: parsed.type });
      }
    }
    return out;
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    return this.serial.run(providerId, async () => {
      const current = await this.read(providerId);
      const next = await fn(current);
      if (next === undefined) return current;
      await this.backend.set(this.account(providerId), JSON.stringify(next));
      this.cache.set(providerId, next);
      await this.addToIndex(providerId);
      return next;
    });
  }

  delete(providerId: string): Promise<void> {
    return this.serial.run(providerId, async () => {
      await this.backend.delete(this.account(providerId));
      this.cache.set(providerId, undefined);
      await this.removeFromIndex(providerId);
      if (providerId === "google") {
        await this.backend.delete(this.account("gemini"));
        this.cache.set("gemini", undefined);
        await this.removeFromIndex("gemini");
      }
    });
  }
}
