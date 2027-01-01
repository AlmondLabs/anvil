import type { Models } from "@earendil-works/pi-ai";
import type {
  TabCompletionRequest,
  TabCompletionResponse,
  VoiceProfile,
  WorkspaceSettings,
} from "../shared/types.ts";
import { formatResearchNotesBlock } from "../shared/research-context.ts";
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
  pinnedPrefix: string;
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

const SKELETON_MAX_CHARS = 12_000;
const LOCAL_PREFIX_TARGET_CHARS = 1_200;
const LOCAL_PREFIX_MAX_CHARS = 2_400;
const LOCAL_PREFIX_QUANTIZE_CHARS = 800;

function buildDocumentSkeleton(
  docMarkdown: string,
  editableRegionBefore?: string,
  postTitle?: string,
): string {
  const normalized = docMarkdown.replace(/\r\n/g, "\n").trim();
  const blocks = normalized
    ? normalized
        .split(/\n{2,}/)
        .map((b) => b.trim())
        .filter(Boolean)
    : [];

  const cleanTitle = postTitle?.trim() ?? "";
  if (cleanTitle) {
    const titleBlock = `# ${cleanTitle}`;
    const first = blocks[0]?.trim().toLowerCase() ?? "";
    if (
      first !== titleBlock.toLowerCase() &&
      first !== cleanTitle.toLowerCase()
    ) {
      blocks.unshift(titleBlock);
    }
  }
  if (blocks.length === 0) return "";

  const active = editableRegionBefore?.trim() ?? "";
  let activeIdx = -1;
  if (active.length >= 12) {
    activeIdx = blocks.findIndex((b) => b === active || b.includes(active));
    if (activeIdx === -1) {
      // Fallback if editableRegionBefore spans multiple blocks.
      const joined = blocks.join("\n\n");
      const idx = joined.indexOf(active);
      if (idx !== -1) {
        const masked = `${joined.slice(0, idx)}[ACTIVE BLOCK]${joined.slice(idx + active.length)}`;
        const maskedBlocks = masked
          .split(/\n{2,}/)
          .map((b) => b.trim())
          .filter(Boolean);
        activeIdx = maskedBlocks.findIndex((b) => b.includes("[ACTIVE BLOCK]"));
        blocks.splice(0, blocks.length, ...maskedBlocks);
      }
    } else {
      blocks[activeIdx] = "[ACTIVE BLOCK]";
    }
  }

  // Cap strictly on block boundaries around [ACTIVE BLOCK] so edits inside
  // the active block never shift character cutoffs in Tier 2.
  let selected: string[];
  const totalLen = blocks.reduce((sum, b) => sum + b.length + 2, 0);
  if (totalLen <= SKELETON_MAX_CHARS) {
    selected = blocks;
  } else if (activeIdx === -1) {
    selected = [];
    let used = 0;
    for (const block of blocks) {
      const next = used + block.length + (selected.length > 0 ? 2 : 0);
      if (selected.length > 0 && next > SKELETON_MAX_CHARS) break;
      selected.push(block);
      used = next;
    }
  } else {
    let left = activeIdx;
    let right = activeIdx;
    let used = blocks[activeIdx].length;
    while (left > 0 || right < blocks.length - 1) {
      const canLeft = left > 0;
      const canRight = right < blocks.length - 1;
      const leftLen = canLeft ? blocks[left - 1].length + 2 : Infinity;
      const rightLen = canRight ? blocks[right + 1].length + 2 : Infinity;
      if (canLeft && used + leftLen <= SKELETON_MAX_CHARS) {
        left -= 1;
        used += leftLen;
        if (canRight && used + rightLen <= SKELETON_MAX_CHARS) {
          right += 1;
          used += rightLen;
        }
      } else if (canRight && used + rightLen <= SKELETON_MAX_CHARS) {
        right += 1;
        used += rightLen;
      } else {
        break;
      }
    }
    selected = blocks.slice(left, right + 1);
  }

  return `## Draft Skeleton (cache-stable; active block omitted)\n${selected.join("\n\n")}`;
}

export function anchorLocalPrefix(
  prefix: string,
  targetChars = LOCAL_PREFIX_TARGET_CHARS,
  maxChars = LOCAL_PREFIX_MAX_CHARS,
): string {
  if (prefix.length <= targetChars) return prefix;

  // Walk backwards across paragraph boundaries (\n\n) so typing inside the
  // active paragraph keeps localPrefix's start offset fixed (pure-append Tier 3).
  const blockStarts: number[] = [0];
  let searchFrom = 0;
  while (true) {
    const idx = prefix.indexOf("\n\n", searchFrom);
    if (idx === -1) break;
    const nextStart = idx + 2;
    if (nextStart < prefix.length) {
      blockStarts.push(nextStart);
    }
    searchFrom = nextStart;
  }

  const activeStart = blockStarts[blockStarts.length - 1];
  const activeLen = prefix.length - activeStart;
  if (activeLen > maxChars) {
    // Active paragraph itself is very long: quantize the cut so it only shifts
    // every LOCAL_PREFIX_QUANTIZE_CHARS instead of on every keystroke.
    const rawCut = Math.max(0, prefix.length - targetChars);
    const quantized =
      Math.floor(rawCut / LOCAL_PREFIX_QUANTIZE_CHARS) *
      LOCAL_PREFIX_QUANTIZE_CHARS;
    return prefix.slice(quantized);
  }

  let chosenStart = activeStart;
  for (let i = blockStarts.length - 2; i >= 0; i -= 1) {
    const candidateStart = blockStarts[i];
    if (prefix.length - candidateStart <= targetChars) {
      chosenStart = candidateStart;
    } else {
      break;
    }
  }
  return prefix.slice(chosenStart);
}

