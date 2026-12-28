import type {
  TabCompletionRequest,
  TabCompletionResponse,
  VoiceProfile,
  WorkspaceSettings,
} from "../shared/types.ts";

export interface BuiltTabPrompt {
  staticPrefix: string;
  documentSkeleton: string;
  dynamicTail: string;
  voiceProfile: VoiceProfile;
}

export function shouldSkipCompletion(req: TabCompletionRequest): string | null {
  if (req.cadence === "off") return "cadence_off";
  if (req.prefix.trim().length === 0) return "empty_prefix";

  // Never interrupt mid-word editing when cursor sits inside an alphanumeric token
  const charBefore = req.prefix.slice(-1);
  const charAfter = req.suffix.slice(0, 1);
  if (/[A-Za-z0-9]/.test(charBefore) && /[A-Za-z0-9]/.test(charAfter)) {
    return "mid_word";
  }

  // In quiet mode, only trigger after whitespace or sentence/clause punctuation
  if (req.cadence === "quiet" && !/[\s.,;:!?—–\-)\]"'”’]$/.test(charBefore)) {
    return "quiet_boundary";
  }

  return null;
}

function buildDocumentSkeleton(
  docMarkdown: string,
  editableRegionBefore?: string,
): string {
  const capped = docMarkdown.slice(0, 12000).trim();
  if (!capped) return "";

  const active = editableRegionBefore?.trim() ?? "";
  let skeleton = capped;
  if (active.length >= 12) {
    const idx = skeleton.indexOf(active);
    if (idx !== -1) {
      skeleton =
        `${skeleton.slice(0, idx)}[ACTIVE BLOCK]${skeleton.slice(idx + active.length)}`;
    }
  }

  return `## Draft Skeleton (cache-stable; active block omitted)\n${skeleton}`;
}

export function buildTabPrompt(
  req: TabCompletionRequest,
  settings: WorkspaceSettings,
): BuiltTabPrompt {
  const voiceProfile = settings.voiceProfiles[req.postType];
  // Tier 1 (strictly cache-stable across keystrokes inside a post)
  const staticParts: string[] = [
    settings.coreTabPrompt.trim(),
    "",
    `## Voice Profile (${voiceProfile.label})`,
    `Target max continuation length: ${voiceProfile.maxCompletionWords} words.`,
    voiceProfile.styleRules.trim(),
  ];

  if (voiceProfile.excerpts.trim().length > 0) {
    staticParts.push("", "### Reference Excerpts", voiceProfile.excerpts.trim());
  }

  if (req.projectContextPack && req.projectContextPack.trim().length > 0) {
    staticParts.push(
      "",
      `## Project Context Pack (${req.projectName?.trim() || "Project"}, shared across drafts)`,
      req.projectContextPack.trim(),
    );
  }

  if (req.contextPack.trim().length > 0) {
    staticParts.push(
      "",
      "## Draft Context Pack (cache-stable)",
      req.contextPack.trim(),
    );
  }

  // Tier 2 (stable while typing inside the same active paragraph)
  const documentSkeleton = buildDocumentSkeleton(
    req.docMarkdown,
    req.editableRegionBefore,
  );

  // Tier 3 (dynamic tail)
  const tailParts: string[] = [];

  const recentChat = req.recentChatTurns.slice(-6);
  if (recentChat.length > 0) {
    tailParts.push("## Recent Ideation Chat");
    for (const msg of recentChat) {
      tailParts.push(
        `${msg.role === "user" ? "Writer" : "Chat"}: ${msg.content.slice(0, 400)}`,
      );
    }
    tailParts.push("");
  }

  const recentEdits = req.recentEdits.slice(-5);
  if (recentEdits.length > 0) {
    tailParts.push("## Recent Edits (do not reverse)");
    for (const edit of recentEdits) {
      tailParts.push(`- Before: ${JSON.stringify(edit.before.slice(0, 160))}`);
      tailParts.push(`  After:  ${JSON.stringify(edit.after.slice(0, 160))}`);
    }
    tailParts.push("");
  }

  const localPrefix = req.prefix.slice(-1200);
  const localSuffix = req.suffix.slice(0, 400);
  tailParts.push(
    "## Complete directly at <|cursor|>",
    `${localPrefix}<|cursor|>${localSuffix}`,
  );

  return {
    staticPrefix: staticParts.join("\n"),
    documentSkeleton,
    dynamicTail: tailParts.join("\n"),
    voiceProfile,
  };
}

function stripPrefixOverlap(text: string, prefix: string): string {
  const maxCheck = Math.min(60, prefix.length, text.length);
  for (let len = maxCheck; len >= 6; len -= 1) {
    const tail = prefix.slice(-len);
    if (text.startsWith(tail)) {
      return text.slice(len);
    }
  }
  return text;
}

function trimToCleanBoundary(words: string[], maxWords: number): string {
  const slice = words.slice(0, maxWords);
  // Prefer ending at sentence or clause punctuation if present in the second half.
  const minIdx = Math.floor(slice.length / 2);
  for (let i = slice.length - 1; i >= minIdx; i -= 1) {
    if (/[.!?;:,—]$/.test(slice[i])) {
      return slice.slice(0, i + 1).join(" ");
    }
  }
  return slice.join(" ");
}

