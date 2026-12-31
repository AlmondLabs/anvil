import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { buildTabPrompt, cleanCompletion } from "../daemon/tab-engine.ts";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";
import type {
  ChatMessage,
  EditDiffEntry,
  TabCompletionRequest,
  WorkspaceSettings,
} from "../shared/types.ts";

type BenchPostGroup = "long-form" | "short-form";

export interface ExportedPause {
  id: string;
  group: BenchPostGroup;
  postType: BenchPostGroup;
  label: string;
  system: string;
  user: string;
  rawPrompt: string;
  prefix: string;
  suffix: string;
  maxCompletionWords: number;
  maxTokens: number;
}

export interface BenchmarkPromptSuite {
  exportedAt: string;
  pauses: ExportedPause[];
}

interface PauseResult {
  id: string;
  group: BenchPostGroup;
  postType: BenchPostGroup;
  label?: string;
  cold: boolean;
  cache_mode: string;
  cached_prefix_tokens: number;
  prefill_tokens: number;
  prompt_tokens: number;
  gen_tokens: number;
  ttft_ms: number | null;
  clause_ms: number | null;
  total_ms: number | null;
  prompt_tps: number | null;
  gen_tps: number | null;
  peak_mem_gb: number | null;
  raw_text: string;
  leaked_thinking: boolean;
  stop_reason: string;
  error?: string;
}

interface ModelBenchmarkResult {
  label: string;
  model: string;
  mode?: "instruct" | "base";
  draft_model?: string | null;
  num_draft_tokens?: number | null;
  mlx_version?: string;
  mlx_lm_version?: string;
  device?: string;
  load_ms?: number;
  weights_mem_gb?: number;
  thinking_disabled_via?: string;
  cache_trimmable?: boolean;
  pinned_prefix_clone_supported?: boolean;
  cache_layer_types?: string[];
  error?: string;
  pauses: PauseResult[];
}

