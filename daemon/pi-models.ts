import { createModels, createProvider, type Model, type Models } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { ResolvedModelConfig } from "./llm.ts";

export interface PiModelsBundle {
  models: Models;
  modelRef: { provider: string; modelId: string };
}

function normalizeAnthropicBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  // @anthropic-ai/sdk appends /v1/messages itself, whereas Anvil stores /v1.
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
}

export function createPiModelsForSlot(cfg: ResolvedModelConfig): PiModelsBundle {
  const models = createModels();
  const providerId = `anvil-${cfg.provider}`;
  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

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
      cost: zeroCost,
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
              cfg.apiKey.trim()
                ? { auth: { apiKey: cfg.apiKey.trim() } }
                : undefined,
          },
        },
        models: [model],
        api: anthropicMessagesApi(),
      }),
    );
    return { models, modelRef: { provider: providerId, modelId: cfg.model } };
  }

  if (cfg.provider === "gemini") {
    const baseUrl = cfg.baseUrl.trim().replace(/\/+$/, "");
    const model: Model<"google-generative-ai"> = {
      id: cfg.model,
      name: cfg.model,
      api: "google-generative-ai",
      provider: providerId,
      baseUrl,
      reasoning: false,
      input: ["text"],
      cost: zeroCost,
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
              cfg.apiKey.trim()
                ? { auth: { apiKey: cfg.apiKey.trim() } }
                : undefined,
          },
        },
        models: [model],
        api: googleGenerativeAIApi(),
      }),
    );
    return { models, modelRef: { provider: providerId, modelId: cfg.model } };
  }

  // openai-compatible and mlx-local
  const baseUrl = cfg.baseUrl.trim().replace(/\/+$/, "");
  const isLocal = cfg.provider === "mlx-local";
  const model: Model<"openai-completions"> = {
    id: cfg.model,
    name: cfg.model,
    api: "openai-completions",
    provider: providerId,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: zeroCost,
    contextWindow: 128_000,
    maxTokens: 4096,
  };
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
            return isLocal ? { auth: {} } : undefined;
          },
        },
      },
      models: [model],
      api: openAICompletionsApi(),
    }),
  );
  return { models, modelRef: { provider: providerId, modelId: cfg.model } };
}
