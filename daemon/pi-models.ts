import {
  createModels,
  createProvider,
  type Api,
  type CredentialStore,
  type Model,
  type Models,
  type ModelsStore,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { WorkspaceSettings } from "../shared/types.ts";
import { discoverLocalCachedMlxModels } from "./hf-cache.ts";
import {
  createOpenCodeOAuth,
  type OpenCodeOAuthOptions,
} from "./opencode-oauth.ts";
import type { ResolvedModelConfig } from "./llm.ts";
import { DEFAULT_MLX_BASE_URL } from "./mlx-manager.ts";

export interface CuratedMlxModelSpec {
  id: string;
  name: string;
  contextWindow: number;
  approxBytes?: number;
}

export const CURATED_MLX_MODEL_SPECS: CuratedMlxModelSpec[] = [
  {
    id: "mlx-community/gemma-3-270m-it-4bit",
    name: "Gemma 3 270M (4-bit · ~170 MB)",
    contextWindow: 32_768,
    approxBytes: 170_000_000,
  },
  {
    id: "mlx-community/Qwen2.5-0.5B-Instruct-4bit",
    name: "Qwen 2.5 0.5B (4-bit · ~300 MB)",
    contextWindow: 32_768,
    approxBytes: 300_000_000,
  },
  {
    id: "mlx-community/Qwen3-0.6B-4bit",
    name: "Qwen 3 0.6B (4-bit · ~350 MB)",
    contextWindow: 32_768,
    approxBytes: 350_000_000,
  },
  {
    id: "mlx-community/gemma-3-1b-it-4bit",
    name: "Gemma 3 1B (4-bit · ~600 MB)",
    contextWindow: 32_768,
    approxBytes: 600_000_000,
  },
  {
    id: "mlx-community/Llama-3.2-1B-Instruct-4bit",
    name: "Llama 3.2 1B (4-bit · ~700 MB)",
    contextWindow: 128_000,
    approxBytes: 700_000_000,
  },
  {
    id: "mlx-community/Qwen2.5-1.5B-Instruct-4bit",
    name: "Qwen 2.5 1.5B (4-bit · ~900 MB)",
    contextWindow: 32_768,
    approxBytes: 900_000_000,
  },
  {
    id: "Qwen/Qwen3.5-0.8B-Base",
    name: "Qwen 3.5 0.8B Base (BF16 · ~1.5 GB · Tab Light)",
    contextWindow: 262_144,
    approxBytes: 1_500_000_000,
  },
  {
    id: "mlx-community/Qwen2.5-3B-Instruct-4bit",
    name: "Qwen 2.5 3B (4-bit · ~1.8 GB)",
    contextWindow: 32_768,
    approxBytes: 1_800_000_000,
  },
  {
    id: "mlx-community/Llama-3.2-3B-Instruct-4bit",
    name: "Llama 3.2 3B (4-bit · ~1.8 GB)",
    contextWindow: 128_000,
    approxBytes: 1_800_000_000,
  },
  {
    id: "mlx-community/gemma-4-e2b-it-OptiQ-4bit",
    name: "Gemma 4 E2B Instruct (OptiQ 4-bit · ~4.3 GB · Recommended)",
    contextWindow: 131_072,
    approxBytes: 4_300_000_000,
  },
  {
    id: "mlx-community/gemma-4-e2b-it-8bit",
    name: "Gemma 4 E2B Instruct (8-bit · ~4.9 GB)",
    contextWindow: 131_072,
    approxBytes: 4_900_000_000,
  },
  {
    id: "mlx-community/gemma-4-e2b-8bit",
    name: "Gemma 4 E2B Base (8-bit · ~4.9 GB · Tab Recommended)",
    contextWindow: 131_072,
    approxBytes: 4_900_000_000,
  },
  {
    id: "mlx-community/Qwen2.5-7B-Instruct-4bit",
    name: "Qwen 2.5 7B (4-bit · ~4.3 GB)",
    contextWindow: 32_768,
    approxBytes: 4_300_000_000,
  },
  {
    id: "mlx-community/Qwen3-8B-4bit",
    name: "Qwen 3 8B (4-bit · ~4.6 GB)",
    contextWindow: 32_768,
    approxBytes: 4_600_000_000,
  },
];

export const CURATED_MLX_MODELS = CURATED_MLX_MODEL_SPECS.map((m) => m.id);

const CURATED_MLX_BY_ID = new Map(
  CURATED_MLX_MODEL_SPECS.map((spec) => [spec.id, spec]),
);

export function getCuratedMlxApproxBytes(id: string): number | null {
  return CURATED_MLX_BY_ID.get(id.trim())?.approxBytes ?? null;
}

function buildBaselineMlxModels(
  baseUrl: string,
  defaultModel: string,
): Model<"openai-completions">[] {
  const cachedIds = discoverLocalCachedMlxModels({
    extraRepoIds: CURATED_MLX_MODELS,
  });
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of [...cachedIds, ...CURATED_MLX_MODELS, defaultModel]) {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ordered.push(trimmed);
  }
  return ordered.map((id) => makeMlxModel(baseUrl, id));
}

