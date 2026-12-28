import type {
  CmdKRequest,
  CmdKResponse,
  NextEditRequest,
  NextEditResponse,
  WorkspaceSettings,
} from "../shared/types.ts";

export function extractJsonObject<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  try {
    return JSON.parse(candidate) as T;
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callProviderText(
  settings: WorkspaceSettings,
  system: string,
  user: string,
  maxTokens: number,
  temperature: number,
  signal?: AbortSignal,
): Promise<string> {
  const provider = settings.activeProvider;
  const config = settings.providerConfigs[provider];

  if (provider === "anthropic") {
    const res = await fetch(`${config.baseUrl.replace(/\/$/, "")}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": config.apiKey ?? "",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: maxTokens,
        temperature,
        system: [
          {
            type: "text",
            text: system,
            cache_control: { type: "ephemeral" },
          },
        ],
        messages: [{ role: "user", content: user }],
      }),
      signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Anthropic HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
    };
    return data.content?.find((c) => c.type === "text")?.text ?? "";
  }

  if (provider === "gemini") {
    const url = `${config.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.apiKey ?? "")}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: { temperature, maxOutputTokens: maxTokens },
      }),
      signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Gemini HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  }

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
  const res = await fetch(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: config.model,
      max_tokens: maxTokens,
      temperature,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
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
  };
  return data.choices?.[0]?.message?.content ?? "";
}

export async function predictNextEdit(
  req: NextEditRequest,
  settings: WorkspaceSettings,
  signal?: AbortSignal,
): Promise<NextEditResponse> {
  const start = performance.now();
  const provider = settings.activeProvider;
  const config = settings.providerConfigs[provider];

  if (req.blocks.length < 2) {
    return {
      suggestion: null,
      provider,
      model: config.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: "single_block",
    };
  }
  if (req.recentEdits.length === 0) {
    return {
      suggestion: null,
      provider,
      model: config.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: "no_recent_edits",
    };
  }
  if (provider !== "mlx-local" && !config.apiKey?.trim()) {
    return {
      suggestion: null,
      provider,
      model: config.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: "no_api_key",
    };
  }

  const voice = settings.voiceProfiles[req.postType];
  const system = [
    "You are Anvil Next-Edit, an editor watching a writer revise a multi-section draft.",
    "Given the writer's recent edits, check if ONE OTHER block (different from activeBlockIndex) now needs a small, high-signal follow-up edit for consistency, terminology, thesis alignment, or transition.",
    "Stay silent when no clear follow-up edit is warranted—most turns should return {\"none\": true}.",
    "",
    `## Voice Profile (${voice.label})`,
    voice.styleRules.trim(),
    req.projectContextPack?.trim()
      ? `\n## Project Context Pack (${req.projectName?.trim() || "Project"})\n${req.projectContextPack.trim().slice(0, 4000)}`
      : "",
    req.contextPack.trim() ? `\n## Context Pack\n${req.contextPack.trim().slice(0, 4000)}` : "",
    "",
    "Output strict JSON ONLY (no prose, no markdown fences):",
    '- Either {"none": true}',
    '- Or {"blockIndex": <number>, "proposedText": "<full revised plain text of that block>", "reason": "<short 3-8 word reason>"}',
  ]
    .filter(Boolean)
    .join("\n");

  const blockListing = req.blocks
    .slice(0, 40)
    .map((b) => `§${b.blockIndex + 1} [blockIndex=${b.blockIndex}, ${b.type}]: ${b.text}`)
    .join("\n\n");

  const editsListing = req.recentEdits
    .slice(-5)
    .map((e) => `- Before: ${JSON.stringify(e.before.slice(0, 200))}\n  After:  ${JSON.stringify(e.after.slice(0, 200))}`)
    .join("\n");

  const user = [
    `Active block just edited: blockIndex=${req.activeBlockIndex} (§${req.activeBlockIndex + 1})`,
    "",
    "## Recent Edits",
    editsListing,
    "",
    "## Document Blocks",
    blockListing,
  ].join("\n");

  const raw = await callProviderText(settings, system, user, 450, 0.15, signal);
  const parsed = extractJsonObject<{
    none?: boolean;
    blockIndex?: number;
    proposedText?: string;
    reason?: string;
  }>(raw);

  const latencyMs = Math.round(performance.now() - start);
  if (
    !parsed ||
    parsed.none === true ||
    typeof parsed.blockIndex !== "number" ||
    typeof parsed.proposedText !== "string"
  ) {
    return { suggestion: null, provider, model: config.model, latencyMs };
  }

  if (parsed.blockIndex === req.activeBlockIndex) {
    return {
      suggestion: null,
      provider,
      model: config.model,
      latencyMs,
      skippedReason: "same_block",
    };
  }

  const target = req.blocks.find((b) => b.blockIndex === parsed.blockIndex);
  if (!target) {
    return {
      suggestion: null,
      provider,
      model: config.model,
      latencyMs,
      skippedReason: "invalid_block",
    };
  }

  const proposedText = parsed.proposedText.trim();
  if (!proposedText || proposedText === target.text.trim()) {
    return {
      suggestion: null,
      provider,
      model: config.model,
      latencyMs,
      skippedReason: "no_change",
    };
  }

  return {
    suggestion: {
      blockIndex: target.blockIndex,
      originalText: target.text,
      proposedText,
      reason: (parsed.reason ?? "follow-up consistency edit").trim().slice(0, 80),
    },
    provider,
    model: config.model,
    latencyMs,
  };
}

