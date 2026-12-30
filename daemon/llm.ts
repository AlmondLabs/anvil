import { randomUUID } from "node:crypto";
import type { Context, Models, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type {
  ModelSlotRole,
  ReasoningEffort,
  TabProviderKind,
  WorkspaceSettings,
} from "../shared/types.ts";
import { DEFAULT_MLX_BASE_URL } from "./mlx-manager.ts";
import { normalizeProviderId, resolvePiModel } from "./pi-models.ts";

export interface ResolvedModelConfig {
  provider: TabProviderKind;
  model: string;
  baseUrl: string;
  apiKey: string;
  thinkingLevel?: ReasoningEffort;
}

export interface LlmSystemBlock {
  text: string;
  cacheControl?: "ephemeral";
}

export interface LlmRequestOptions {
  systemBlocks: LlmSystemBlock[];
  user: string;
  maxTokens: number;
  temperature: number;
  stopSequences?: string[];
  signal?: AbortSignal;
  models?: Models;
  thinkingLevel?: ReasoningEffort;
  sessionId?: string;
}

const DEFAULT_PROCESS_SESSION_ID = `anvil_${randomUUID()}`;

export interface RawCompletionOptions {
  prompt: string;
  maxTokens: number;
  temperature: number;
  stopSequences?: string[];
  pinnedPrefixChars?: number;
  signal?: AbortSignal;
}

export type LlmStreamEvent =
  | { type: "delta"; text: string }
  | {
      type: "usage";
      cachedInputTokens?: number;
      inputTokens?: number;
      outputTokens?: number;
      costUsd?: number;
    };

export interface LlmCompleteResult {
  text: string;
  cachedInputTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export function resolveModelSlot(
  settings: WorkspaceSettings,
  role: ModelSlotRole,
): ResolvedModelConfig {
  const slot =
    role === "inline" ? settings.inlineModel : settings.editorialModel;
  const provider = slot?.provider ?? settings.activeProvider;
  const cfg = settings.providerConfigs[provider] ??
    settings.providerConfigs[normalizeProviderId(provider)];
  const customBase =
    settings.customEndpoints?.[provider]?.baseUrl ??
    settings.customEndpoints?.[normalizeProviderId(provider)]?.baseUrl;
  return {
    provider,
    model: slot?.model?.trim() || cfg?.model || "",
    baseUrl:
      customBase ||
      cfg?.baseUrl ||
      (provider === "mlx-local" ? DEFAULT_MLX_BASE_URL : ""),
    apiKey: cfg?.apiKey ?? "",
    thinkingLevel: slot?.thinkingLevel,
  };
}

export function hasSlotCredentials(cfg: ResolvedModelConfig): boolean {
  return cfg.provider === "mlx-local" || cfg.apiKey.trim().length > 0;
}

export async function hasSlotCredentialsAsync(
  cfg: ResolvedModelConfig,
  models?: Models,
): Promise<boolean> {
  if (cfg.provider === "mlx-local") return true;
  if (models) {
    const targetId = models.getProvider(cfg.provider)
      ? cfg.provider
      : normalizeProviderId(cfg.provider);
    if (models.getProvider(targetId)) {
      const check = await models.checkAuth(targetId).catch(() => undefined);
      if (check) return true;
    }
  }
  return cfg.apiKey.trim().length > 0;
}

async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

      let sep = buffer.indexOf("\n\n");
      while (sep !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const dataLines: string[] = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length > 0) {
          yield dataLines.join("\n");
        }
        sep = buffer.indexOf("\n\n");
      }
    }

    const tail = buffer.trim();
    if (tail) {
      const dataLines: string[] = [];
      for (const line of tail.split("\n")) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        yield dataLines.join("\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function* streamAnthropic(
  cfg: ResolvedModelConfig,
  opts: LlmRequestOptions,
): AsyncGenerator<LlmStreamEvent> {
  const url = `${cfg.baseUrl.replace(/\/$/, "")}/messages`;
  const system = opts.systemBlocks
    .filter((b) => b.text.length > 0)
    .map((b) => ({
      type: "text" as const,
      text: b.text,
      ...(b.cacheControl ? { cache_control: { type: b.cacheControl } } : {}),
    }));

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": cfg.apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
      stream: true,
      ...(opts.stopSequences && opts.stopSequences.length > 0
        ? { stop_sequences: opts.stopSequences }
        : {}),
      system,
      messages: [{ role: "user", content: opts.user }],
    }),
    signal: opts.signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Anthropic HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream") || !res.body) {
    const data = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
      usage?: { cache_read_input_tokens?: number };
    };
    const text = data.content?.find((c) => c.type === "text")?.text ?? "";
    if (typeof data.usage?.cache_read_input_tokens === "number") {
      yield {
        type: "usage",
        cachedInputTokens: data.usage.cache_read_input_tokens,
      };
    }
    if (text) yield { type: "delta", text };
    return;
  }

  for await (const raw of parseSseStream(res.body)) {
    if (!raw || raw === "[DONE]") continue;
    let payload: {
      type?: string;
      delta?: { type?: string; text?: string };
      message?: { usage?: { cache_read_input_tokens?: number } };
    };
    try {
      payload = JSON.parse(raw);
    } catch {
      continue;
    }
    if (
      payload.type === "message_start" &&
      typeof payload.message?.usage?.cache_read_input_tokens === "number"
    ) {
      yield {
        type: "usage",
        cachedInputTokens: payload.message.usage.cache_read_input_tokens,
      };
    } else if (
      payload.type === "content_block_delta" &&
      payload.delta?.type === "text_delta" &&
      typeof payload.delta.text === "string" &&
      payload.delta.text.length > 0
    ) {
      yield { type: "delta", text: payload.delta.text };
    }
  }
}