let oauthRegistered = false;
function ensureOAuthFlowsRegistered(): void {
  if (oauthRegistered) return;
  oauthRegistered = true;
  registerBunOAuthFlows();
}

export interface PiModelsBundle {
  models: Models;
  modelRef: { provider: string; modelId: string };
}

export function normalizeProviderId(providerId: string): string {
  return providerId === "gemini" ? "google" : providerId;
}

function normalizeAnthropicBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  // @anthropic-ai/sdk appends /v1/messages itself, whereas Anvil stores /v1.
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function makeOpenAICompatModel(
  providerId: string,
  baseUrl: string,
  id: string,
): Model<"openai-completions"> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: providerId,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 128_000,
    maxTokens: 4096,
  };
}

export function isMlxBaseModel(id: string): boolean {
  const trimmed = id.trim();
  if (!trimmed) return false;
  if (/(?:^|[-_/])(it|instruct|chat)(?:$|[-_/])/i.test(trimmed)) return false;
  if (/(?:^|[-_/])base(?:$|[-_/])/i.test(trimmed)) return true;
  if (/gemma-[234]\b/i.test(trimmed)) return true;
  if (/(?:qwen2\.5|llama-3)/i.test(trimmed)) return true;
  return false;
}

function isMlxThinkingModel(id: string): boolean {
  if (isMlxBaseModel(id)) return false;
  return /qwen3(?:\.5)?|gemma-4.*-it|deepseek-r1|qwq/i.test(id);
}

function makeMlxModel(
  baseUrl: string,
  id: string,
): Model<"openai-completions"> {
  const spec = CURATED_MLX_BY_ID.get(id);
  const name = spec?.name ?? id;
  const thinking = isMlxThinkingModel(id);
  return {
    ...makeOpenAICompatModel("mlx-local", baseUrl, id),
    name,
    reasoning: thinking,
    contextWindow: spec?.contextWindow ?? 32_768,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
      ...(thinking
        ? {
            thinkingFormat: "chat-template" as const,
            chatTemplateKwargs: {
              enable_thinking: { $var: "thinking.enabled" as const },
            },
          }
        : {}),
    },
  };
}

