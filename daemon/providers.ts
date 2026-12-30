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
  MlxServerStatus,
  ProviderAuthFieldInfo,
  ProviderAuthMethodInfo,
  ProviderSignInStartResponse,
  ReasoningEffort,
  WorkspaceSettings,
} from "../shared/types.ts";
import type { MlxManager } from "./mlx-manager.ts";
import { revokeOpenCodeOAuthCredential } from "./opencode-oauth.ts";

// Mirror Loki's policy: Anthropic uses API keys instead of subscription OAuth.
export const NO_SIGN_IN = new Set(["anthropic"]);

export const SHORTLIST_PROVIDER_IDS = [
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "opencode-go",
  "github-copilot",
  "groq",
  "mlx-local",
  "openai-compatible",
];

// Subscription / OAuth-primary providers show OAuth first so users aren't
// prompted for an API key when browser/device sign-in is the primary flow.
export const OAUTH_FIRST_PROVIDERS = new Set([
  "opencode-go",
  "github-copilot",
  "openai-codex",
  "kimi-coding",
  "meta",
]);

const DEVICE_CODE_OAUTH_PROVIDERS = new Set([
  "opencode-go",
  "opencode",
  "github-copilot",
  "kimi-coding",
  "meta",
  "xai",
]);

const OAUTH_FALLBACK_LABELS: Record<string, string> = {
  "openai-codex": "Sign in with ChatGPT",
  "github-copilot": "Sign in with GitHub",
  "opencode-go": "Sign in with OpenCode",
  opencode: "Sign in with OpenCode",
  radius: "Sign in with Radius",
};

interface ApiKeyProviderSpec {
  keyOptional?: boolean;
  keyPlaceholder?: string;
  fields: ProviderAuthFieldInfo[];
}

const API_KEY_PROVIDER_SPECS: Record<string, ApiKeyProviderSpec> = {
  "cloudflare-workers-ai": {
    fields: [
      {
        key: "CLOUDFLARE_ACCOUNT_ID",
        label: "Cloudflare Account ID",
        placeholder: "32-character Cloudflare account ID",
        required: true,
      },
    ],
  },
  "cloudflare-ai-gateway": {
    fields: [
      {
        key: "CLOUDFLARE_ACCOUNT_ID",
        label: "Cloudflare Account ID",
        placeholder: "32-character Cloudflare account ID",
        required: true,
      },
      {
        key: "CLOUDFLARE_GATEWAY_ID",
        label: "AI Gateway ID",
        placeholder: "my-ai-gateway",
        required: true,
      },
    ],
  },
  azure: {
    fields: [
      {
        key: "AZURE_OPENAI_RESOURCE_NAME",
        label: "Azure Resource Name",
        placeholder: "my-openai-resource",
        help: "Builds https://<resource>.openai.azure.com/openai/v1 (or provide Base URL below).",
      },
      {
        key: "AZURE_OPENAI_BASE_URL",
        label: "Azure Base URL (optional)",
        placeholder: "https://my-resource.openai.azure.com/openai/v1",
      },
      {
        key: "AZURE_OPENAI_API_VERSION",
        label: "API Version (optional)",
        placeholder: "v1",
      },
    ],
  },
  "google-vertex": {
    keyOptional: true,
    keyPlaceholder: "Google Cloud API key (or leave blank to use ADC / service account)",
    fields: [
      {
        key: "GOOGLE_CLOUD_PROJECT",
        label: "Google Cloud Project ID (for ADC / Service Account)",
        placeholder: "my-gcp-project",
      },
      {
        key: "GOOGLE_CLOUD_LOCATION",
        label: "Google Cloud Location (for ADC / Service Account)",
        placeholder: "us-central1",
      },
      {
        key: "GOOGLE_APPLICATION_CREDENTIALS",
        label: "Service Account JSON Path (optional)",
        placeholder: "/path/to/service-account.json",
      },
    ],
  },
  "amazon-bedrock": {
    keyOptional: true,
    keyPlaceholder: "Bedrock bearer token (or leave blank to use AWS profile)",
    fields: [
      {
        key: "AWS_PROFILE",
        label: "AWS Profile (optional)",
        placeholder: "default",
      },
      {
        key: "AWS_REGION",
        label: "AWS Region (optional)",
        placeholder: "us-east-1",
      },
    ],
  },
};

const OAUTH_EXTRA_FIELDS: Record<string, ProviderAuthFieldInfo[]> = {
  "github-copilot": [
    {
      key: "enterpriseDomain",
      label: "GitHub Enterprise domain (optional)",
      placeholder: "company.ghe.com — leave blank for github.com",
    },
  ],
};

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