async function* streamOpenAICompatible(
  cfg: ResolvedModelConfig,
  opts: LlmRequestOptions,
): AsyncGenerator<LlmStreamEvent> {
  const url = `${cfg.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (cfg.apiKey) {
    headers.authorization = `Bearer ${cfg.apiKey}`;
  }
  const systemText = opts.systemBlocks
    .map((b) => b.text)
    .filter(Boolean)
    .join("\n\n");

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
      stream: true,
      ...(opts.stopSequences && opts.stopSequences.length > 0
        ? { stop: opts.stopSequences }
        : {}),
      ...(cfg.provider === "mlx-local" &&
      (!opts.thinkingLevel || opts.thinkingLevel === "off")
        ? { chat_template_kwargs: { enable_thinking: false } }
        : {}),
      messages: [
        ...(systemText ? [{ role: "system", content: systemText }] : []),
        { role: "user", content: opts.user },
      ],
    }),
    signal: opts.signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenAI-compatible HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream") || !res.body) {
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens_details?: { cached_tokens?: number } };
    };
    const text = data.choices?.[0]?.message?.content ?? "";
    if (typeof data.usage?.prompt_tokens_details?.cached_tokens === "number") {
      yield {
        type: "usage",
        cachedInputTokens: data.usage.prompt_tokens_details.cached_tokens,
      };
    }
    if (text) yield { type: "delta", text };
    return;
  }

  for await (const raw of parseSseStream(res.body)) {
    if (!raw || raw === "[DONE]") continue;
    let payload: {
      choices?: Array<{ delta?: { content?: string | null } }>;
      usage?: { prompt_tokens_details?: { cached_tokens?: number } };
    };
    try {
      payload = JSON.parse(raw);
    } catch {
      continue;
    }
    const cached = payload.usage?.prompt_tokens_details?.cached_tokens;
    if (typeof cached === "number") {
      yield { type: "usage", cachedInputTokens: cached };
    }
    const delta = payload.choices?.[0]?.delta?.content;
    if (typeof delta === "string" && delta.length > 0) {
      yield { type: "delta", text: delta };
    }
  }
}

async function* streamGemini(
  cfg: ResolvedModelConfig,
  opts: LlmRequestOptions,
): AsyncGenerator<LlmStreamEvent> {
  const url = `${cfg.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(cfg.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(cfg.apiKey)}`;
  const systemText = opts.systemBlocks
    .map((b) => b.text)
    .filter(Boolean)
    .join("\n\n");

  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents: [{ role: "user", parts: [{ text: opts.user }] }],
      generationConfig: {
        temperature: opts.temperature,
        maxOutputTokens: opts.maxTokens,
        ...(opts.stopSequences && opts.stopSequences.length > 0
          ? { stopSequences: opts.stopSequences }
          : {}),
      },
    }),
    signal: opts.signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Gemini HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream") || !res.body) {
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { cachedContentTokenCount?: number };
    };
    const text =
      data.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? "")
        .join("") ?? "";
    if (typeof data.usageMetadata?.cachedContentTokenCount === "number") {
      yield {
        type: "usage",
        cachedInputTokens: data.usageMetadata.cachedContentTokenCount,
      };
    }
    if (text) yield { type: "delta", text };
    return;
  }

  for await (const raw of parseSseStream(res.body)) {
    if (!raw || raw === "[DONE]") continue;
    let payload: {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { cachedContentTokenCount?: number };
    };
    try {
      payload = JSON.parse(raw);
    } catch {
      continue;
    }
    const cached = payload.usageMetadata?.cachedContentTokenCount;
    if (typeof cached === "number") {
      yield { type: "usage", cachedInputTokens: cached };
    }
    const text =
      payload.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? "")
        .join("") ?? "";
    if (text.length > 0) {
      yield { type: "delta", text };
    }
  }
}

async function* streamViaPiModels(
  cfg: ResolvedModelConfig,
  opts: LlmRequestOptions,
): AsyncGenerator<LlmStreamEvent> {
  const models = opts.models!;
  const model = resolvePiModel(models, cfg.provider, cfg.model);
  if (!model) {
    throw new Error(`Unknown model or provider: ${cfg.provider}/${cfg.model}`);
  }
  const systemPrompt = opts.systemBlocks
    .map((b) => b.text)
    .filter(Boolean)
    .join("\n\n");
  const context: Context = {
    ...(systemPrompt ? { systemPrompt } : {}),
    messages: [
      {
        role: "user",
        content: opts.user,
        timestamp: Date.now(),
      },
    ],
  };

  const supportsTemp =
    (model.compat as { supportsTemperature?: boolean } | undefined)
      ?.supportsTemperature !== false;
  const effort = opts.thinkingLevel ?? cfg.thinkingLevel;
  const streamOpts: SimpleStreamOptions = {
    maxTokens: opts.maxTokens,
    ...(supportsTemp ? { temperature: opts.temperature } : {}),
    cacheRetention: "short",
    sessionId: opts.sessionId ?? DEFAULT_PROCESS_SESSION_ID,
    ...(effort && effort !== "off" && model.reasoning
      ? { reasoning: effort }
      : {}),
    onPayload: (payload) => {
      if (!payload || typeof payload !== "object") return payload;
      const p = payload as Record<string, unknown>;
      if (
        opts.stopSequences &&
        opts.stopSequences.length > 0 &&
        p.stop === undefined &&
        p.stop_sequences === undefined
      ) {
        if (model.api === "anthropic-messages") {
          p.stop_sequences = opts.stopSequences;
        } else if (model.api === "openai-completions") {
          p.stop = opts.stopSequences;
        }
      }
      if (model.provider === "mlx-local" && (!effort || effort === "off")) {
        const existingKwargs =
          p.chat_template_kwargs && typeof p.chat_template_kwargs === "object"
            ? (p.chat_template_kwargs as Record<string, unknown>)
            : {};
        p.chat_template_kwargs = { ...existingKwargs, enable_thinking: false };
      }
      return p;
    },
    signal: opts.signal,
  };

  const stream = models.streamSimple(model, context, streamOpts);
  for await (const ev of stream) {
    if (ev.type === "text_delta" && ev.delta) {
      yield { type: "delta", text: ev.delta };
    } else if (ev.type === "done") {
      const usage = ev.message.usage;
      if (usage) {
        yield {
          type: "usage",
          cachedInputTokens: usage.cacheRead,
          inputTokens: usage.input,
          outputTokens: usage.output,
          costUsd: usage.cost?.total,
        };
      }
    } else if (ev.type === "error") {
      throw new Error(ev.error.errorMessage || "Model request failed.");
    }
  }
}

export async function* streamProviderText(
  cfg: ResolvedModelConfig,
  opts: LlmRequestOptions,
): AsyncGenerator<LlmStreamEvent> {
  if (opts.models) {
    yield* streamViaPiModels(cfg, opts);
    return;
  }
  if (cfg.provider === "anthropic") {
    yield* streamAnthropic(cfg, opts);
    return;
  }
  if (cfg.provider === "gemini" || cfg.provider === "google") {
    yield* streamGemini(cfg, opts);
    return;
  }
  yield* streamOpenAICompatible(cfg, opts);
}

export async function completeProviderText(
  cfg: ResolvedModelConfig,
  opts: LlmRequestOptions,
): Promise<LlmCompleteResult> {
  let text = "";
  let cachedInputTokens: number | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let costUsd: number | undefined;
  for await (const ev of streamProviderText(cfg, opts)) {
    if (ev.type === "delta") {
      text += ev.text;
    } else if (ev.type === "usage") {
      if (ev.cachedInputTokens !== undefined) cachedInputTokens = ev.cachedInputTokens;
      if (ev.inputTokens !== undefined) inputTokens = ev.inputTokens;
      if (ev.outputTokens !== undefined) outputTokens = ev.outputTokens;
      if (ev.costUsd !== undefined) costUsd = ev.costUsd;
    }
  }
  return { text, cachedInputTokens, inputTokens, outputTokens, costUsd };
}

export async function* streamRawCompletion(
  cfg: ResolvedModelConfig,
  opts: RawCompletionOptions,
): AsyncGenerator<LlmStreamEvent> {
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/completions`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (cfg.apiKey.trim()) {
    headers.authorization = `Bearer ${cfg.apiKey.trim()}`;
  }
  if (
    cfg.provider === "mlx-local" &&
    typeof opts.pinnedPrefixChars === "number" &&
    opts.pinnedPrefixChars > 0
  ) {
    headers["x-anvil-pinned-prefix-chars"] = String(
      Math.floor(opts.pinnedPrefixChars),
    );
  }

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: cfg.model,
      prompt: opts.prompt,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
      stream: true,
      stream_options: { include_usage: true },
      ...(opts.stopSequences && opts.stopSequences.length > 0
        ? { stop: opts.stopSequences }
        : {}),
    }),
    signal: opts.signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Raw completion HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream") || !res.body) {
    const data = (await res.json()) as {
      choices?: Array<{ text?: string }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    const text = data.choices?.[0]?.text ?? "";
    const cached = data.usage?.prompt_tokens_details?.cached_tokens;
    if (
      typeof cached === "number" ||
      typeof data.usage?.prompt_tokens === "number" ||
      typeof data.usage?.completion_tokens === "number"
    ) {
      yield {
        type: "usage",
        ...(typeof cached === "number" ? { cachedInputTokens: cached } : {}),
        ...(typeof data.usage?.prompt_tokens === "number"
          ? { inputTokens: data.usage.prompt_tokens }
          : {}),
        ...(typeof data.usage?.completion_tokens === "number"
          ? { outputTokens: data.usage.completion_tokens }
          : {}),
      };
    }
    if (text) yield { type: "delta", text };
    return;
  }

  for await (const raw of parseSseStream(res.body)) {
    if (!raw || raw === "[DONE]") continue;
    let payload: {
      choices?: Array<{ text?: string }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    try {
      payload = JSON.parse(raw);
    } catch {
      continue;
    }
    const cached = payload.usage?.prompt_tokens_details?.cached_tokens;
    if (
      typeof cached === "number" ||
      typeof payload.usage?.prompt_tokens === "number" ||
      typeof payload.usage?.completion_tokens === "number"
    ) {
      yield {
        type: "usage",
        ...(typeof cached === "number" ? { cachedInputTokens: cached } : {}),
        ...(typeof payload.usage?.prompt_tokens === "number"
          ? { inputTokens: payload.usage.prompt_tokens }
          : {}),
        ...(typeof payload.usage?.completion_tokens === "number"
          ? { outputTokens: payload.usage.completion_tokens }
          : {}),
      };
    }
    const delta = payload.choices?.[0]?.text;
    if (typeof delta === "string" && delta.length > 0) {
      yield { type: "delta", text: delta };
    }
  }
}

export async function completeRawCompletion(
  cfg: ResolvedModelConfig,
  opts: RawCompletionOptions,
): Promise<LlmCompleteResult> {
  let text = "";
  let cachedInputTokens: number | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let costUsd: number | undefined;
  for await (const ev of streamRawCompletion(cfg, opts)) {
    if (ev.type === "delta") {
      text += ev.text;
    } else if (ev.type === "usage") {
      if (ev.cachedInputTokens !== undefined) cachedInputTokens = ev.cachedInputTokens;
      if (ev.inputTokens !== undefined) inputTokens = ev.inputTokens;
      if (ev.outputTokens !== undefined) outputTokens = ev.outputTokens;
      if (ev.costUsd !== undefined) costUsd = ev.costUsd;
    }
  }
  return { text, cachedInputTokens, inputTokens, outputTokens, costUsd };
}
