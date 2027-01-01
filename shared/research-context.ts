export function estimateTokensFromChars(chars: number): number {
  return Math.max(0, Math.ceil(chars / 4));
}

export function estimateResearchNoteTokens(
  title: string,
  markdown: string,
): number {
  const trimmedTitle = title.trim();
  const trimmedBody = markdown.trim();
  if (!trimmedTitle && !trimmedBody) return 0;
  return estimateTokensFromChars(
    `## ${trimmedTitle}\n${trimmedBody}`.length + 8,
  );
}

export function computeResearchTokenBudget(opts: {
  provider: string;
  contextWindow?: number;
}): { budgetTokens: number; hardMaxTokens: number } {
  const fallbackWindow = opts.provider === "mlx-local" ? 32_768 : 128_000;
  const contextWindow =
    opts.contextWindow && opts.contextWindow > 0
      ? opts.contextWindow
      : fallbackWindow;
  const halfWindow = Math.floor(contextWindow * 0.5);
  const cap = opts.provider === "mlx-local" ? 24_000 : 48_000;
  const budgetTokens = Math.max(2_000, Math.min(halfWindow, cap));
  const hardMaxTokens = Math.max(
    budgetTokens,
    Math.floor(contextWindow * 0.75),
  );
  return { budgetTokens, hardMaxTokens };
}

export function formatTokenCountCompact(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 1000) return `${safe}`;
  if (safe >= 10_000) return `${Math.round(safe / 1000)}k`;
  return `${(safe / 1000).toFixed(1)}k`;
}

export interface ResolvedResearchSelection<T> {
  notes: T[];
  selectedIds: string[];
  totalAvailableTokens: number;
  selectedTokens: number;
  budgetTokens: number;
  overThreshold: boolean;
  isCustomized: boolean;
  overBudget: boolean;
  truncated: boolean;
}

export function resolveResearchNoteMetaSelection<
  T extends { id: string; title: string; estimatedTokens?: number },
>(
  notes: T[],
  opts: { selectedIds?: string[] | null; budgetTokens: number },
): ResolvedResearchSelection<T> {
  const totalAvailableTokens = notes.reduce(
    (sum, n) => sum + (n.estimatedTokens ?? 0),
    0,
  );
  const overThreshold = totalAvailableTokens > opts.budgetTokens;

  if (opts.selectedIds !== undefined && opts.selectedIds !== null) {
    const allowed = new Set(opts.selectedIds);
    const picked = notes.filter((n) => allowed.has(n.id));
    const selectedTokens = picked.reduce(
      (sum, n) => sum + (n.estimatedTokens ?? 0),
      0,
    );
    return {
      notes: picked,
      selectedIds: picked.map((n) => n.id),
      totalAvailableTokens,
      selectedTokens,
      budgetTokens: opts.budgetTokens,
      overThreshold,
      isCustomized: true,
      overBudget: selectedTokens > opts.budgetTokens,
      truncated: false,
    };
  }

  if (!overThreshold) {
    return {
      notes: [...notes],
      selectedIds: notes.map((n) => n.id),
      totalAvailableTokens,
      selectedTokens: totalAvailableTokens,
      budgetTokens: opts.budgetTokens,
      overThreshold: false,
      isCustomized: false,
      overBudget: false,
      truncated: false,
    };
  }

  const picked: T[] = [];
  let used = 0;
  for (const note of notes) {
    const tokens = note.estimatedTokens ?? 0;
    if (used + tokens <= opts.budgetTokens) {
      picked.push(note);
      used += tokens;
    }
  }

  let truncated = false;
  if (picked.length === 0 && notes.length > 0) {
    picked.push(notes[0]);
    used = opts.budgetTokens;
    truncated = true;
  }

  return {
    notes: picked,
    selectedIds: picked.map((n) => n.id),
    totalAvailableTokens,
    selectedTokens: used,
    budgetTokens: opts.budgetTokens,
    overThreshold: true,
    isCustomized: false,
    overBudget: used > opts.budgetTokens,
    truncated,
  };
}