const SLOP_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "delve", regex: /\bdelv(e|es|ing|ed)\b/i },
  { label: "tapestry", regex: /\btapestry\b/i },
  { label: "underscore", regex: /\bunderscor(e|es|ed|ing)\b/i },
  { label: "fast-paced world", regex: /in today['’]s fast-paced world/i },
  { label: "not just X, it's Y", regex: /it['’]s not just\b.{1,40}\bit['’]s\b/i },
  { label: "moreover", regex: /\bmoreover\b/i },
  { label: "ultimately", regex: /\bultimately\b/i },
  { label: "let that sink in", regex: /let that sink in/i },
  { label: "here's the thing", regex: /here['’]s the thing/i },
  { label: "game-changer", regex: /game-?changer/i },
  { label: "furthermore", regex: /\bfurthermore\b/i },
];

const LONG_FORM_EXCERPTS = `Excerpt 1:
Good editing feels less like painting on a blank canvas and more like tightening a bicycle brake. Most paragraphs already have the thought inside them; the job is pulling out the slack until the lever catches right where your fingers expect it.

Excerpt 2:
When a tool tries to write the whole page for you, it steals the exact friction that tells you what you actually think. I do not want an intern handing me a polished memo full of opinions I never earned. I want a fast thumb on the spacebar that keeps my sentences moving while my attention stays on the argument.`;

const LONG_FORM_RESEARCH_DIGEST = `### Key Facts & Sources (Pinned from Loki)
- **Substack Pangram scan (July 2026):** Substack shipped a reader-facing "Scan for AI text" button powered by Pangram. Early newsletter audits showed readers immediately punish generic synthetic phrasing—especially predictable transition triads and balanced "not just X, it's Y" contrasts.
- **Latency threshold:** Anvil's product spec targets **< 300 ms** perceived Tab ghost-text latency after the ~300 ms typing-pause debounce on steady typing with a warm prompt cache.
- **Zed Zeta2 finding:** Trimming redundant prompt tokens and isolating a cache-stable prefix cut TTFT by ~50 ms and reduced prompt tokens by 1.3x.
- **Cursor Tab observation:** The magic of early Cursor Tab was not autocomplete length; it was staying in the loop—removing mechanical keystroke drag a few words or one small edit at a time.
- **Verbatim quote from research note:** "High-craft writing is continuous iterative rewriting across sections, structure, content, and media—not linear typing from start to finish."
- **Apple Silicon baseline:** Testing on an M4 Mac with 24 GB unified memory (~120 GB/s bandwidth). A 4-bit 4B dense model runs ~45–60 tok/s solo; a 2B model runs ~90–120 tok/s.
- **Local privacy constraint:** Drafts, Voice Profiles, and append-only JSONL edit trajectories stay strictly on disk inside ~/.anvil so future on-device MLX LoRA KTO/DPO training never requires uploading unfinished essays.`;

const LONG_FORM_ESSAY_HEAD = `## Why I Stopped Using Full-Draft Generators

Every six months, someone announces that writing is solved. You paste four bullet points into a box, wait eight seconds, and out slides twelve hundred words of spotless, medium-temperature prose. It reads smoothly on the first skim. Then you try to publish it under your own name, and the stomach drop hits halfway through paragraph two.

You did not think any of those thoughts. Worse, the phrasing sounds like the average of forty thousand polite essays written in the same tone. Readers have gotten frighteningly fast at sniffing that out, and in July 2026 Substack formalized the instinct by shipping its reader-facing Pangram AI scan directly inside the newsletter feed. Overnight, synthetic cadence stopped being merely boring and became a reputational liability.

The reflex response is to swear off AI while drafting altogether. Go back to a bare Markdown file, unplug the Wi-Fi, and suffer cleanly. I tried that for three weeks. It protected my voice, sure, but it also brought back all the dull mechanical friction of getting a sentence from head to screen—finishing the obvious second half of a parallel clause, recalling a stat I already researched in another thread, typing out a citation phrase I already used twice in the same piece.

## The Difference Between Ghostwriting and Momentum

Programming went through this exact fork two years earlier. Full-file generators produced plausible demos that collapsed the moment you needed to maintain a real codebase. What actually stuck for serious engineers was in-the-loop Tab autocomplete: a quiet, low-commitment ghost suggestion that finishes the next line while your brain stays firmly on the architecture.

Good essay writing works the same way, except the material is trickier. Code has a compiler that immediately flags a wrong turn. Prose only has your ear, your rhythm, and the trust you built with readers over years of showing up with a specific point of view. When a writing tool jumps ahead by three paragraphs, it breaks that feedback loop. It hands you a finished surface before you have tested whether the underlying claim holds weight.

A short inline completion changes the contract. If a ghost suggestion offers seven to twenty words right at your cursor, you can evaluate it in half a beat. If it matches the sentence already half-built in your head, you press Tab and keep rolling. If it drifts into cliché, you just keep typing right through it and it vanishes without touching your undo stack.

## Revision Is the Real Unit of Work

The myth of the blank page gets far too much airtime. Almost nobody struggles strictly with first-draft word count anymore. Real essays take shape in the messy second, third, and fourth passes—moving a paragraph up from section four, tightening a bloated transition, swapping a vague adjective for a concrete number, realizing the thesis you thought you were arguing actually sits two lines lower in the conclusion.

That is why long-context prompt caching matters more than raw parameter count. When I pause mid-sentence in section four, the model does not need to be a world-class novelist. It needs to remember the exact terms I coined in section one, the quote I pinned from my research notes, and the phrase I just deleted ten seconds ago because it sounded too stiff. Re-reading the whole essay from scratch on every pause turns a 250-millisecond nudge into a sluggish pause that breaks flow.

## Latency Rules Everything Around the Cursor

There is a hard perceptual cliff around three hundred milliseconds. Below that line, a suggestion feels like part of your own fingers thinking a half-step ahead. Above half a second, it feels like waiting for someone across the table to finish typing on their phone. Once that lag sets in, you stop pausing to check what the tool offers—and an autocomplete model you turn off after a week might as well have infinite perplexity.

On a local Mac, hitting that cliff means respecting memory bandwidth. An M4 with 24 GB of unified memory pushes around 120 GB/s, which puts a sharp ceiling on dense model size during token-by-token decoding. An 8B model sounds smarter in isolated chat benchmarks, yet waiting forty milliseconds per token leaves you staring at empty space while your thought evaporates. A tight 2B to 4B model, paired with a warm KV cache and clean non-thinking decoding, trades a tiny sliver of world knowledge for something much more valuable during drafting: instant rhythm.

## Keeping the Research Grounded Without Bloating the Prompt

Most writers already do half their thinking in scattered research threads, saved links, and side notes. Dumping raw transcripts straight into the autocomplete prompt wrecks both latency and voice. Instead, pinning those threads into a small, editable Context Pack keeps the prompt stable while you type. Facts and verbatim quotes stay frozen in Tier 1 cache, the rest of the essay sits in a cache-stable Tier 2 skeleton with the active paragraph masked out, and only the last few edits and your immediate cursor window change on every keystroke.

`;

const LONG_FORM_ESSAY_TAIL = `

## What Comes After Speed

Once local inference consistently clears the 300-millisecond bar, the bottleneck shifts from speed to taste. Generic instruction-tuned models still carry habits learned from millions of polite customer-support answers and corporate blog posts. They love words like "underscore" and "tapestry." They love wrapping up every third sentence with a neat little moral.

That is where local edit-trajectory logging quietly changes the game. Every time you accept a completion, accept only the first three words, hit Escape, or type straight over a suggestion—and settle the paragraph five seconds later—you capture an exact training signal tailored to one voice. Over a few finished essays, that small local dataset becomes the raw material for an on-device MLX LoRA adapter that learns not just what sounds fluent in general, but what you actually let stay on the page.`;

const LONG_FORM_CHAT: ChatMessage[] = [
  {
    id: "m1",
    role: "user",
    content: "Should I mention the M4 120 GB/s bandwidth ceiling explicitly, or keep this section focused on feel?",
    createdAt: "2026-12-27T08:00:00.000Z",
  },
  {
    id: "m2",
    role: "assistant",
    content: "Keep the hardware number to one concrete sentence—just enough to ground why local 2B–4B models beat slow 8B models—then return straight to writer momentum.",
    createdAt: "2026-12-27T08:00:15.000Z",
  },
  {
    id: "m3",
    role: "user",
    content: "Good call. I also want to tie Substack's Pangram scan back to why staying in control beats full-draft generators.",
    createdAt: "2026-12-27T08:01:00.000Z",
  },
];

const LONG_FORM_EDITS: EditDiffEntry[] = [
  {
    timestamp: "2026-12-27T08:02:00.000Z",
    before: "AI writing tools break flow when they are slow.",
    after: "Once that lag sets in, you stop pausing to check what the tool offers",
    blockIndex: 7,
  },
  {
    timestamp: "2026-12-27T08:02:30.000Z",
    before: "generic AI slop",
    after: "synthetic cadence",
    blockIndex: 1,
  },
];

const SHORT_FORM_RESEARCH_DIGEST = `### Research Notes (Pinned)
- Substack launched reader-facing Pangram AI text scans in July 2026.
- Target Tab latency on Apple M4 (24 GB): < 300 ms perceived after pause.
- Core angle: writers do not need another full-article button; they need fast local inline tools that preserve human rhythm.`;

const SHORT_FORM_EDITS: EditDiffEntry[] = [
  {
    timestamp: "2026-12-27T08:05:00.000Z",
    before: "Most AI writing assistants feel like outsourcing your voice.",
    after: "Most local inline tools protect your voice by staying small.",
    blockIndex: 0,
  },
];

function buildSuite(): BenchmarkPromptSuite {
  const lfSettings: WorkspaceSettings = structuredClone(DEFAULT_SETTINGS);
  lfSettings.voiceProfile.excerpts = LONG_FORM_EXCERPTS;
  const sfSettings: WorkspaceSettings = structuredClone(DEFAULT_SETTINGS);
  sfSettings.voiceProfile.excerpts =
    "Writers do not run out of words. They run out of momentum halfway through the third rewrite.";
  sfSettings.voiceProfile.maxCompletionWords = 14;

  const pauses: ExportedPause[] = [];

  // --- Long-form Pause 1 (Cold) ---
  const lfBlock1 =
    "The real test of an inline writing model is not whether it can write a clever paragraph on demand. It is whether it stays quiet when I know what I am saying and ";
  const lfDoc1 = `${LONG_FORM_ESSAY_HEAD}${lfBlock1}${LONG_FORM_ESSAY_TAIL}`;
  const lfReq1: TabCompletionRequest = {
    postId: "bench-lf-1",
    docMarkdown: lfDoc1,
    prefix: `${LONG_FORM_ESSAY_HEAD}${lfBlock1}`,
    suffix: LONG_FORM_ESSAY_TAIL,
    cursorOffset: lfBlock1.length,
    editableRegionBefore: lfBlock1,
    projectResearchDigest: LONG_FORM_RESEARCH_DIGEST,
    recentChatTurns: LONG_FORM_CHAT,
    recentEdits: LONG_FORM_EDITS,
    cadence: "standard",
  };
  const lfBuilt1 = buildTabPrompt(lfReq1, lfSettings);

  // --- Long-form Pause 2 (Warm, same active paragraph, extended by 7 words) ---
  const lfBlock2 =
    "The real test of an inline writing model is not whether it can write a clever paragraph on demand. It is whether it stays quiet when I know what I am saying and steps in with the obvious clause ";
  const lfDoc2 = `${LONG_FORM_ESSAY_HEAD}${lfBlock2}${LONG_FORM_ESSAY_TAIL}`;
  const lfReq2: TabCompletionRequest = {
    ...lfReq1,
    docMarkdown: lfDoc2,
    prefix: `${LONG_FORM_ESSAY_HEAD}${lfBlock2}`,
    suffix: LONG_FORM_ESSAY_TAIL,
    cursorOffset: lfBlock2.length,
    editableRegionBefore: lfBlock2,
  };
  const lfBuilt2 = buildTabPrompt(lfReq2, lfSettings);

  // --- Long-form Pause 3 (Warm, mid-sentence cursor with non-empty suffix) ---
  const lfPrefix3 =
    "The real test of an inline writing model is not whether it can write a clever paragraph on demand. If it lags past 300 milliseconds, it breaks your rhythm and ";
  const lfSuffix3 =
    ", which is why most writers turn full-draft generators off after a week. ";
  const lfBlock3 = `${lfPrefix3}${lfSuffix3}`;
  const lfDoc3 = `${LONG_FORM_ESSAY_HEAD}${lfBlock3}${LONG_FORM_ESSAY_TAIL}`;
  const lfReq3: TabCompletionRequest = {
    ...lfReq1,
    docMarkdown: lfDoc3,
    prefix: `${LONG_FORM_ESSAY_HEAD}${lfPrefix3}`,
    suffix: `${lfSuffix3}${LONG_FORM_ESSAY_TAIL}`,
    cursorOffset: lfPrefix3.length,
    editableRegionBefore: lfBlock3,
  };
  const lfBuilt3 = buildTabPrompt(lfReq3, lfSettings);

  if (
    lfBuilt1.staticPrefix !== lfBuilt2.staticPrefix ||
    lfBuilt1.staticPrefix !== lfBuilt3.staticPrefix ||
    lfBuilt1.documentSkeleton !== lfBuilt2.documentSkeleton ||
    lfBuilt1.documentSkeleton !== lfBuilt3.documentSkeleton
  ) {
    throw new Error(
      "Long-form Tier 1/2 cache stability invariant violated across pauses!",
    );
  }

  for (const [id, label, built, req] of [
    ["lf_cold", "Long-form Pause 1 (Cold)", lfBuilt1, lfReq1],
    ["lf_warm_continue", "Long-form Pause 2 (Warm continue)", lfBuilt2, lfReq2],
    ["lf_warm_suffix", "Long-form Pause 3 (Warm mid-sentence suffix)", lfBuilt3, lfReq3],
  ] as const) {
    const maxWords = built.voiceProfile.maxCompletionWords;
    const rawPrompt = [
      "### Style Reference",
      built.voiceProfile.excerpts.trim(),
      "",
      "### Research Notes",
      (req.projectResearchDigest ?? "").trim(),
      "",
      "### Draft",
      req.prefix,
    ].join("\n");
    pauses.push({
      id,
      group: "long-form",
      postType: "long-form",
      label,
      system: [built.staticPrefix, built.documentSkeleton].filter(Boolean).join("\n\n"),
      user: built.dynamicTail,
      rawPrompt,
      prefix: req.prefix,
      suffix: req.suffix,
      maxCompletionWords: maxWords,
      maxTokens: Math.max(24, Math.min(96, maxWords * 3)),
    });
  }

  const lfColdRaw = pauses.find((p) => p.id === "lf_cold")!.rawPrompt;
  const lfContRaw = pauses.find((p) => p.id === "lf_warm_continue")!.rawPrompt;
  if (!lfContRaw.startsWith(lfColdRaw)) {
    throw new Error("Long-form Base rawPrompt pure-append invariant violated!");
  }

  // --- Short-form Pause 1 (Cold) ---
  const sfHead =
    "Everyone wants an AI that writes their whole post in one click.\n\nSubstack shipped Pangram AI scans in July 2026. Readers can smell synthetic phrasing in half a second.\n\n";
  const sfBlock1 = "Most local inline tools protect your voice by staying small. ";
  const sfDoc1 = `${sfHead}${sfBlock1}`;
  const sfReq1: TabCompletionRequest = {
    postId: "bench-sf-1",
    docMarkdown: sfDoc1,
    prefix: sfDoc1,
    suffix: "",
    cursorOffset: sfBlock1.length,
    editableRegionBefore: sfBlock1,
    projectResearchDigest: SHORT_FORM_RESEARCH_DIGEST,
    recentChatTurns: [],
    recentEdits: SHORT_FORM_EDITS,
    cadence: "standard",
  };
  const sfBuilt1 = buildTabPrompt(sfReq1, sfSettings);

  // --- Short-form Pause 2 (Warm) ---
  const sfBlock2 =
    "Most local inline tools protect your voice by staying small. Give me ten fast words on Tab and ";
  const sfDoc2 = `${sfHead}${sfBlock2}`;
  const sfReq2: TabCompletionRequest = {
    ...sfReq1,
    docMarkdown: sfDoc2,
    prefix: sfDoc2,
    suffix: "",
    cursorOffset: sfBlock2.length,
    editableRegionBefore: sfBlock2,
  };
  const sfBuilt2 = buildTabPrompt(sfReq2, sfSettings);

  if (
    sfBuilt1.staticPrefix !== sfBuilt2.staticPrefix ||
    sfBuilt1.documentSkeleton !== sfBuilt2.documentSkeleton
  ) {
    throw new Error(
      "Short-form Tier 1/2 cache stability invariant violated across pauses!",
    );
  }

  for (const [id, label, built, req] of [
    ["sf_cold", "Short-form Pause 1 (Cold)", sfBuilt1, sfReq1],
    ["sf_warm", "Short-form Pause 2 (Warm)", sfBuilt2, sfReq2],
  ] as const) {
    const maxWords = built.voiceProfile.maxCompletionWords;
    const rawPrompt = [
      "### Style Reference",
      built.voiceProfile.excerpts.trim(),
      "",
      "### Research Notes",
      (req.projectResearchDigest ?? "").trim(),
      "",
      "### Draft",
      req.prefix,
    ].join("\n");
    pauses.push({
      id,
      group: "short-form",
      postType: "short-form",
      label,
      system: [built.staticPrefix, built.documentSkeleton].filter(Boolean).join("\n\n"),
      user: built.dynamicTail,
      rawPrompt,
      prefix: req.prefix,
      suffix: req.suffix,
      maxCompletionWords: maxWords,
      maxTokens: Math.max(24, Math.min(96, maxWords * 3)),
    });
  }

  const sfColdRaw = pauses.find((p) => p.id === "sf_cold")!.rawPrompt;
  const sfWarmRaw = pauses.find((p) => p.id === "sf_warm")!.rawPrompt;
  if (!sfWarmRaw.startsWith(sfColdRaw)) {
    throw new Error("Short-form Base rawPrompt pure-append invariant violated!");
  }

  return {
    exportedAt: new Date().toISOString(),
    pauses,
  };
}

function detectFlags(
  rawText: string,
  cleaned: string,
  prefix: string,
  leakedThinking: boolean,
): string[] {
  const flags: string[] = [];
  if (leakedThinking) flags.push("leaked-thinking");
  if (!cleaned.trim()) flags.push("empty");

  const rawTrim = rawText.trimStart();
  const tail = prefix.slice(-30).trim();
  if (tail.length >= 10 && rawTrim.toLowerCase().startsWith(tail.slice(-16).toLowerCase())) {
    flags.push("raw-echo");
  }

  for (const p of SLOP_PATTERNS) {
    if (p.regex.test(cleaned)) {
      flags.push(`slop:${p.label}`);
    }
  }
  return flags;
}

function fmtNum(val: number | null | undefined, digits = 0): string {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  return val.toFixed(digits);
}

function avg(nums: Array<number | null | undefined>): number | null {
  const valid = nums.filter((n): n is number => typeof n === "number" && !Number.isNaN(n));
  if (valid.length === 0) return null;
  return valid.reduce((a, b) => a + b, 0) / valid.length;
}

function escapeMdCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function summarize(resultsDir: string, outMarkdownPath: string) {
  const suite = buildSuite();
  const promptById = new Map(suite.pauses.map((p) => [p.id, p]));

  const files = readdirSync(resultsDir)
    .filter((f) => f.endsWith(".json"))
    .sort();

  const models: ModelBenchmarkResult[] = files.map((file) =>
    JSON.parse(readFileSync(join(resultsDir, file), "utf8")) as ModelBenchmarkResult,
  );

  const lines: string[] = [];
  lines.push("# Anvil Native MLX Tab Autocomplete Benchmark");
  lines.push("");
  lines.push(`**Generated:** ${new Date().toISOString()}`);
  lines.push(
    `**Hardware:** Apple M4 (24 GB unified memory, ~120 GB/s) · **Temperature:** \`0.2\` · **Stop:** \`\\n\\n\``,
  );
  if (models[0]?.mlx_version || models[0]?.mlx_lm_version) {
    lines.push(
      `**Stack:** \`mlx ${models[0]?.mlx_version ?? "?"}\` · \`mlx-lm ${models[0]?.mlx_lm_version ?? "?"}\` · \`${models[0]?.device ?? "gpu"}\``,
    );
  }
  lines.push("");
  lines.push("## Benchmark Prompt Setup");
  lines.push("");
  lines.push(
    "All prompts were exported directly from Anvil's real `buildTabPrompt()` and post-processed with `cleanCompletion()`:",
  );
  for (const p of suite.pauses) {
    lines.push(
      `- **\`${p.id}\`** (${p.label}): system=${p.system.length} chars, user=${p.user.length} chars, maxWords=${p.maxCompletionWords}, maxTokens=${p.maxTokens}`,
    );
  }
  lines.push("");

  // --- Summary Performance Table ---
  lines.push("## Performance & Memory Summary");
  lines.push("");
  lines.push(
    "| Config | Mode | Cache Mode | LF Cold TTFT (ms) | LF Warm TTFT (ms) | LF Warm Clause (ms) | LF Warm Total (ms) | SF Warm TTFT (ms) | SF Warm Total (ms) | Avg Gen tok/s | Peak RAM (GB) | Weights (GB) |",
  );
  lines.push(
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );

  for (const m of models) {
    const mode = m.mode ?? "instruct";
    if (m.error && m.pauses.length === 0) {
      lines.push(
        `| **${m.label}** | \`${mode}\` | ERROR: ${escapeMdCell(m.error.slice(0, 60))} | — | — | — | — | — | — | — | — | — |`,
      );
      continue;
    }
    const byId = new Map(m.pauses.map((p) => [p.id, p]));
    const lfCold = byId.get("lf_cold");
    const lfWarm = [byId.get("lf_warm_continue"), byId.get("lf_warm_suffix")].filter(
      (p): p is PauseResult => Boolean(p),
    );
    const sfWarm = byId.get("sf_warm");

    const cacheModes = Array.from(
      new Set(m.pauses.filter((p) => !p.cold).map((p) => p.cache_mode)),
    ).join(", ");
    const peakMem = Math.max(
      0,
      ...m.pauses.map((p) => p.peak_mem_gb ?? 0),
    );
    const genTps = avg(m.pauses.map((p) => p.gen_tps));

    lines.push(
      `| **${m.label}** | \`${mode}\` | \`${cacheModes || "none"}\` | ${fmtNum(lfCold?.ttft_ms)} | ${fmtNum(avg(lfWarm.map((p) => p.ttft_ms)))} | ${fmtNum(avg(lfWarm.map((p) => p.clause_ms)))} | ${fmtNum(avg(lfWarm.map((p) => p.total_ms)))} | ${fmtNum(sfWarm?.ttft_ms)} | ${fmtNum(sfWarm?.total_ms)} | ${fmtNum(genTps, 1)} | ${peakMem > 0 ? peakMem.toFixed(2) : "—"} | ${fmtNum(m.weights_mem_gb, 2)} |`,
    );
  }
  lines.push("");

  // --- Cache & Template Diagnostics ---
  lines.push("## MLX Cache & Template Diagnostics");
  lines.push("");
  lines.push(
    "| Config | Mode | Model ID | Draft Model | Trimmable? | Pinned Clone? | Thinking Disabled Via | Cache Layers | Load (ms) |",
  );
  lines.push("| --- | --- | --- | --- | :---: | :---: | --- | --- | ---: |");
  for (const m of models) {
    const mode = m.mode ?? "instruct";
    const layers = (m.cache_layer_types ?? []).join(", ") || "—";
    lines.push(
      `| **${m.label}** | \`${mode}\` | \`${m.model}\` | ${m.draft_model ? `\`${m.draft_model}\`` : "—"} | ${m.cache_trimmable === true ? "Yes" : m.cache_trimmable === false ? "No" : "—"} | ${m.pinned_prefix_clone_supported === true ? "Yes" : m.pinned_prefix_clone_supported === false ? "No" : "—"} | \`${m.thinking_disabled_via ?? "—"}\` | \`${layers}\` | ${fmtNum(m.load_ms)} |`,
    );
  }
  lines.push("");

  // --- Detailed Per-Pause Timings ---
  lines.push("## Per-Pause Detailed Metrics");
  lines.push("");
  lines.push(
    "| Config | Pause | Cache | Prompt Tok | Cached Tok | Prefill Tok | Gen Tok | TTFT (ms) | Clause (ms) | Total (ms) | Prompt tok/s | Gen tok/s | Flags |",
  );
  lines.push(
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const m of models) {
    for (const p of m.pauses) {
      const prompt = promptById.get(p.id);
      const cleaned = prompt
        ? cleanCompletion(p.raw_text, prompt.prefix, prompt.maxCompletionWords)
        : p.raw_text;
      const flags = prompt
        ? detectFlags(p.raw_text, cleaned, prompt.prefix, p.leaked_thinking)
        : [];
      lines.push(
        `| **${m.label}** | \`${p.id}\` | \`${p.cache_mode}\` | ${p.prompt_tokens} | ${p.cached_prefix_tokens} | ${p.prefill_tokens} | ${p.gen_tokens} | ${fmtNum(p.ttft_ms)} | ${fmtNum(p.clause_ms)} | ${fmtNum(p.total_ms)} | ${fmtNum(p.prompt_tps, 0)} | ${fmtNum(p.gen_tps, 1)} | ${flags.length ? flags.join(", ") : "ok"} |`,
      );
    }
  }
  lines.push("");

  // --- Side-by-Side Completions ---
  lines.push("## Side-by-Side Prose Completions (after `cleanCompletion()`)");
  lines.push("");
  for (const prompt of suite.pauses) {
    lines.push(`### \`${prompt.id}\` — ${prompt.label}`);
    lines.push("");
    const tailPreview = prompt.prefix.slice(-140).replace(/\n/g, " ");
    lines.push(`- **Prefix tail:** \`...${tailPreview}\``);
    if (prompt.suffix.trim()) {
      lines.push(`- **Suffix head:** \`${prompt.suffix.slice(0, 120).replace(/\n/g, " ")}\``);
    }
    lines.push("");
    lines.push("| Config | TTFT / Clause / Total (ms) | Cleaned Completion | Flags |");
    lines.push("| --- | --- | --- | --- |");
    for (const m of models) {
      const p = m.pauses.find((x) => x.id === prompt.id);
      if (!p) {
        lines.push(`| **${m.label}** | — | *(error / skipped)* | — |`);
        continue;
      }
      const cleaned = cleanCompletion(
        p.raw_text,
        prompt.prefix,
        prompt.maxCompletionWords,
      );
      const flags = detectFlags(p.raw_text, cleaned, prompt.prefix, p.leaked_thinking);
      lines.push(
        `| **${m.label}** | ${fmtNum(p.ttft_ms)} / ${fmtNum(p.clause_ms)} / ${fmtNum(p.total_ms)} | ${escapeMdCell(cleaned || "*(empty)*")} | ${flags.length ? flags.join(", ") : "ok"} |`,
      );
    }
    lines.push("");
  }

  mkdirSync(dirname(outMarkdownPath), { recursive: true });
  writeFileSync(outMarkdownPath, lines.join("\n"), "utf8");
  console.log(`Wrote benchmark summary to ${outMarkdownPath}`);
}

const [, , cmd, arg1, arg2] = process.argv;
if (cmd === "export" && arg1) {
  const suite = buildSuite();
  mkdirSync(dirname(arg1), { recursive: true });
  writeFileSync(arg1, JSON.stringify(suite, null, 2), "utf8");
  console.log(
    `Exported ${suite.pauses.length} pauses to ${arg1} (${suite.pauses
      .map((p) => `${p.id}:${p.system.length + p.user.length}ch`)
      .join(", ")})`,
  );
} else if (cmd === "summarize" && arg1 && arg2) {
  summarize(arg1, arg2);
} else {
  console.error(
    "Usage:\n  bun scripts/bench-mlx-prompts.ts export <outJsonPath>\n  bun scripts/bench-mlx-prompts.ts summarize <resultsDir> <outMarkdownPath>",
  );
  process.exit(1);
}
