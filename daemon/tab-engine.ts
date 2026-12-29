import type { Models } from "@earendil-works/pi-ai";
import type {
  TabCompletionRequest,
  TabCompletionResponse,
  VoiceProfile,
  WorkspaceSettings,
} from "../shared/types.ts";
import {
  completeProviderText,
  completeRawCompletion,
  hasSlotCredentialsAsync,
  resolveModelSlot,
  streamProviderText,
  streamRawCompletion,
  type LlmSystemBlock,
} from "./llm.ts";
import { isMlxBaseModel } from "./pi-models.ts";

export interface BuiltTabPrompt {
  staticPrefix: string;
  documentSkeleton: string;
  dynamicTail: string;
  voiceProfile: VoiceProfile;
}

export interface BuiltBaseTabPrompt {
  prompt: string;
  strippedTrailingSpace: boolean;
  sameLineSuffix: string;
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

function stripSuffixOverlap(text: string, suffix: string): string {
  const maxCheck = Math.min(60, text.length, suffix.length);
  for (let len = maxCheck; len >= 4; len -= 1) {
    if (text.endsWith(suffix.slice(0, len))) {
      return text.slice(0, -len);
    }
  }
  return text;
}

export function buildBaseTabPrompt(
  req: TabCompletionRequest,
  settings: WorkspaceSettings,
): BuiltBaseTabPrompt {
  const voiceProfile = settings.voiceProfiles[req.postType];
  const sepIdx = req.suffix.indexOf("\n\n");
  const sameLineSuffix = sepIdx === -1 ? req.suffix : req.suffix.slice(0, sepIdx);
  const laterSections =
    sepIdx === -1 ? "" : req.suffix.slice(sepIdx + 2).trim().slice(0, 4000);

  const strippedTrailingSpace = /[ ]+$/.test(req.prefix);
  const prefixForPrompt = strippedTrailingSpace
    ? req.prefix.replace(/[ ]+$/, "")
    : req.prefix;

  const sections: string[] = [];
  if (voiceProfile.excerpts.trim().length > 0) {
    sections.push(`### Style Reference\n${voiceProfile.excerpts.trim()}`);
  }
  if (req.projectContextPack && req.projectContextPack.trim().length > 0) {
    sections.push(
      `### Project Research (${req.projectName?.trim() || "Project"})\n${req.projectContextPack.trim()}`,
    );
  }
  if (req.contextPack.trim().length > 0) {
    sections.push(`### Research Notes\n${req.contextPack.trim()}`);
  }
  if (laterSections.length > 0) {
    sections.push(`### Later Sections\n${laterSections}`);
  }
  sections.push(`### Draft\n${prefixForPrompt}`);

  return {
    prompt: sections.join("\n\n"),
    strippedTrailingSpace,
    sameLineSuffix,
    voiceProfile,
  };
}

export function cleanBaseCompletion(
  raw: string,
  strippedTrailingSpace: boolean,
  sameLineSuffix: string,
  maxWords: number,
): string {
  let text = raw.replace(/\r/g, "");
  const nlIdx = text.indexOf("\n");
  if (nlIdx !== -1) text = text.slice(0, nlIdx);

  if (strippedTrailingSpace) {
    text = text.replace(/^[ ]+/, "");
  }

  if (sameLineSuffix.trim().length > 0) {
    text = stripSuffixOverlap(text, sameLineSuffix);
    if (
      /^([,;:.!?)]|\s*[a-z])/.test(sameLineSuffix) &&
      text.trimEnd().endsWith(".")
    ) {
      text = text.trimEnd().slice(0, -1);
    }
  }

  const trimmedLeading = text.match(/^\s*/)?.[0] ?? "";
  const body = text.slice(trimmedLeading.length).trimEnd();
  if (!body) return "";
  const words = body.split(/\s+/);
  const cappedBody =
    words.length > maxWords ? trimToCleanBoundary(words, maxWords) : body;
  return (strippedTrailingSpace ? "" : trimmedLeading) + cappedBody;
}