export function cleanCompletion(
  raw: string,
  prefix: string,
  maxWords: number,
): string {
  let text = raw.replace(/\r/g, "");

  // Strip accidental code fences or cursor markers
  text = text.replace(/^```[\w-]*\n?/, "").replace(/\n?```$/, "");
  text = text.replaceAll("<|cursor|>", "");

  // Strip wrapping quotes if the model quoted the entire completion
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1);
  }

  // Stop at the first blank line so Tab stays short and focused
  const blankIdx = text.indexOf("\n\n");
  if (blankIdx !== -1) text = text.slice(0, blankIdx);
  text = text.replace(/\n+/g, " ");

  // Remove any accidental echo of the tail of prefix (full or partial overlap)
  text = stripPrefixOverlap(text, prefix);

  // Cap runaway word count cleanly
  const trimmedLeading = text.match(/^\s*/)?.[0] ?? "";
  const body = text.slice(trimmedLeading.length).trimEnd();
  if (!body) return "";
  const words = body.split(/\s+/);
  const cappedBody =
    words.length > maxWords ? trimToCleanBoundary(words, maxWords) : body;

  // Avoid double leading space when prefix already ends in whitespace
  if (/\s$/.test(prefix) && trimmedLeading.length > 0) {
    return cappedBody;
  }

  return trimmedLeading + cappedBody;
}

async function fetchAnthropic(
  baseUrl: string,
  apiKey: string,
  model: string,
  staticPrefix: string,
  documentSkeleton: string,
  dynamicTail: string,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<{ text: string; cachedInputTokens?: number }> {
  const url = `${baseUrl.replace(/\/$/, "")}/messages`;
  const systemBlocks: Array<{
    type: "text";
    text: string;
    cache_control: { type: "ephemeral" };
  }> = [
    {
      type: "text",
      text: staticPrefix,
      cache_control: { type: "ephemeral" },
    },
  ];
  if (documentSkeleton) {
    systemBlocks.push({
      type: "text",
      text: documentSkeleton,
      cache_control: { type: "ephemeral" },
    });
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      temperature: 0.2,
      stop_sequences: ["\n\n"],
      system: systemBlocks,
      messages: [{ role: "user", content: dynamicTail }],
    }),
    signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Anthropic HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    content?: Array<{ type: string; text?: string }>;
    usage?: { cache_read_input_tokens?: number };
  };
  const text = data.content?.find((c) => c.type === "text")?.text ?? "";
  return {
    text,
    cachedInputTokens: data.usage?.cache_read_input_tokens,
  };
}

async function fetchOpenAICompatible(
  baseUrl: string,
  apiKey: string | undefined,
  model: string,
  staticPrefix: string,
  documentSkeleton: string,
  dynamicTail: string,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<{ text: string; cachedInputTokens?: number }> {
  const url = `${baseUrl.replace(/\/$/, "")}/chat/completions`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  const systemText = [staticPrefix, documentSkeleton].filter(Boolean).join("\n\n");
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      temperature: 0.2,
      stop: ["\n\n"],
      messages: [
        { role: "system", content: systemText },
        { role: "user", content: dynamicTail },
      ],
    }),
    signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenAI-compatible HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens_details?: { cached_tokens?: number } };
  };
  return {
    text: data.choices?.[0]?.message?.content ?? "",
    cachedInputTokens: data.usage?.prompt_tokens_details?.cached_tokens,
  };
}

async function fetchGemini(
  baseUrl: string,
  apiKey: string,
  model: string,
  staticPrefix: string,
  documentSkeleton: string,
  dynamicTail: string,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<{ text: string; cachedInputTokens?: number }> {
  const url = `${baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const systemText = [staticPrefix, documentSkeleton].filter(Boolean).join("\n\n");
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemText }] },
      contents: [{ role: "user", parts: [{ text: dynamicTail }] }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: maxTokens,
        stopSequences: ["\n\n"],
      },
    }),
    signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Gemini HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    usageMetadata?: { cachedContentTokenCount?: number };
  };
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  return {
    text,
    cachedInputTokens: data.usageMetadata?.cachedContentTokenCount,
  };
}

export async function completeTab(
  req: TabCompletionRequest,
  settings: WorkspaceSettings,
  signal?: AbortSignal,
): Promise<TabCompletionResponse> {
  const start = performance.now();
  const provider = settings.activeProvider;
  const config = settings.providerConfigs[provider];
  const skipReason = shouldSkipCompletion(req);
  if (skipReason) {
    return {
      suggestion: "",
      provider,
      model: config.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: skipReason,
    };
  }

  if (provider !== "mlx-local" && !config.apiKey?.trim()) {
    return {
      suggestion: "",
      provider,
      model: config.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: "no_api_key",
    };
  }

  const { staticPrefix, documentSkeleton, dynamicTail, voiceProfile } =
    buildTabPrompt(req, settings);
  const maxTokens = Math.max(24, Math.min(96, voiceProfile.maxCompletionWords * 3));

  let result: { text: string; cachedInputTokens?: number };
  if (provider === "anthropic") {
    result = await fetchAnthropic(
      config.baseUrl,
      config.apiKey ?? "",
      config.model,
      staticPrefix,
      documentSkeleton,
      dynamicTail,
      maxTokens,
      signal,
    );
  } else if (provider === "gemini") {
    result = await fetchGemini(
      config.baseUrl,
      config.apiKey ?? "",
      config.model,
      staticPrefix,
      documentSkeleton,
      dynamicTail,
      maxTokens,
      signal,
    );
  } else {
    result = await fetchOpenAICompatible(
      config.baseUrl,
      config.apiKey || undefined,
      config.model,
      staticPrefix,
      documentSkeleton,
      dynamicTail,
      maxTokens,
      signal,
    );
  }

  const suggestion = cleanCompletion(
    result.text,
    req.prefix,
    voiceProfile.maxCompletionWords,
  );

  return {
    suggestion,
    provider,
    model: config.model,
    latencyMs: Math.round(performance.now() - start),
    cachedInputTokens: result.cachedInputTokens,
  };
}
