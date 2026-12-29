import { describe, expect, it } from "bun:test";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";
import {
  completeProviderText,
  completeRawCompletion,
  hasSlotCredentials,
  resolveModelSlot,
  streamProviderText,
} from "../daemon/llm.ts";

function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(`data: ${ev}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

describe("daemon/llm", () => {
  it("resolves independent inline and editorial model slots sharing provider configs", () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      inlineModel: { provider: "mlx-local" as const, model: "qwen-1.5b" },
      editorialModel: { provider: "anthropic" as const, model: "claude-sonnet-4-5" },
      providerConfigs: {
        ...DEFAULT_SETTINGS.providerConfigs,
        anthropic: {
          ...DEFAULT_SETTINGS.providerConfigs.anthropic,
          apiKey: "sk-ant-test",
        },
      },
    };
    const inlineCfg = resolveModelSlot(settings, "inline");
    expect(inlineCfg.provider).toBe("mlx-local");
    expect(inlineCfg.model).toBe("qwen-1.5b");
    expect(hasSlotCredentials(inlineCfg)).toBe(true);

    const editorialCfg = resolveModelSlot(settings, "editorial");
    expect(editorialCfg.provider).toBe("anthropic");
    expect(editorialCfg.model).toBe("claude-sonnet-4-5");
    expect(editorialCfg.apiKey).toBe("sk-ant-test");
    expect(hasSlotCredentials(editorialCfg)).toBe(true);
  });

  it("streams Anthropic SSE with cache_control and cache_read_input_tokens", async () => {
    const origFetch = globalThis.fetch;
    let capturedBody: {
      stream?: boolean;
      system?: Array<{ cache_control?: unknown }>;
    } | null = null;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as {
        stream?: boolean;
        system?: Array<{ cache_control?: unknown }>;
      };
      return sseResponse([
        JSON.stringify({
          type: "message_start",
          message: { usage: { cache_read_input_tokens: 1200 } },
        }),
        JSON.stringify({
          type: "content_block_delta",
          delta: { type: "text_delta", text: "clear " },
        }),
        JSON.stringify({
          type: "content_block_delta",
          delta: { type: "text_delta", text: "momentum." },
        }),
      ]);
    }) as unknown as typeof fetch;

    try {
      const deltas: string[] = [];
      let cached: number | undefined;
      for await (const ev of streamProviderText(
        {
          provider: "anthropic",
          model: "claude-3-5-haiku-latest",
          baseUrl: "https://api.anthropic.com/v1",
          apiKey: "sk-test",
        },
        {
          systemBlocks: [{ text: "prefix", cacheControl: "ephemeral" }],
          user: "prompt",
          maxTokens: 32,
          temperature: 0.2,
        },
      )) {
        if (ev.type === "delta") deltas.push(ev.text);
        else if (ev.type === "usage") cached = ev.cachedInputTokens;
      }

      expect(deltas).toEqual(["clear ", "momentum."]);
      expect(cached).toBe(1200);
      expect(capturedBody).not.toBeNull();
      expect(capturedBody!.stream).toBe(true);
      expect(capturedBody!.system?.[0]?.cache_control).toEqual({
        type: "ephemeral",
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("streams OpenAI-compatible and Gemini SSE and falls back cleanly for JSON responses", async () => {
    const origFetch = globalThis.fetch;

    try {
      // OpenAI-compatible SSE
      globalThis.fetch = (async () =>
        sseResponse([
          JSON.stringify({ choices: [{ delta: { content: "crisp " } }] }),
          JSON.stringify({
            choices: [{ delta: { content: "prose." } }],
            usage: { prompt_tokens_details: { cached_tokens: 64 } },
          }),
          "[DONE]",
        ])) as unknown as typeof fetch;

      const oai = await completeProviderText(
        {
          provider: "openai-compatible",
          model: "gpt-4.1-mini",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-oai",
        },
        {
          systemBlocks: [{ text: "sys" }],
          user: "u",
          maxTokens: 32,
          temperature: 0.2,
        },
      );
      expect(oai).toEqual({ text: "crisp prose.", cachedInputTokens: 64 });

      // Gemini SSE
      let geminiUrl = "";
      globalThis.fetch = (async (input: string | URL | Request) => {
        geminiUrl = String(input);
        return sseResponse([
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "sharp " }] } }],
          }),
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "draft." }] } }],
            usageMetadata: { cachedContentTokenCount: 32 },
          }),
        ]);
      }) as unknown as typeof fetch;

      const gem = await completeProviderText(
        {
          provider: "gemini",
          model: "gemini-2.5-flash-lite",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          apiKey: "gem-key",
        },
        {
          systemBlocks: [{ text: "sys" }],
          user: "u",
          maxTokens: 32,
          temperature: 0.2,
        },
      );
      expect(geminiUrl).toContain("streamGenerateContent?alt=sse");
      expect(gem).toEqual({ text: "sharp draft.", cachedInputTokens: 32 });

      // Non-streaming JSON fallback + MLX thinking disabled + stop sequences forwarded
      let capturedMlxBody: {
        chat_template_kwargs?: { enable_thinking?: boolean };
        stop?: string[];
      } | null = null;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        capturedMlxBody = JSON.parse(String(init?.body ?? "{}")) as {
          chat_template_kwargs?: { enable_thinking?: boolean };
          stop?: string[];
        };
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "json fallback" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      const fallback = await completeProviderText(
        {
          provider: "mlx-local",
          model: "qwen",
          baseUrl: "http://127.0.0.1:8080/v1",
          apiKey: "",
          thinkingLevel: "off",
        },
        {
          systemBlocks: [],
          user: "u",
          maxTokens: 32,
          temperature: 0.2,
          stopSequences: ["\n\n"],
        },
      );
      expect(fallback.text).toBe("json fallback");
      expect(capturedMlxBody!.chat_template_kwargs).toEqual({
        enable_thinking: false,
      });
      expect(capturedMlxBody!.stop).toEqual(["\n\n"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("streams and falls back cleanly on /v1/completions for Base models", async () => {
    const origFetch = globalThis.fetch;
    try {
      let seenUrl = "";
      let seenBody: {
        prompt?: string;
        stop?: string[];
        stream_options?: { include_usage?: boolean };
      } | null = null;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(input);
        seenBody = JSON.parse(String(init?.body ?? "{}")) as {
          prompt?: string;
          stop?: string[];
          stream_options?: { include_usage?: boolean };
        };
        return sseResponse([
          JSON.stringify({ choices: [{ text: " crisp" }] }),
          JSON.stringify({
            choices: [{ text: " prose." }],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 2,
              prompt_tokens_details: { cached_tokens: 96 },
            },
          }),
          "[DONE]",
        ]);
      }) as unknown as typeof fetch;

      const sseRes = await completeRawCompletion(
        {
          provider: "mlx-local",
          model: "mlx-community/gemma-4-e2b-8bit",
          baseUrl: "http://127.0.0.1:42425/v1",
          apiKey: "",
        },
        {
          prompt: "### Draft\nWriting needs",
          maxTokens: 32,
          temperature: 0.2,
          stopSequences: ["\n"],
        },
      );
      expect(seenUrl).toBe("http://127.0.0.1:42425/v1/completions");
      expect(seenBody!.prompt).toBe("### Draft\nWriting needs");
      expect(seenBody!.stop).toEqual(["\n"]);
      expect(seenBody!.stream_options).toEqual({ include_usage: true });
      expect(sseRes).toEqual({
        text: " crisp prose.",
        cachedInputTokens: 96,
        inputTokens: 120,
        outputTokens: 2,
        costUsd: undefined,
      });

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [{ text: " json raw" }],
            usage: { prompt_tokens_details: { cached_tokens: 10 } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch;
      const jsonRes = await completeRawCompletion(
        {
          provider: "mlx-local",
          model: "mlx-community/gemma-4-e2b-8bit",
          baseUrl: "http://127.0.0.1:42425/v1",
          apiKey: "",
        },
        {
          prompt: "### Draft\nHello",
          maxTokens: 16,
          temperature: 0.2,
        },
      );
      expect(jsonRes.text).toBe(" json raw");
      expect(jsonRes.cachedInputTokens).toBe(10);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