export function buildTabPrompt(
  req: TabCompletionRequest,
  settings: WorkspaceSettings,
): BuiltTabPrompt {
  const voiceProfile = settings.voiceProfile;
  // Tier 1 (strictly cache-stable across keystrokes inside a post)
  const staticParts: string[] = [
    settings.coreTabPrompt.trim(),
    "",
    "## Voice Profile",
    `Target max continuation length: ${voiceProfile.maxCompletionWords} words.`,
    voiceProfile.styleRules.trim(),
  ];

  if (voiceProfile.excerpts.trim().length > 0) {
    staticParts.push("", "### Reference Excerpts", voiceProfile.excerpts.trim());
  }

  if (req.researchNotes && req.researchNotes.length > 0) {
    const formattedNotes = formatResearchNotesBlock(req.researchNotes, "###");
    if (formattedNotes) {
      staticParts.push("", "## Reference Notes", formattedNotes);
    }
  }

  // Tier 2 (stable while typing inside the same active paragraph)
  const documentSkeleton = buildDocumentSkeleton(
    req.docMarkdown,
    req.editableRegionBefore,
    req.postTitle,
  );

  // Tier 3 (dynamic tail)
  const tailParts: string[] = [];

  const recentEdits = req.recentEdits.slice(-5);
  if (recentEdits.length > 0) {
    tailParts.push("## Recent Edits (do not reverse)");
    for (const edit of recentEdits) {
      tailParts.push(`- Before: ${JSON.stringify(edit.before.slice(0, 160))}`);
      tailParts.push(`  After:  ${JSON.stringify(edit.after.slice(0, 160))}`);
    }
    tailParts.push("");
  }

  const localPrefix = anchorLocalPrefix(req.prefix);
  const localSuffix = req.suffix.slice(0, 400);
  const cleanTitle = req.postTitle?.trim() ?? "";
  tailParts.push("## Complete directly at <|cursor|>");
  if (cleanTitle) {
    tailParts.push(`Title: ${cleanTitle}`);
  }
  tailParts.push(`${localPrefix}<|cursor|>${localSuffix}`);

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
  const voiceProfile = settings.voiceProfile;
  const sepIdx = req.suffix.indexOf("\n\n");
  const sameLineSuffix = sepIdx === -1 ? req.suffix : req.suffix.slice(0, sepIdx);
  const laterSections =
    sepIdx === -1 ? "" : req.suffix.slice(sepIdx + 2).trim().slice(0, 4000);

  const strippedTrailingSpace = /[ ]+$/.test(req.prefix);
  const prefixForPrompt = strippedTrailingSpace
    ? req.prefix.replace(/[ ]+$/, "")
    : req.prefix;

  const sectionsBeforeDraft: string[] = [];
  if (voiceProfile.excerpts.trim().length > 0) {
    sectionsBeforeDraft.push(`### Style Reference\n${voiceProfile.excerpts.trim()}`);
  }
  if (req.researchNotes && req.researchNotes.length > 0) {
    const formattedNotes = formatResearchNotesBlock(req.researchNotes, "####");
    if (formattedNotes) {
      sectionsBeforeDraft.push(`### Reference Notes\n${formattedNotes}`);
    }
  }
  if (laterSections.length > 0) {
    sectionsBeforeDraft.push(`### Later Sections\n${laterSections}`);
  }

  const cleanTitle = req.postTitle?.trim() ?? "";
  const titlePrefix = cleanTitle ? `# ${cleanTitle}\n\n` : "";
  const lastBreak = prefixForPrompt.lastIndexOf("\n\n");
  const draftStablePrefix =
    lastBreak === -1 ? "" : prefixForPrompt.slice(0, lastBreak + 2);
  const pinnedPrefix = [
    ...sectionsBeforeDraft,
    `### Draft\n${titlePrefix}${draftStablePrefix}`,
  ].join("\n\n");

  const sections = [
    ...sectionsBeforeDraft,
    `### Draft\n${titlePrefix}${prefixForPrompt}`,
  ];

  return {
    prompt: sections.join("\n\n"),
    pinnedPrefix,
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

export type WarmPrefixPayload =
  | {
      mode: "base";
      baseUrl: string;
      prompt: string;
    }
  | {
      mode: "instruct";
      baseUrl: string;
      messages: Array<{ role: string; content: string }>;
      chatTemplateKwargs?: Record<string, unknown>;
    };

export function buildWarmPrefixPayload(
  req: TabCompletionRequest,
  settings: WorkspaceSettings,
): WarmPrefixPayload | null {
  const cfg = resolveModelSlot(settings, "inline");
  if (cfg.provider !== "mlx-local") return null;

  if (isMlxBaseModel(cfg.model)) {
    const built = buildBaseTabPrompt(req, settings);
    return {
      mode: "base",
      baseUrl: cfg.baseUrl,
      prompt: built.pinnedPrefix,
    };
  }

  const { staticPrefix, documentSkeleton } = buildTabPrompt(req, settings);
  const systemText = [staticPrefix, documentSkeleton].filter(Boolean).join("\n\n");
  return {
    mode: "instruct",
    baseUrl: cfg.baseUrl,
    messages: [
      ...(systemText ? [{ role: "system", content: systemText }] : []),
      { role: "user", content: "" },
    ],
    ...(!cfg.thinkingLevel || cfg.thinkingLevel === "off"
      ? { chatTemplateKwargs: { enable_thinking: false } }
      : {}),
  };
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
      pinnedPrefixChars: built.pinnedPrefix.length,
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
        pinnedPrefixChars: built.pinnedPrefix.length,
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