export function cleanCompletion(
  raw: string,
  prefix: string,
  maxWords: number,
): string {
  let text = raw.replace(/\r/g, "");

  // Strip leaked reasoning blocks so thinking tags never enter Ghost Text
  text = text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "");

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

function buildSystemBlocks(
  staticPrefix: string,
  documentSkeleton: string,
): LlmSystemBlock[] {
  const blocks: LlmSystemBlock[] = [
    { text: staticPrefix, cacheControl: "ephemeral" },
  ];
  if (documentSkeleton) {
    blocks.push({ text: documentSkeleton, cacheControl: "ephemeral" });
  }
  return blocks;
}

export async function completeTab(
  req: TabCompletionRequest,
  settings: WorkspaceSettings,
  signal?: AbortSignal,
  models?: Models,
): Promise<TabCompletionResponse> {
  const start = performance.now();
  const cfg = resolveModelSlot(settings, "inline");
  const skipReason = shouldSkipCompletion(req);
  if (skipReason) {
    return {
      suggestion: "",
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: skipReason,
    };
  }

  if (!(await hasSlotCredentialsAsync(cfg, models))) {
    return {
      suggestion: "",
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: "no_api_key",
    };
  }

  const useBaseMode = cfg.provider === "mlx-local" && isMlxBaseModel(cfg.model);
  if (useBaseMode) {
    const built = buildBaseTabPrompt(req, settings);
    const maxTokens = Math.max(
      24,
      Math.min(96, built.voiceProfile.maxCompletionWords * 3),
    );
    const result = await completeRawCompletion(cfg, {
      prompt: built.prompt,
      maxTokens,
      temperature: 0.2,
      stopSequences: ["\n"],
      signal,
    });
    const suggestion = cleanBaseCompletion(
      result.text,
      built.strippedTrailingSpace,
      built.sameLineSuffix,
      built.voiceProfile.maxCompletionWords,
    );
    return {
      suggestion,
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Math.round(performance.now() - start),
      cachedInputTokens: result.cachedInputTokens,
    };
  }

  const { staticPrefix, documentSkeleton, dynamicTail, voiceProfile } =
    buildTabPrompt(req, settings);
  const maxTokens = Math.max(24, Math.min(96, voiceProfile.maxCompletionWords * 3));

  const result = await completeProviderText(cfg, {
    systemBlocks: buildSystemBlocks(staticPrefix, documentSkeleton),
    user: dynamicTail,
    maxTokens,
    temperature: 0.2,
    stopSequences: ["\n\n"],
    signal,
    models,
    thinkingLevel: cfg.thinkingLevel ?? "off",
  });

  const suggestion = cleanCompletion(
    result.text,
    req.prefix,
    voiceProfile.maxCompletionWords,
  );

  return {
    suggestion,
    provider: cfg.provider,
    model: cfg.model,
    latencyMs: Math.round(performance.now() - start),
    cachedInputTokens: result.cachedInputTokens,
  };
}

