import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  getSupportedThinkingLevels,
  type Api,
  type Credential,
  type CredentialStore,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import type {
  CatalogModelInfo,
  ConnectProviderInfo,
  LocalModelStatus,
  MlxServerStatus,
  ProviderAuthMethodInfo,
  ProviderErrorInfo,
  ProviderErrorSource,
  ReasoningEffort,
  WorkspaceSettings,
} from "../shared/types.ts";
import { inspectLocalHfModel } from "./hf-cache.ts";
import type { MlxManager } from "./mlx-manager.ts";
import {
  getCuratedMlxApproxBytes,
  normalizeProviderId,
  resolvePiModel,
} from "./pi-models.ts";

export function formatProviderError(raw: string): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return "Provider request failed.";

  const statusMatch = normalized.match(/\b(401|402|403|404|429|5\d\d)\b/);
  const statusCode = statusMatch ? statusMatch[1] : null;

  let detail: string | null = null;
  const jsonStart = normalized.indexOf("{");
  const jsonEnd = normalized.lastIndexOf("}");
  if (jsonStart !== -1 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(normalized.slice(jsonStart, jsonEnd + 1)) as {
        message?: unknown;
        error?: { message?: unknown } | string;
      };
      if (typeof parsed.error === "object" && parsed.error && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
        detail = parsed.error.message.trim();
      } else if (typeof parsed.error === "string" && parsed.error.trim()) {
        detail = parsed.error.trim();
      } else if (typeof parsed.message === "string" && parsed.message.trim()) {
        detail = parsed.message.trim();
      }
    } catch {
      detail = null;
    }
  }

  let formatted: string;
  if (statusCode === "401" && !/^Authentication failed/i.test(normalized)) {
    formatted = `Authentication failed (401): ${detail || normalized}`;
  } else if (statusCode === "402" && !/^Insufficient credits/i.test(normalized)) {
    formatted = `Insufficient credits (402): ${detail || normalized}`;
  } else if (statusCode === "403" && !/^Access denied/i.test(normalized)) {
    formatted = `Access denied (403): ${detail || normalized}`;
  } else if (statusCode === "429" && !/^Rate limited/i.test(normalized)) {
    formatted = `Rate limited (429): ${detail || normalized}`;
  } else {
    formatted = detail || normalized;
  }

  const collapsed = formatted.replace(/\s+/g, " ").trim();
  return collapsed.length > 220 ? `${collapsed.slice(0, 217)}…` : collapsed;
}

// Mirror Loki's policy: Anthropic uses API keys instead of subscription OAuth.
export const NO_SIGN_IN = new Set(["anthropic"]);

export const SHORTLIST_PROVIDER_IDS = [
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "github-copilot",
  "groq",
  "mlx-local",
  "openai-compatible",
];

const CUSTOM_BASE_URL_PROVIDERS = new Set(["mlx-local", "openai-compatible"]);
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

export interface SignInStatus {
  status: "idle" | "waiting" | "done" | "error";
  error?: string;
}

interface PendingSignIn {
  abort: AbortController;
  code?: (input: string) => void;
}

function toReasoningEffortList(model: Model<Api>): ReasoningEffort[] {
  const levels = getSupportedThinkingLevels(model);
  if (!levels || levels.length === 0) return ["off"];
  const mapped: ReasoningEffort[] = [];
  for (const lvl of levels) {
    if (
      lvl === "off" ||
      lvl === "minimal" ||
      lvl === "low" ||
      lvl === "medium" ||
      lvl === "high" ||
      lvl === "xhigh" ||
      lvl === "max"
    ) {
      if (!mapped.includes(lvl)) mapped.push(lvl);
    }
  }
  return mapped.length > 0 ? mapped : ["off"];
}

function sortProviders(list: ConnectProviderInfo[]): ConnectProviderInfo[] {
  const rank = (p: ConnectProviderInfo) => {
    if (p.connected) return 0;
    const idx = SHORTLIST_PROVIDER_IDS.indexOf(p.id);
    return idx !== -1 ? 1 + idx : 100;
  };
  return [...list].sort(
    (a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name),
  );
}