const TRUNCATION_SUFFIX = "\n\n[…truncated to fit context budget]";

function truncateNoteMarkdown(
  title: string,
  markdown: string,
  remainingTokens: number,
): string {
  const maxChars = Math.max(200, remainingTokens * 4 - title.length - 40);
  const trimmed = markdown.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}${TRUNCATION_SUFFIX}`;
}

export function selectResearchNotesForPrompt<
  T extends {
    id: string;
    title: string;
    markdown: string;
    estimatedTokens?: number;
  },
>(
  notes: T[],
  opts: {
    selectedIds?: string[] | null;
    budgetTokens: number;
    hardMaxTokens?: number;
  },
): ResolvedResearchSelection<{ id: string; title: string; markdown: string }> {
  const withTokens = notes.map((n) => ({
    note: n,
    tokens:
      n.estimatedTokens ?? estimateResearchNoteTokens(n.title, n.markdown),
  }));
  const totalAvailableTokens = withTokens.reduce(
    (sum, item) => sum + item.tokens,
    0,
  );
  const overThreshold = totalAvailableTokens > opts.budgetTokens;
  const isCustomized =
    opts.selectedIds !== undefined && opts.selectedIds !== null;

  let candidates: Array<{ note: T; tokens: number }>;
  let autoTruncatedFirst = false;

  if (isCustomized) {
    const allowed = new Set(opts.selectedIds);
    candidates = withTokens.filter((item) => allowed.has(item.note.id));
  } else if (!overThreshold) {
    candidates = withTokens;
  } else {
    candidates = [];
    let used = 0;
    for (const item of withTokens) {
      if (used + item.tokens <= opts.budgetTokens) {
        candidates.push(item);
        used += item.tokens;
      }
    }
    if (candidates.length === 0 && withTokens.length > 0) {
      candidates.push(withTokens[0]);
      autoTruncatedFirst = true;
    }
  }

  const limit = isCustomized
    ? (opts.hardMaxTokens ?? opts.budgetTokens)
    : opts.budgetTokens;

  const out: Array<{ id: string; title: string; markdown: string }> = [];
  let selectedTokens = 0;
  let truncated = false;

  for (const item of candidates) {
    const { note, tokens } = item;
    if (autoTruncatedFirst && out.length === 0) {
      const md = truncateNoteMarkdown(note.title, note.markdown, limit);
      out.push({ id: note.id, title: note.title, markdown: md });
      selectedTokens = Math.min(tokens, limit);
      truncated = md !== note.markdown.trim();
      break;
    }
    if (selectedTokens + tokens <= limit) {
      out.push({ id: note.id, title: note.title, markdown: note.markdown });
      selectedTokens += tokens;
      continue;
    }
    const remaining = limit - selectedTokens;
    if (remaining > 0 && isCustomized) {
      const md = truncateNoteMarkdown(note.title, note.markdown, remaining);
      out.push({ id: note.id, title: note.title, markdown: md });
      selectedTokens = limit;
      truncated = true;
    } else if (isCustomized) {
      truncated = true;
    }
    break;
  }

  return {
    notes: out,
    selectedIds: out.map((n) => n.id),
    totalAvailableTokens,
    selectedTokens,
    budgetTokens: opts.budgetTokens,
    overThreshold,
    isCustomized,
    overBudget: selectedTokens > opts.budgetTokens,
    truncated,
  };
}

export function formatResearchNotesBlock(
  notes: Array<{ title: string; markdown: string }>,
  headingLevel: "###" | "####" = "###",
): string {
  const sections: string[] = [];
  for (const note of notes) {
    const title = note.title.trim();
    const markdown = note.markdown.trim();
    if (!title && !markdown) continue;
    const header = `${headingLevel} ${title || "Untitled note"}`;
    sections.push(markdown ? `${header}\n${markdown}` : header);
  }
  return sections.join("\n\n");
}
