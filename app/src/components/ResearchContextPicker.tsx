import { useMemo } from "react";
import { BookOpen } from "lucide-react";
import {
  computeResearchTokenBudget,
  formatTokenCountCompact,
  resolveResearchNoteMetaSelection,
} from "../../../shared/research-context.ts";
import type { ResearchNoteMeta } from "../../../shared/types.ts";
import { cn } from "../lib/utils.ts";
import { Checkbox } from "./ui/checkbox.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { SimpleTooltip } from "./ui/tooltip.tsx";

interface ResearchContextPickerProps {
  notes: ResearchNoteMeta[];
  selectedNoteIds?: string[];
  inlineProvider: string;
  inlineContextWindow?: number;
  onChangeSelectedNoteIds: (noteIds: string[] | null) => void;
}

export function ResearchContextPicker({
  notes,
  selectedNoteIds,
  inlineProvider,
  inlineContextWindow,
  onChangeSelectedNoteIds,
}: ResearchContextPickerProps) {
  const { budgetTokens } = useMemo(
    () =>
      computeResearchTokenBudget({
        provider: inlineProvider,
        contextWindow: inlineContextWindow,
      }),
    [inlineProvider, inlineContextWindow],
  );

  const selection = useMemo(
    () =>
      resolveResearchNoteMetaSelection(notes, {
        selectedIds: selectedNoteIds,
        budgetTokens,
      }),
    [notes, selectedNoteIds, budgetTokens],
  );

  if (notes.length === 0 || (!selection.overThreshold && !selection.isCustomized)) {
    return null;
  }

  const selectedSet = new Set(selection.selectedIds);
  const needsAttention =
    selection.overBudget || (!selection.isCustomized && selection.overThreshold);
  const pct =
    budgetTokens > 0
      ? Math.min(100, (selection.selectedTokens / budgetTokens) * 100)
      : 0;
  const tooltipText = `~${formatTokenCountCompact(selection.selectedTokens)} / ${formatTokenCountCompact(budgetTokens)} tok included in inline AI context`;

  const handleToggle = (noteId: string) => {
    const next = new Set(selection.selectedIds);
    if (next.has(noteId)) {
      next.delete(noteId);
    } else {
      next.add(noteId);
    }
    onChangeSelectedNoteIds(Array.from(next));
  };

  return (
    <Popover>
      <SimpleTooltip label={tooltipText}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn(
              "inline-flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-[11.5px] transition-colors",
              needsAttention
                ? "bg-amber-500/10 text-amber-800 hover:bg-amber-500/15"
                : "text-ink-secondary hover:bg-hover hover:text-ink",
            )}
          >
            <BookOpen className="h-3 w-3 shrink-0" />
            <span className="tabular-nums">
              Research · {selection.notes.length}/{notes.length}
            </span>
            {needsAttention && (
              <span className="h-1.5 w-1.5 rounded-full bg-warning-dot" />
            )}
          </button>
        </PopoverTrigger>
      </SimpleTooltip>
      <PopoverContent align="start" className="w-[320px] p-2.5">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-ink">
            Inline AI research context
          </span>
          <span
            className={cn(
              "text-[11px] tabular-nums",
              selection.overBudget ? "text-amber-700" : "text-ink-muted",
            )}
          >
            ~{formatTokenCountCompact(selection.selectedTokens)} /{" "}
            {formatTokenCountCompact(budgetTokens)} tok
          </span>
        </div>

        <div className="mb-2 h-1 w-full overflow-hidden rounded-full bg-surface-subtle">
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-150",
              selection.overBudget ? "bg-warning-dot" : "bg-accent",
            )}
            style={{ width: `${pct}%` }}
          />
        </div>

        {!selection.isCustomized && selection.overThreshold ? (
          <p className="mb-2 text-[11px] leading-snug text-ink-secondary">
            Research exceeds this model’s budget — auto-including newest notes.
            Pick specific notes below.
          </p>
        ) : selection.overBudget ? (
          <p className="mb-2 text-[11px] leading-snug text-amber-700">
            Selection exceeds the recommended budget and may be trimmed.
          </p>
        ) : null}

        <div className="mb-1.5 flex items-center gap-1 border-b border-border/60 pb-1.5">
          <button
            type="button"
            disabled={!selection.isCustomized}
            onClick={() => onChangeSelectedNoteIds(null)}
            className="rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
          >
            Auto
          </button>
          <button
            type="button"
            onClick={() => onChangeSelectedNoteIds(notes.map((n) => n.id))}
            className="rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
          >
            All
          </button>
          <button
            type="button"
            onClick={() => onChangeSelectedNoteIds([])}
            className="rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
          >
            None
          </button>
        </div>

        <div className="max-h-[240px] space-y-0.5 overflow-y-auto">
          {notes.map((note) => {
            const checked = selectedSet.has(note.id);
            const tokens = note.estimatedTokens ?? 0;
            return (
              <label
                key={note.id}
                className="flex cursor-pointer items-center gap-2 rounded-[5px] px-1.5 py-1.5 text-[12px] transition-colors hover:bg-hover"
              >
                <Checkbox
                  checked={checked}
                  onCheckedChange={() => handleToggle(note.id)}
                />
                <span className="min-w-0 flex-1 truncate text-ink">
                  {note.title || "Untitled note"}
                </span>
                <span className="shrink-0 tabular-nums text-[10.5px] text-ink-muted">
                  ~{formatTokenCountCompact(tokens)} tok
                </span>
              </label>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