export async function runCmdKEdit(
  req: CmdKRequest,
  settings: WorkspaceSettings,
  signal?: AbortSignal,
): Promise<CmdKResponse> {
  const start = performance.now();
  const provider = settings.activeProvider;
  const config = settings.providerConfigs[provider];

  if (!req.selectedText.trim() || !req.instruction.trim()) {
    return {
      replacementText: req.selectedText,
      summary: "",
      provider,
      model: config.model,
      latencyMs: Math.round(performance.now() - start),
      error: "Select text and enter an instruction.",
    };
  }

  if (provider !== "mlx-local" && !config.apiKey?.trim()) {
    return {
      replacementText: req.selectedText,
      summary: "",
      provider,
      model: config.model,
      latencyMs: Math.round(performance.now() - start),
      error: "No API key configured. Open Settings to add a key or configure local MLX.",
    };
  }

  const voice = settings.voiceProfiles[req.postType];
  const system = [
    "You are Anvil ⌘K, a surgical inline rewrite assistant.",
    "Rewrite ONLY the provided selected text according to the writer's instruction.",
    "Preserve the writer's voice, factual accuracy, and plain human phrasing. Keep unaffected words intact so diffs stay minimal and clean.",
    "",
    `## Voice Profile (${voice.label})`,
    voice.styleRules.trim(),
    voice.excerpts.trim() ? `\n### Reference Excerpts\n${voice.excerpts.trim()}` : "",
    req.projectContextPack?.trim()
      ? `\n## Project Context Pack (${req.projectName?.trim() || "Project"})\n${req.projectContextPack.trim().slice(0, 5000)}`
      : "",
    req.contextPack.trim() ? `\n## Context Pack\n${req.contextPack.trim().slice(0, 5000)}` : "",
    "",
    'Output strict JSON ONLY: {"replacementText": "<rewritten plain text>", "summary": "<short 3-8 word summary of change>"}',
  ]
    .filter(Boolean)
    .join("\n");

  const recentChat = req.recentChatTurns
    .slice(-4)
    .map((m) => `${m.role === "user" ? "Writer" : "Chat"}: ${m.content.slice(0, 300)}`)
    .join("\n");

  const user = [
    `Instruction: ${req.instruction.trim()}`,
    "",
    "Selected text to rewrite:",
    req.selectedText,
    recentChat ? `\nRecent ideation chat:\n${recentChat}` : "",
    req.docMarkdown.trim() ? `\nSurrounding draft context:\n${req.docMarkdown.slice(0, 6000)}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const raw = await callProviderText(settings, system, user, 700, 0.2, signal);
  const latencyMs = Math.round(performance.now() - start);
  const parsed = extractJsonObject<{
    replacementText?: string;
    summary?: string;
  }>(raw);

  if (parsed && typeof parsed.replacementText === "string") {
    return {
      replacementText: parsed.replacementText.trim(),
      summary: (parsed.summary ?? req.instruction.trim()).slice(0, 80),
      provider,
      model: config.model,
      latencyMs,
    };
  }

  return {
    replacementText: raw.trim() || req.selectedText,
    summary: req.instruction.trim().slice(0, 80),
    provider,
    model: config.model,
    latencyMs,
  };
}