function sanitizeEnvMap(
  raw?: Record<string, string>,
): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) out[key] = trimmed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
    const all = this.models.getProviders().filter((p) => {
      const hasUsableModels =
        CUSTOM_BASE_URL_PROVIDERS.has(p.id) ||
        p.getModels().length > 0 ||
        typeof p.refreshModels === "function";
      const hasAuth =
        CUSTOM_BASE_URL_PROVIDERS.has(p.id) ||
        Boolean(p.auth.apiKey?.login) ||
        this.supportsOAuth(p.id);
      return hasUsableModels && hasAuth;
    });

    const mlxProvider = all.find((p) => p.id === "mlx-local");
    const mlxBaseUrl =
      settings?.customEndpoints?.["mlx-local"]?.baseUrl ??
      settings?.providerConfigs?.["mlx-local"]?.baseUrl ??
      mlxProvider?.baseUrl;

    const [checks, storedCreds, mlxStatus] = await Promise.all([
      Promise.all(
        all.map((p) => this.models.checkAuth(p.id).catch(() => undefined)),
      ),
      Promise.all(
        all.map((p) => this.credentials.read(p.id).catch(() => undefined)),
      ),
      this.mlxManager
        ? this.mlxManager.status(mlxBaseUrl).catch(() => null)
        : Promise.resolve<MlxServerStatus | null>(null),
    ]);

    const infos: ConnectProviderInfo[] = all.map((p, idx) => {
      const check = checks[idx];
      const storedCred = storedCreds[idx];
      const isLocal = p.id === "mlx-local";
      const supportsBaseUrl = CUSTOM_BASE_URL_PROVIDERS.has(p.id);
      const authMethods: ProviderAuthMethodInfo[] = [];

      const oauthMethod: ProviderAuthMethodInfo | null =
        this.supportsOAuth(p.id) && p.auth.oauth
          ? {
              id: "oauth",
              label:
                p.auth.oauth.loginLabel ??
                OAUTH_FALLBACK_LABELS[p.id] ??
                "Sign in with browser",
              description: p.auth.oauth.name,
              flowType: DEVICE_CODE_OAUTH_PROVIDERS.has(p.id)
                ? "device_code"
                : "browser",
              ...(OAUTH_EXTRA_FIELDS[p.id]
                ? { fields: OAUTH_EXTRA_FIELDS[p.id] }
                : {}),
            }
          : null;

      let keyMethod: ProviderAuthMethodInfo | null = null;
      if (isLocal) {
        keyMethod = {
          id: "local",
          label: "Managed MLX server",
          description: "Anvil starts & stops mlx_lm.server automatically",
          placeholder: "Optional Bearer token",
          keyOptional: true,
        };
      } else if (p.auth.apiKey?.login) {
        const spec = API_KEY_PROVIDER_SPECS[p.id];
        keyMethod = {
          id: "api_key",
          label:
            p.id === "amazon-bedrock" || p.id === "google-vertex"
              ? "Credentials / API key"
              : "API key",
          description: p.auth.apiKey.name || "API key",
          placeholder: spec?.keyPlaceholder ?? "Stored in macOS Keychain",
          ...(spec?.keyOptional ? { keyOptional: true } : {}),
          ...(spec?.fields ? { fields: spec.fields } : {}),
        };
      }

      if (OAUTH_FIRST_PROVIDERS.has(p.id)) {
        if (oauthMethod) authMethods.push(oauthMethod);
        if (keyMethod) authMethods.push(keyMethod);
      } else {
        if (keyMethod) authMethods.push(keyMethod);
        if (oauthMethod) authMethods.push(oauthMethod);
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
                ? "Starting…"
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
        if (check.type === "oauth") {
          authType = "oauth";
          if (storedCred?.type === "oauth") {
            const label =
              (typeof storedCred.orgName === "string" && storedCred.orgName) ||
              (typeof storedCred.email === "string" && storedCred.email) ||
              undefined;
            if (label) authSource = label;
          }
        } else if (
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
        hasStoredCredential: Boolean(storedCred),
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

    const out: CatalogModelInfo[] = [];
    for (const m of rawModels) {
      const provider = this.models.getProvider(m.provider);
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
        cost: {
          input: m.cost?.input ?? 0,
          output: m.cost?.output ?? 0,
          cacheRead: m.cost?.cacheRead ?? 0,
          cacheWrite: m.cost?.cacheWrite ?? 0,
        },
      });
    }
    return out;
  }

  async connectKey(
    providerId: string,
    key: string,
    opts?: { verify?: boolean; env?: Record<string, string> },
  ): Promise<void> {
    const provider = this.models.getProvider(providerId);
    if (!provider?.auth.apiKey) {
      throw new Error(`${providerId} does not accept an API key.`);
    }
    const spec = API_KEY_PROVIDER_SPECS[providerId];
    const trimmed = key.trim();
    const cleanEnv = sanitizeEnvMap(opts?.env);

    if (!trimmed && !(spec?.keyOptional && cleanEnv)) {
      throw new Error(
        spec?.keyOptional
          ? "Enter an API key / token or configure the required credential fields."
          : "API key is empty.",
      );
    }

    if (providerId === "azure") {
      const hasEndpoint = Boolean(
        cleanEnv?.AZURE_OPENAI_BASE_URL ||
          cleanEnv?.AZURE_OPENAI_RESOURCE_NAME ||
          process.env.AZURE_OPENAI_BASE_URL ||
          process.env.AZURE_OPENAI_RESOURCE_NAME,
      );
      if (!hasEndpoint) {
        throw new Error(
          "Azure OpenAI requires a Resource Name or Base URL (e.g. my-resource or https://my-resource.openai.azure.com/openai/v1).",
        );
      }
    }

    let previous: Credential | undefined;
    await this.credentials.modify(providerId, async (current) => {
      previous = current;
      const mergedEnv =
        current?.type === "api_key" && current.env && cleanEnv
          ? { ...current.env, ...cleanEnv }
          : cleanEnv ?? (current?.type === "api_key" ? current.env : undefined);
      return {
        type: "api_key",
        ...(trimmed ? { key: trimmed } : {}),
        ...(mergedEnv ? { env: mergedEnv } : {}),
      };
    });

    const restorePrevious = async () => {
      if (previous) {
        const kept = previous;
        await this.credentials.modify(providerId, async () => kept);
      } else {
        await this.credentials.delete(providerId);
      }
    };

    const resolvedAuth = await this.models.checkAuth(providerId).catch(() => undefined);
    if (!resolvedAuth) {
      await restorePrevious();
      const missingFields = spec?.fields
        .filter((f) => f.required && !cleanEnv?.[f.key])
        .map((f) => f.label);
      if (missingFields && missingFields.length > 0) {
        throw new Error(
          `${provider.name} requires ${missingFields.join(" and ")}.`,
        );
      }
      throw new Error(
        `${provider.name} credentials are incomplete (check required project, location, account, or ADC setup).`,
      );
    }

    if (opts?.verify !== false && typeof provider.refreshModels === "function") {
      const refreshed = await this.models.refresh({
        providers: [providerId],
        force: true,
      });
      const err = refreshed.errors.get(providerId);
      if (err) {
        await restorePrevious();
        if (previous) {
          await this.models
            .refresh({ providers: [providerId] })
            .catch(() => undefined);
        }
        throw new Error(
          `${provider.name} rejected the key${previous ? " (previous credential restored)" : ""}: ${err.message}`,
        );
      }
    }
  }

  async disconnect(providerId: string): Promise<void> {
    this.pending.get(providerId)?.abort.abort(new Error("disconnected"));
    this.pending.delete(providerId);
    this.signInStatuses.delete(providerId);
    const existing = await this.credentials.read(providerId).catch(() => undefined);
    if (
      (providerId === "opencode-go" || providerId === "opencode") &&
      existing?.type === "oauth"
    ) {
      void revokeOpenCodeOAuthCredential(existing);
    }
    await this.credentials.delete(providerId);
  }

  cancelSignIn(providerId: string): void {
    const entry = this.pending.get(providerId);
    if (entry) {
      this.pending.delete(providerId);
      entry.abort.abort(new Error("Sign-in canceled."));
    }
    this.signInStatuses.set(providerId, { status: "idle" });
  }

  signIn(
    providerId: string,
    opts?: { enterpriseDomain?: string },
  ): Promise<ProviderSignInStartResponse> {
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

    const enterpriseDomain = opts?.enterpriseDomain?.trim() ?? "";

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
              return Promise.resolve(enterpriseDomain);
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
                () =>
                  cancel(new Error("Sign-in canceled or completed via browser.")),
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
                flowType: "browser",
                supportsManualCode: true,
              });
            } else if (event.type === "device_code") {
              resolved = true;
              resolve({
                url: event.verificationUriComplete ?? event.verificationUri,
                instructions: `Enter code ${event.userCode} at ${event.verificationUri}`,
                userCode: event.userCode,
                flowType: "device_code",
                supportsManualCode: false,
              });
            }
          },
        },
        { getDeviceId: this.deviceId, agentName: "Anvil" },
      );

      done
        .then(
          async () => {
            if (this.pending.get(providerId) !== entry) return;
            const provider = this.models.getProvider(providerId);
            if (typeof provider?.refreshModels === "function") {
              await this.models
                .refresh({ providers: [providerId], force: true })
                .catch(() => undefined);
            }
            if (this.pending.get(providerId) === entry) {
              this.signInStatuses.set(providerId, { status: "done" });
            }
          },
          (error: unknown) => {
            const msg = error instanceof Error ? error.message : String(error);
            if (this.pending.get(providerId) === entry) {
              this.signInStatuses.set(providerId, { status: "error", error: msg });
            }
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