export async function streamTabCompletion(
  req: TabCompletionRequest,
  settings: WorkspaceSettings,
  onDelta: (partialSuggestion: string) => void,
  signal?: AbortSignal,
  models?: Models,
): Promise<TabCompletionResponse> {
  const start = performance.now();
  const cfg = resolveModelSlot(settings, "inline");
  const skipReason = shouldSkipCompletion(req);
  if (skipReason) {
    return {
      suggestion: "",
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: skipReason,
    };
  }

  if (!(await hasSlotCredentialsAsync(cfg, models))) {
    return {
      suggestion: "",
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Math.round(performance.now() - start),
      skippedReason: "no_api_key",
    };
  }

  const useBaseMode = cfg.provider === "mlx-local" && isMlxBaseModel(cfg.model);
  if (useBaseMode) {
    const built = buildBaseTabPrompt(req, settings);
    const maxTokens = Math.max(
      24,
      Math.min(96, built.voiceProfile.maxCompletionWords * 3),
    );
    const innerController = new AbortController();
    const onUpstreamAbort = () => innerController.abort();
    if (signal) {
      if (signal.aborted) innerController.abort();
      else signal.addEventListener("abort", onUpstreamAbort, { once: true });
    }

    let raw = "";
    let cachedInputTokens: number | undefined;
    let lastEmitted = "";
    let stoppedEarly = false;

    try {
      for await (const ev of streamRawCompletion(cfg, {
        prompt: built.prompt,
        maxTokens,
        temperature: 0.2,
        stopSequences: ["\n"],
        signal: innerController.signal,
      })) {
        if (ev.type === "usage") {
          if (ev.cachedInputTokens !== undefined) {
            cachedInputTokens = ev.cachedInputTokens;
          }
          continue;
        }
        raw += ev.text;
        const cleaned = cleanBaseCompletion(
          raw,
          built.strippedTrailingSpace,
          built.sameLineSuffix,
          built.voiceProfile.maxCompletionWords,
        );
        if (cleaned && cleaned !== lastEmitted) {
          lastEmitted = cleaned;
          onDelta(cleaned);
        }

        const wordCount = cleaned.trim().split(/\s+/).filter(Boolean).length;
        if (
          raw.includes("\n") ||
          wordCount > built.voiceProfile.maxCompletionWords + 2
        ) {
          stoppedEarly = true;
          innerController.abort();
          break;
        }
      }
    } catch (err) {
      if (!stoppedEarly) throw err;
    } finally {
      signal?.removeEventListener("abort", onUpstreamAbort);
    }

    const suggestion = cleanBaseCompletion(
      raw,
      built.strippedTrailingSpace,
      built.sameLineSuffix,
      built.voiceProfile.maxCompletionWords,
    );

    return {
      suggestion,
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Math.round(performance.now() - start),
      cachedInputTokens,
    };
  }

  const { staticPrefix, documentSkeleton, dynamicTail, voiceProfile } =
    buildTabPrompt(req, settings);
  const maxTokens = Math.max(24, Math.min(96, voiceProfile.maxCompletionWords * 3));

  const innerController = new AbortController();
  const onUpstreamAbort = () => innerController.abort();
  if (signal) {
    if (signal.aborted) innerController.abort();
    else signal.addEventListener("abort", onUpstreamAbort, { once: true });
  }

  let raw = "";
  let cachedInputTokens: number | undefined;
  let lastEmitted = "";
  let stoppedEarly = false;

  try {
    for await (const ev of streamProviderText(cfg, {
      systemBlocks: buildSystemBlocks(staticPrefix, documentSkeleton),
      user: dynamicTail,
      maxTokens,
      temperature: 0.2,
      stopSequences: ["\n\n"],
      signal: innerController.signal,
      models,
      thinkingLevel: cfg.thinkingLevel ?? "off",
    })) {
      if (ev.type === "usage") {
        if (ev.cachedInputTokens !== undefined) {
          cachedInputTokens = ev.cachedInputTokens;
        }
        continue;
      }
      raw += ev.text;
      const cleaned = cleanCompletion(
        raw,
        req.prefix,
        voiceProfile.maxCompletionWords,
      );
      if (cleaned && cleaned !== lastEmitted) {
        lastEmitted = cleaned;
        onDelta(cleaned);
      }

      const wordCount = raw.trim().split(/\s+/).filter(Boolean).length;
      if (
        raw.includes("\n\n") ||
        wordCount > voiceProfile.maxCompletionWords + 2
      ) {
        stoppedEarly = true;
        innerController.abort();
        break;
      }
    }
  } catch (err) {
    if (!stoppedEarly) throw err;
  } finally {
    signal?.removeEventListener("abort", onUpstreamAbort);
  }

  const suggestion = cleanCompletion(
    raw,
    req.prefix,
    voiceProfile.maxCompletionWords,
  );

  return {
    suggestion,
    provider: cfg.provider,
    model: cfg.model,
    latencyMs: Math.round(performance.now() - start),
    cachedInputTokens,
  };
}
