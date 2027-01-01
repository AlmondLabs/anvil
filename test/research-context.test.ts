import { describe, expect, it } from "bun:test";
import {
  computeResearchTokenBudget,
  estimateResearchNoteTokens,
  estimateTokensFromChars,
  formatResearchNotesBlock,
  formatTokenCountCompact,
  resolveResearchNoteMetaSelection,
  selectResearchNotesForPrompt,
} from "../shared/research-context.ts";

describe("research-context helpers", () => {
  it("estimates tokens and formats compact counts", () => {
    expect(estimateTokensFromChars(0)).toBe(0);
    expect(estimateTokensFromChars(1)).toBe(1);
    expect(estimateTokensFromChars(400)).toBe(100);
    expect(estimateResearchNoteTokens("  ", "\n")).toBe(0);
    expect(estimateResearchNoteTokens("Notes", "Hello world")).toBeGreaterThan(0);

    expect(formatTokenCountCompact(0)).toBe("0");
    expect(formatTokenCountCompact(850)).toBe("850");
    expect(formatTokenCountCompact(1250)).toBe("1.3k");
    expect(formatTokenCountCompact(10_400)).toBe("10k");
    expect(formatTokenCountCompact(24_000)).toBe("24k");
  });

  it("computes model-aware token budgets for local MLX and hosted models", () => {
    // Local MLX 32k -> 50% = 16k
    expect(
      computeResearchTokenBudget({ provider: "mlx-local", contextWindow: 32_768 }),
    ).toEqual({ budgetTokens: 16_384, hardMaxTokens: 24_576 });

    // Local MLX 128k -> capped at 24k
    expect(
      computeResearchTokenBudget({ provider: "mlx-local", contextWindow: 131_072 }),
    ).toEqual({ budgetTokens: 24_000, hardMaxTokens: 98_304 });

    // Hosted 128k -> capped at 48k
    expect(
      computeResearchTokenBudget({ provider: "anthropic", contextWindow: 128_000 }),
    ).toEqual({ budgetTokens: 48_000, hardMaxTokens: 96_000 });

    // Default fallback when contextWindow missing
    expect(computeResearchTokenBudget({ provider: "mlx-local" })).toEqual({
      budgetTokens: 16_384,
      hardMaxTokens: 24_576,
    });
    expect(computeResearchTokenBudget({ provider: "anthropic" })).toEqual({
      budgetTokens: 48_000,
      hardMaxTokens: 96_000,
    });
  });

  it("auto-selects all notes under threshold and newest-first over threshold", () => {
    const notes = [
      { id: "n1", title: "Newest", estimatedTokens: 600 },
      { id: "n2", title: "Middle", estimatedTokens: 600 },
      { id: "n3", title: "Oldest", estimatedTokens: 600 },
    ];

    const under = resolveResearchNoteMetaSelection(notes, { budgetTokens: 2000 });
    expect(under.overThreshold).toBe(false);
    expect(under.isCustomized).toBe(false);
    expect(under.selectedIds).toEqual(["n1", "n2", "n3"]);
    expect(under.selectedTokens).toBe(1800);

    const over = resolveResearchNoteMetaSelection(notes, { budgetTokens: 1300 });
    expect(over.overThreshold).toBe(true);
    expect(over.isCustomized).toBe(false);
    expect(over.selectedIds).toEqual(["n1", "n2"]);
    expect(over.selectedTokens).toBe(1200);
    expect(over.overBudget).toBe(false);
    expect(over.truncated).toBe(false);

    // First note alone exceeds budget -> picks it marked truncated
    const huge = resolveResearchNoteMetaSelection(
      [{ id: "big", title: "Big", estimatedTokens: 5000 }],
      { budgetTokens: 1000 },
    );
    expect(huge.overThreshold).toBe(true);
    expect(huge.selectedIds).toEqual(["big"]);
    expect(huge.selectedTokens).toBe(1000);
    expect(huge.truncated).toBe(true);

    // Explicit selection including []
    const none = resolveResearchNoteMetaSelection(notes, {
      selectedIds: [],
      budgetTokens: 2000,
    });
    expect(none.isCustomized).toBe(true);
    expect(none.selectedIds).toEqual([]);
    expect(none.selectedTokens).toBe(0);

    const pickOver = resolveResearchNoteMetaSelection(notes, {
      selectedIds: ["n1", "n3"],
      budgetTokens: 1000,
    });
    expect(pickOver.isCustomized).toBe(true);
    expect(pickOver.selectedIds).toEqual(["n1", "n3"]);
    expect(pickOver.overBudget).toBe(true);
  });

  it("selects and truncates full research note prompts cleanly", () => {
    const bigBody = "Fact sentence about essays. ".repeat(400); // ~11.2k chars (~2.8k tok)
    const notes = [
      { id: "newest", title: "Newest Note", markdown: bigBody },
      { id: "older", title: "Older Note", markdown: "Short older fact." },
    ];

    // Auto mode with tight budget greedily packs the older note that fits
    const autoPacked = selectResearchNotesForPrompt(notes, {
      budgetTokens: 500,
      hardMaxTokens: 1000,
    });
    expect(autoPacked.overThreshold).toBe(true);
    expect(autoPacked.truncated).toBe(false);
    expect(autoPacked.notes).toHaveLength(1);
    expect(autoPacked.notes[0].id).toBe("older");

    // Auto mode when no whole note fits picks the newest note truncated
    const autoTrunc = selectResearchNotesForPrompt([notes[0]], {
      budgetTokens: 500,
      hardMaxTokens: 1000,
    });
    expect(autoTrunc.overThreshold).toBe(true);
    expect(autoTrunc.truncated).toBe(true);
    expect(autoTrunc.notes).toHaveLength(1);
    expect(autoTrunc.notes[0].markdown).toContain("[…truncated to fit context budget]");

    // Explicit selection honors hardMaxTokens cap
    const explicit = selectResearchNotesForPrompt(notes, {
      selectedIds: ["older", "newest"],
      budgetTokens: 500,
      hardMaxTokens: 1000,
    });
    expect(explicit.isCustomized).toBe(true);
    expect(explicit.overBudget).toBe(true);
    expect(explicit.truncated).toBe(true);
    expect(explicit.notes).toHaveLength(1);
    expect(explicit.notes[0].markdown).toContain("[…truncated to fit context budget]");

    // Explicit empty selection passes nothing
    const empty = selectResearchNotesForPrompt(notes, {
      selectedIds: [],
      budgetTokens: 5000,
    });
    expect(empty.isCustomized).toBe(true);
    expect(empty.notes).toEqual([]);
  });

  it("formats research notes cleanly with chosen heading level", () => {
    const out = formatResearchNotesBlock(
      [
        { title: "  ", markdown: "  " },
        { title: "Alpha", markdown: "First fact." },
        { title: "", markdown: "Body without title." },
      ],
      "####",
    );
    expect(out).toBe(
      "#### Alpha\nFirst fact.\n\n#### Untitled note\nBody without title.",
    );
  });
});