export function deviceIdIn(file: string): () => string {
  return () => {
    try {
      const kept = fs.readFileSync(file, "utf8").trim();
      if (/^[0-9a-f-]{36}$/i.test(kept)) return kept;
    } catch {
      // Create a fresh device ID below.
    }
    const id = randomUUID();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${id}\n`, "utf8");
    return id;
  };
}

export class AnvilProviders {
  private readonly getModels: () => Models;
  private readonly credentials: CredentialStore;
  private readonly deviceId: () => string;
  private readonly mlxManager?: MlxManager;
  private readonly pending = new Map<string, PendingSignIn>();
  private readonly signInStatuses = new Map<string, SignInStatus>();
  private readonly providerErrors = new Map<string, ProviderErrorInfo>();

  recordError(
    providerId: string,
    rawMessage: string,
    source: ProviderErrorSource,
  ): ProviderErrorInfo {
    const key = normalizeProviderId(providerId);
    const info: ProviderErrorInfo = {
      message: formatProviderError(rawMessage),
      source,
      at: new Date().toISOString(),
    };
    this.providerErrors.set(key, info);
    return info;
  }

  clearError(providerId: string): void {
    this.providerErrors.delete(normalizeProviderId(providerId));
  }

  constructor(options: {
    models: Models | (() => Models);
    credentials: CredentialStore;
    deviceId?: () => string;
    mlxManager?: MlxManager;
  }) {
    this.getModels =
      typeof options.models === "function"
        ? options.models
        : () => options.models as Models;
    this.credentials = options.credentials;
    this.deviceId = options.deviceId ?? (() => randomUUID());
    this.mlxManager = options.mlxManager;
  }

  private get models(): Models {
    return this.getModels();
  }

  private supportsOAuth(providerId: string): boolean {
    return (
      Boolean(this.models.getProvider(providerId)?.auth.oauth) &&
      !NO_SIGN_IN.has(providerId)
    );
  }

  async list(settings?: WorkspaceSettings): Promise<ConnectProviderInfo[]> {
    const all = this.models
      .getProviders()
      .filter(
        (p) =>
          CUSTOM_BASE_URL_PROVIDERS.has(p.id) ||
          Boolean(p.auth.apiKey?.login) ||
          this.supportsOAuth(p.id),
      );

    const mlxProvider = all.find((p) => p.id === "mlx-local");
    const mlxBaseUrl =
      settings?.customEndpoints?.["mlx-local"]?.baseUrl ??
      settings?.providerConfigs?.["mlx-local"]?.baseUrl ??
      mlxProvider?.baseUrl;

    const [checks, mlxStatus] = await Promise.all([
      Promise.all(
        all.map((p) => this.models.checkAuth(p.id).catch(() => undefined)),
      ),
      this.mlxManager
        ? this.mlxManager.status(mlxBaseUrl).catch(() => null)
        : Promise.resolve<MlxServerStatus | null>(null),
    ]);

    const infos: ConnectProviderInfo[] = all.map((p, idx) => {
      const check = checks[idx];
      const isLocal = p.id === "mlx-local";
      const supportsBaseUrl = CUSTOM_BASE_URL_PROVIDERS.has(p.id);
      const authMethods: ProviderAuthMethodInfo[] = [];

      if (isLocal) {
        authMethods.push({
          id: "local",
          label: "Managed MLX server",
          description: "Anvil starts & stops mlx_lm.server automatically",
          placeholder: "Optional Bearer token",
        });
      } else if (p.auth.apiKey?.login) {
        authMethods.push({
          id: "api_key",
          label: "API key",
          description: p.auth.apiKey.name || "API key",
          placeholder: "Stored in macOS Keychain",
        });
      }

      if (this.supportsOAuth(p.id) && p.auth.oauth) {
        authMethods.push({
          id: "oauth",
          label: p.auth.oauth.loginLabel ?? "Sign in with browser",
          description: p.auth.oauth.name,
        });
      }

      let authType: ConnectProviderInfo["authType"];
      let authSource = check?.source;
      let connected = Boolean(check);
      if (isLocal) {
        authType = "local";
        if (mlxStatus) {
          connected =
            mlxStatus.state === "running" ||
            mlxStatus.state === "stopped" ||
            mlxStatus.state === "starting";
          authSource =
            mlxStatus.state === "running"
              ? mlxStatus.managed
                ? "Running (managed)"
                : "Running (external)"
              : mlxStatus.state === "starting"
                ? mlxStatus.phase === "downloading"
                  ? mlxStatus.download?.percent != null
                    ? `Downloading ${mlxStatus.download.percent}%`
                    : "Downloading…"
                  : mlxStatus.phase === "loading"
                    ? "Loading…"
                    : "Starting…"
                : mlxStatus.state === "missing_runtime"
                  ? "mlx-lm not installed"
                  : mlxStatus.state === "error"
                    ? "Server error"
                    : "Auto-starts on use";
        } else {
          connected = true;
          authSource = "Local";
        }
      } else if (check) {
        if (check.type === "oauth") authType = "oauth";
        else if (
          check.source &&
          check.source !== "stored credential" &&
          check.source !== "Local"
        ) {
          authType = "env";
        } else {
          authType = "api_key";
        }
      }

      const customCfg =
        settings?.customEndpoints?.[p.id] ?? settings?.providerConfigs?.[p.id];
      const baseUrl = supportsBaseUrl
        ? customCfg?.baseUrl || p.baseUrl
        : p.baseUrl;

      return {
        id: p.id,
        name: p.name,
        authMethods,
        connected,
        ...(authType ? { authType } : {}),
        ...(authSource ? { authSource } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(supportsBaseUrl ? { supportsBaseUrl: true } : {}),
        ...(p.getDefaultModelId?.()
          ? { defaultModel: p.getDefaultModelId() }
          : p.getModels()[0]?.id
            ? { defaultModel: p.getModels()[0].id }
            : {}),
        modelCount: p.getModels().length,
        lastError: this.providerErrors.get(p.id) ?? null,
      };
    });

    return sortProviders(infos);
  }

  async listModels(opts?: {
    configuredOnly?: boolean;
    provider?: string;
  }): Promise<CatalogModelInfo[]> {
    const rawModels = opts?.configuredOnly
      ? await this.models.getAvailable(opts.provider)
      : this.models.getModels(opts?.provider);

    const mlxCur = this.mlxManager?.currentStatus();
    const out: CatalogModelInfo[] = [];
    for (const m of rawModels) {
      const provider = this.models.getProvider(m.provider);
      let localStatus: LocalModelStatus | undefined;
      if (m.provider === "mlx-local") {
        const info = inspectLocalHfModel(m.id, {
          fallbackTotalBytes: getCuratedMlxApproxBytes(m.id),
        });
        if (
          mlxCur?.state === "starting" &&
          mlxCur.model === m.id &&
          !info.isComplete
        ) {
          localStatus = "downloading";
        } else if (info.isComplete) {
          localStatus = "available";
        } else if (info.status === "partial") {
          localStatus = "partial";
        } else {
          localStatus = "remote";
        }
      }
      out.push({
        id: m.id,
        name: m.name || m.id,
        provider: m.provider,
        providerName: provider?.name ?? m.provider,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        reasoning: Boolean(m.reasoning),
        supportedThinkingLevels: toReasoningEffortList(m),
        supportsImages: Array.isArray(m.input) && m.input.includes("image"),
        supportsCache: Boolean(m.promptCache || (m.cost?.cacheRead ?? 0) > 0),
        ...(localStatus ? { localStatus } : {}),
        cost: {
          input: m.cost?.input ?? 0,
          output: m.cost?.output ?? 0,
          cacheRead: m.cost?.cacheRead ?? 0,
          cacheWrite: m.cost?.cacheWrite ?? 0,
        },
      });
    }

    // Stable-sort mlx-local entries so locally available models appear first.
    const tierOf = (s?: LocalModelStatus): number => {
      if (s === "available") return 0;
      if (s === "downloading") return 1;
      if (s === "partial") return 2;
      return 3;
    };
    const mlxIndices: number[] = [];
    const mlxItems: CatalogModelInfo[] = [];
    for (let i = 0; i < out.length; i += 1) {
      if (out[i].provider === "mlx-local") {
        mlxIndices.push(i);
        mlxItems.push(out[i]);
      }
    }
    if (mlxItems.length > 1) {
      mlxItems.sort((a, b) => tierOf(a.localStatus) - tierOf(b.localStatus));
      for (let i = 0; i < mlxIndices.length; i += 1) {
        out[mlxIndices[i]] = mlxItems[i];
      }
    }
    return out;
  }

  async connectKey(
    providerId: string,
    key: string,
    opts?: { verify?: boolean },
  ): Promise<void> {
    const provider = this.models.getProvider(providerId);
    if (!provider?.auth.apiKey) {
      throw new Error(`${providerId} does not accept an API key.`);
    }
    const trimmed = key.trim();
    if (!trimmed) {
      throw new Error("API key is empty.");
    }

    let previous: Credential | undefined;
    await this.credentials.modify(providerId, async (current) => {
      previous = current;
      return { type: "api_key", key: trimmed };
    });

    if (opts?.verify !== false && typeof provider.refreshModels === "function") {
      const refreshed = await this.models.refresh({
        providers: [providerId],
        force: true,
      });
      const err = refreshed.errors.get(providerId);
      if (err) {
        if (previous) {
          const kept = previous;
          await this.credentials.modify(providerId, async () => kept);
          await this.models.refresh({ providers: [providerId] }).catch(() => undefined);
        } else {
          await this.credentials.delete(providerId);
        }
        throw new Error(
          `${provider.name} rejected the key${previous ? " (previous credential restored)" : ""}: ${err.message}`,
        );
      }
    }
    this.clearError(providerId);
  }

  async verify(
    providerId: string,
    opts?: {
      modelId?: string;
      baseUrl?: string;
      fetchImpl?: typeof fetch;
    },
  ): Promise<{ ok: boolean; error?: string }> {
    const targetId = this.models.getProvider(providerId)
      ? providerId
      : normalizeProviderId(providerId);

    if (targetId === "mlx-local") {
      const mlxStatus = this.mlxManager
        ? await this.mlxManager.status(opts?.baseUrl).catch(() => null)
        : null;
      if (mlxStatus?.state === "error" || mlxStatus?.state === "missing_runtime") {
        const recorded = this.recordError(
          targetId,
          mlxStatus.error || "MLX server error.",
          "verify",
        );
        return { ok: false, error: recorded.message };
      }
      this.clearError(targetId);
      return { ok: true };
    }

    const provider = this.models.getProvider(targetId);
    if (!provider) {
      return { ok: false, error: `Unknown provider: ${providerId}` };
    }

    let auth: Awaited<ReturnType<Models["getAuth"]>>;
    try {
      auth = await this.models.getAuth(targetId);
    } catch (err) {
      const recorded = this.recordError(
        targetId,
        err instanceof Error ? err.message : String(err),
        "verify",
      );
      return { ok: false, error: recorded.message };
    }
    if (!auth) {
      return { ok: false, error: "Provider is not connected." };
    }

    if (targetId === "openrouter") {
      const apiKey =
        auth.auth && "apiKey" in auth.auth && typeof auth.auth.apiKey === "string"
          ? auth.auth.apiKey.trim()
          : "";
      if (!apiKey) {
        return { ok: false, error: "Missing OpenRouter API key." };
      }
      const base = (
        opts?.baseUrl ||
        provider.baseUrl ||
        "https://openrouter.ai/api/v1"
      ).replace(/\/+$/, "");
      const fetchImpl = opts?.fetchImpl ?? fetch;
      try {
        const res = await fetchImpl(`${base}/key`, {
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          const recorded = this.recordError(
            targetId,
            `${res.status}: ${body || res.statusText}`,
            "verify",
          );
          return { ok: false, error: recorded.message };
        }
        this.clearError(targetId);
        return { ok: true };
      } catch (err) {
        const recorded = this.recordError(
          targetId,
          err instanceof Error ? err.message : String(err),
          "verify",
        );
        return { ok: false, error: recorded.message };
      }
    }

    const fallbackModelId =
      opts?.modelId?.trim() ||
      provider.getDefaultModelId?.() ||
      provider.getModels()[0]?.id ||
      "";
    const model = fallbackModelId
      ? resolvePiModel(this.models, targetId, fallbackModelId)
      : undefined;
    if (!model) {
      return { ok: false, error: "No model available to test." };
    }

    try {
      const msg = await this.models.completeSimple(
        model,
        {
          messages: [
            { role: "user", content: "hi", timestamp: Date.now() },
          ],
        },
        {
          maxTokens: 1,
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (msg.stopReason === "error") {
        const recorded = this.recordError(
          targetId,
          msg.errorMessage || "Verification failed.",
          "verify",
        );
        return { ok: false, error: recorded.message };
      }
      this.clearError(targetId);
      return { ok: true };
    } catch (err) {
      const recorded = this.recordError(
        targetId,
        err instanceof Error ? err.message : String(err),
        "verify",
      );
      return { ok: false, error: recorded.message };
    }
  }

  async disconnect(providerId: string): Promise<void> {
    this.pending.get(providerId)?.abort.abort(new Error("disconnected"));
    this.pending.delete(providerId);
    this.signInStatuses.delete(providerId);
    this.clearError(providerId);
    await this.credentials.delete(providerId);
  }

  signIn(providerId: string): Promise<{
    url: string;
    instructions: string | null;
    userCode?: string;
  }> {
    if (!this.supportsOAuth(providerId)) {
      return Promise.reject(
        new Error(`Browser sign-in is not offered for ${providerId}.`),
      );
    }

    this.pending.get(providerId)?.abort.abort(new Error("new sign-in started"));
    const entry: PendingSignIn = { abort: new AbortController() };
    this.pending.set(providerId, entry);
    this.signInStatuses.set(providerId, { status: "waiting" });

    const timer = setTimeout(
      () => entry.abort.abort(new Error("Sign-in timed out.")),
      SIGN_IN_TIMEOUT_MS,
    );
    timer.unref?.();

    return new Promise((resolve, reject) => {
      let resolved = false;
      const done = this.models.login(
        providerId,
        "oauth",
        {
          signal: entry.abort.signal,
          prompt: (prompt) => {
            if (prompt.type === "select") {
              return Promise.resolve(prompt.options[0]?.id ?? "");
            }
            if (prompt.type === "text") {
              // GitHub Copilot asks for an Enterprise domain; blank means github.com.
              return Promise.resolve("");
            }
            if (prompt.type !== "manual_code") {
              return Promise.reject(
                new Error(
                  "This sign-in flow requires an unsupported prompt; use an API key.",
                ),
              );
            }
            return new Promise<string>((answer, cancel) => {
              entry.code = answer;
              prompt.signal?.addEventListener(
                "abort",
                () => cancel(new Error("Sign-in canceled or completed via browser.")),
                { once: true },
              );
            });
          },
          notify: (event) => {
            if (resolved) return;
            if (event.type === "auth_url") {
              resolved = true;
              resolve({
                url: event.url,
                instructions: event.instructions ?? null,
              });
            } else if (event.type === "device_code") {
              resolved = true;
              resolve({
                url: event.verificationUriComplete ?? event.verificationUri,
                instructions: `Enter code ${event.userCode} at ${event.verificationUri}`,
                userCode: event.userCode,
              });
            }
          },
        },
        { getDeviceId: this.deviceId, agentName: "Anvil" },
      );

      done
        .then(
          () => {
            this.clearError(providerId);
            this.signInStatuses.set(providerId, { status: "done" });
          },
          (error: unknown) => {
            const msg = error instanceof Error ? error.message : String(error);
            this.signInStatuses.set(providerId, { status: "error", error: msg });
            if (!resolved) {
              reject(error instanceof Error ? error : new Error(msg));
            }
          },
        )
        .finally(() => {
          clearTimeout(timer);
          if (this.pending.get(providerId) === entry) {
            this.pending.delete(providerId);
          }
        });
    });
  }

  finishSignIn(providerId: string, code: string): void {
    const entry = this.pending.get(providerId);
    if (!entry?.code) {
      throw new Error(`No sign-in is waiting for a code on ${providerId}.`);
    }
    const trimmed = code.trim();
    if (!trimmed) {
      throw new Error("Paste the redirect URL or authorization code.");
    }
    entry.code(trimmed);
  }

  getSignInStatus(providerId: string): SignInStatus {
    return this.signInStatuses.get(providerId) ?? { status: "idle" };
  }

  async refresh(
    providerId?: string,
  ): Promise<{ errors: Record<string, string> }> {
    const result = await this.models.refresh({
      force: true,
      ...(providerId ? { providers: [providerId] } : {}),
    });
    const errors: Record<string, string> = {};
    for (const [id, err] of result.errors) {
      errors[id] = err.message;
    }
    return { errors };
  }
}
