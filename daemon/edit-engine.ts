import type { Models } from "@earendil-works/pi-ai";
import type {
  CmdKRequest,
  CmdKResponse,
  NextEditRequest,
  NextEditResponse,
  WorkspaceSettings,
} from "../shared/types.ts";
import {
  completeProviderText,
  hasSlotCredentialsAsync,
  resolveModelSlot,
} from "./llm.ts";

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

export async function predictNextEdit(
  req: NextEditRequest,
  settings: WorkspaceSettings,
  signal?: AbortSignal,
  models?: Models,
): Promise<NextEditResponse> {
  const start = performance.now();
  const cfg = resolveModelSlot(settings, "inline");

  if (req.blocks.length < 2) {
    return {
      suggestion: null,
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: "single_block",
    };
  }
  if (req.recentEdits.length === 0) {
    return {
      suggestion: null,
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: "no_recent_edits",
    };
  }
  if (!(await hasSlotCredentialsAsync(cfg, models))) {
    return {
      suggestion: null,
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: "no_api_key",
    };
  }

  const voice = settings.voiceProfiles[req.postType];
  const system = [
    "You are Anvil Next-Edit, an editor watching a writer revise a multi-section draft.",
    "Given the writer's recent edits, check if ONE OTHER block (different from activeBlockIndex) now needs a small, high-signal follow-up edit for consistency, terminology, thesis alignment, or transition.",
    'Stay silent when no clear follow-up edit is warranted—most turns should return {"none": true}.',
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

  const { text: raw } = await completeProviderText(cfg, {
    systemBlocks: [{ text: system, cacheControl: "ephemeral" }],
    user,
    maxTokens: 450,
    temperature: 0.15,
    signal,
    models,
    thinkingLevel: cfg.thinkingLevel ?? "off",
  });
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
    return { suggestion: null, provider: cfg.provider, model: cfg.model, latencyMs };
  }

  if (parsed.blockIndex === req.activeBlockIndex) {
    return {
      suggestion: null,
      provider: cfg.provider,
      model: cfg.model,
      latencyMs,
      skippedReason: "same_block",
    };
  }

  const target = req.blocks.find((b) => b.blockIndex === parsed.blockIndex);
  if (!target) {
    return {
      suggestion: null,
      provider: cfg.provider,
      model: cfg.model,
      latencyMs,
      skippedReason: "invalid_block",
    };
  }

  const proposedText = parsed.proposedText.trim();
  if (!proposedText || proposedText === target.text.trim()) {
    return {
      suggestion: null,
      provider: cfg.provider,
      model: cfg.model,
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
    provider: cfg.provider,
    model: cfg.model,
    latencyMs,
  };
}

export async function runCmdKEdit(
  req: CmdKRequest,
  settings: WorkspaceSettings,
  signal?: AbortSignal,
  models?: Models,
): Promise<CmdKResponse> {
  const start = performance.now();
  const cfg = resolveModelSlot(settings, "editorial");

  if (!req.selectedText.trim() || !req.instruction.trim()) {
    return {
      replacementText: req.selectedText,
      summary: "",
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Math.round(performance.now() - start),
      error: "Select text and enter an instruction.",
    };
  }

  if (!(await hasSlotCredentialsAsync(cfg, models))) {
    return {
      replacementText: req.selectedText,
      summary: "",
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Math.round(performance.now() - start),
      error: "No API key configured for the Editorial model. Open Settings to connect a provider.",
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

  const { text: raw } = await completeProviderText(cfg, {
    systemBlocks: [{ text: system, cacheControl: "ephemeral" }],
    user,
    maxTokens: 700,
    temperature: 0.2,
    signal,
    models,
    thinkingLevel: cfg.thinkingLevel,
  });
  const latencyMs = Math.round(performance.now() - start);
  const parsed = extractJsonObject<{
    replacementText?: string;
    summary?: string;
  }>(raw);

  if (parsed && typeof parsed.replacementText === "string") {
    return {
      replacementText: parsed.replacementText.trim(),
      summary: (parsed.summary ?? req.instruction.trim()).slice(0, 80),
      provider: cfg.provider,
      model: cfg.model,
      latencyMs,
    };
  }

  return {
    replacementText: raw.trim() || req.selectedText,
    summary: req.instruction.trim().slice(0, 80),
    provider: cfg.provider,
    model: cfg.model,
    latencyMs,
  };
}