async function fetchOpenAICompatModels(
  providerId: string,
  baseUrl: string,
  apiKey: string | undefined,
  signal: AbortSignal,
): Promise<Model<"openai-completions">[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  timeout.unref?.();
  const onParentAbort = () => controller.abort();
  signal.addEventListener("abort", onParentAbort, { once: true });
  try {
    const headers: Record<string, string> = {};
    if (apiKey?.trim()) {
      headers.authorization = `Bearer ${apiKey.trim()}`;
    }
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers,
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      data?: Array<{ id?: string; name?: string }>;
    };
    const items = Array.isArray(data.data) ? data.data : [];
    return items
      .filter((m): m is { id: string; name?: string } => typeof m?.id === "string" && m.id.trim().length > 0)
      .map((m) => ({
        ...makeOpenAICompatModel(providerId, baseUrl, m.id.trim()),
        name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id.trim(),
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onParentAbort);
  }
}

export function registerCustomAnvilProviders(
  models: MutableModels,
  settings: WorkspaceSettings,
): void {
  const mlxCfg = settings.customEndpoints?.["mlx-local"] ?? settings.providerConfigs["mlx-local"];
  const mlxBase = (mlxCfg?.baseUrl || DEFAULT_MLX_BASE_URL).trim().replace(/\/+$/, "");
  const mlxDefaultModel = mlxCfg?.model?.trim() || "mlx-community/Qwen2.5-1.5B-Instruct-4bit";
  const baselineMlxModels = buildBaselineMlxModels(mlxBase, mlxDefaultModel);
  const baselineMlxById = new Map(baselineMlxModels.map((m) => [m.id, m]));

  models.setProvider(
    createProvider({
      id: "mlx-local",
      name: "Local Apple Silicon MLX",
      baseUrl: mlxBase,
      auth: {
        apiKey: {
          name: "Optional API key",
          resolve: async ({ credential }) => {
            const key = credential?.key?.trim();
            return {
              // pi-ai's openai-completions adapter requires a non-empty apiKey
              // for the OpenAI SDK client even on keyless local servers.
              auth: { apiKey: key || "local" },
              source: "Local",
            };
          },
        },
      },
      models: baselineMlxModels,
      fetchModels: async (ctx) => {
        const key = ctx.credential?.type === "api_key" ? ctx.credential.key : undefined;
        const live = await fetchOpenAICompatModels("mlx-local", mlxBase, key, ctx.signal);
        const byId = new Map<string, Model<"openai-completions">>();
        for (const m of live) {
          const curated = baselineMlxById.get(m.id);
          byId.set(
            m.id,
            curated
              ? {
                  ...m,
                  name: curated.name,
                  contextWindow: curated.contextWindow,
                }
              : m,
          );
        }
        for (const m of baselineMlxModels) {
          if (!byId.has(m.id)) byId.set(m.id, m);
        }
        return Array.from(byId.values());
      },
      api: openAICompletionsApi(),
    }),
  );

  const oaiCfg =
    settings.customEndpoints?.["openai-compatible"] ??
    settings.providerConfigs["openai-compatible"];
  const oaiBase = (oaiCfg?.baseUrl || "https://api.openai.com/v1").trim().replace(/\/+$/, "");
  const oaiDefaultModel = oaiCfg?.model?.trim() || "gpt-4.1-mini";

  models.setProvider(
    createProvider({
      id: "openai-compatible",
      name: "Custom OpenAI-Compatible",
      baseUrl: oaiBase,
      auth: {
        apiKey: {
          name: "API key",
          login: async (interaction) => {
            interaction.signal.throwIfAborted();
            const key = await interaction.prompt({
              type: "secret",
              message: "Enter API key",
            });
            return { type: "api_key", key };
          },
          resolve: async ({ ctx, credential, signal }) => {
            signal.throwIfAborted();
            const key = credential?.key?.trim();
            if (key) {
              return { auth: { apiKey: key }, source: "stored credential" };
            }
            const envKey = await ctx.env("OPENAI_API_KEY");
            if (envKey) {
              return { auth: { apiKey: envKey }, source: "OPENAI_API_KEY" };
            }
            return undefined;
          },
        },
      },
      models: [makeOpenAICompatModel("openai-compatible", oaiBase, oaiDefaultModel)],
      fetchModels: async (ctx) => {
        const key = ctx.credential?.type === "api_key" ? ctx.credential.key : undefined;
        return fetchOpenAICompatModels("openai-compatible", oaiBase, key, ctx.signal);
      },
      api: openAICompletionsApi(),
    }),
  );
}

export function attachOpenCodeOAuth(
  models: MutableModels,
  opts?: OpenCodeOAuthOptions,
): void {
  const configs = [
    {
      id: "opencode-go",
      name: "OpenCode Go (subscription)",
      isSubscription: true,
      loginLabel: "Sign in with OpenCode",
    },
    {
      id: "opencode",
      name: "OpenCode Console",
      isSubscription: false,
      loginLabel: "Sign in with OpenCode",
    },
  ] as const;

  for (const cfg of configs) {
    const existing = models.getProvider(cfg.id);
    if (!existing) continue;
    models.setProvider({
      ...existing,
      auth: {
        ...existing.auth,
        oauth: createOpenCodeOAuth({
          ...opts,
          name: cfg.name,
          isSubscription: cfg.isSubscription,
          loginLabel: cfg.loginLabel,
        }),
      },
    });
  }
}

export function createAnvilModels(options: {
  credentials?: CredentialStore;
  modelsStore?: ModelsStore;
  settings: WorkspaceSettings;
  openCodeOAuth?: OpenCodeOAuthOptions;
}): MutableModels {
  ensureOAuthFlowsRegistered();
  const models = builtinModels({
    ...(options.credentials ? { credentials: options.credentials } : {}),
    ...(options.modelsStore ? { modelsStore: options.modelsStore } : {}),
  });
  attachOpenCodeOAuth(models, options.openCodeOAuth);
  registerCustomAnvilProviders(models, options.settings);
  return models;
}

/**
 * Resolves a (providerId, modelId) pair against the live pi-ai Models registry.
 * Transparently maps legacy `"gemini"` -> `"google"`, and creates a fallback
 * model descriptor on the provider's base API if a custom/new model ID isn't
 * yet listed in the static catalog.
 */
export function resolvePiModel(
  models: Models,
  providerId: string,
  modelId: string,
): Model<Api> | undefined {
  const targetProvider = models.getProvider(providerId)
    ? providerId
    : normalizeProviderId(providerId);
  const provider = models.getProvider(targetProvider);
  if (!provider) return undefined;

  const exact = models.getModel(targetProvider, modelId);
  if (exact) return exact;

  if (targetProvider === "mlx-local") {
    return makeMlxModel(provider.baseUrl ?? DEFAULT_MLX_BASE_URL, modelId);
  }

  const fallbackTemplate = provider.getModels()[0];
  if (fallbackTemplate) {
    return {
      ...fallbackTemplate,
      id: modelId,
      name: modelId,
    };
  }

  const firstApi = provider.chatApis?.[0];
  if (firstApi && provider.baseUrl) {
    return {
      id: modelId,
      name: modelId,
      api: firstApi,
      provider: targetProvider,
      baseUrl: provider.baseUrl,
      reasoning: false,
      input: ["text"],
      cost: ZERO_COST,
      contextWindow: 128_000,
      maxTokens: 4096,
    };
  }

  return undefined;
}

/**
 * Backwards-compatible single-slot Models bundle used by isolated unit tests.
 */
export function createPiModelsForSlot(cfg: ResolvedModelConfig): PiModelsBundle {
  const models = createModels();
  const providerId = `anvil-${cfg.provider}`;

  if (cfg.provider === "anthropic") {
    const baseUrl = normalizeAnthropicBaseUrl(cfg.baseUrl);
    const model: Model<"anthropic-messages"> = {
      id: cfg.model,
      name: cfg.model,
      api: "anthropic-messages",
      provider: providerId,
      baseUrl,
      reasoning: false,
      input: ["text"],
      cost: ZERO_COST,
      contextWindow: 200_000,
      maxTokens: 4096,
      compat: {
        supportsMidConvoSystemMessages: true,
      },
    };
    models.setProvider(
      createProvider({
        id: providerId,
        name: "Anthropic",
        baseUrl,
        auth: {
          apiKey: {
            name: "Anthropic",
            resolve: async () =>
              cfg.apiKey.trim() ? { auth: { apiKey: cfg.apiKey.trim() } } : undefined,
          },
        },
        models: [model],
        api: anthropicMessagesApi(),
      }),
    );
    return { models, modelRef: { provider: providerId, modelId: cfg.model } };
  }

  if (cfg.provider === "gemini" || cfg.provider === "google") {
    const baseUrl = cfg.baseUrl.trim().replace(/\/+$/, "");
    const model: Model<"google-generative-ai"> = {
      id: cfg.model,
      name: cfg.model,
      api: "google-generative-ai",
      provider: providerId,
      baseUrl,
      reasoning: false,
      input: ["text"],
      cost: ZERO_COST,
      contextWindow: 128_000,
      maxTokens: 4096,
    };
    models.setProvider(
      createProvider({
        id: providerId,
        name: "Google Gemini",
        baseUrl,
        auth: {
          apiKey: {
            name: "Google Gemini",
            resolve: async () =>
              cfg.apiKey.trim() ? { auth: { apiKey: cfg.apiKey.trim() } } : undefined,
          },
        },
        models: [model],
        api: googleGenerativeAIApi(),
      }),
    );
    return { models, modelRef: { provider: providerId, modelId: cfg.model } };
  }

  const baseUrl = cfg.baseUrl.trim().replace(/\/+$/, "");
  const isLocal = cfg.provider === "mlx-local";
  const model = makeOpenAICompatModel(providerId, baseUrl, cfg.model);
  models.setProvider(
    createProvider({
      id: providerId,
      name: isLocal ? "Local MLX" : "OpenAI-Compatible",
      baseUrl,
      auth: {
        apiKey: {
          name: isLocal ? "Local MLX" : "OpenAI-Compatible",
          resolve: async () => {
            if (cfg.apiKey.trim()) return { auth: { apiKey: cfg.apiKey.trim() } };
            return isLocal ? { auth: { apiKey: "local" } } : undefined;
          },
        },
      },
      models: [model],
      api: openAICompletionsApi(),
    }),
  );
  return { models, modelRef: { provider: providerId, modelId: cfg.model } };
}
