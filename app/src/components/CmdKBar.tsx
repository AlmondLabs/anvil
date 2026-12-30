import { useEffect, useRef, useState } from "react";
import {
  autoUpdate,
  flip,
  offset,
  shift,
  useFloating,
} from "@floating-ui/react";
import { ArrowUp, Sparkles, X } from "lucide-react";
import { Button } from "./ui/button.tsx";

interface CmdKBarProps {
  selectedText: string;
  top: number;
  left: number;
  running: boolean;
  error: string | null;
  onSubmit: (instruction: string) => void;
  onClose: () => void;
}

const QUICK_ACTIONS = [
  "Tighten",
  "Sharpen prose",
  "Cut filler",
  "Make more concrete",
];

export function CmdKBar({
  selectedText,
  top,
  left,
  running,
  error,
  onSubmit,
  onClose,
}: CmdKBarProps) {
  const [instruction, setInstruction] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  const { refs, floatingStyles } = useFloating({
    placement: "bottom-start",
    strategy: "fixed",
    middleware: [offset(8), flip({ padding: 16 }), shift({ padding: 16 })],
    whileElementsMounted: autoUpdate,
  });

  useEffect(() => {
    refs.setPositionReference({
      getBoundingClientRect: () => DOMRect.fromRect({ x: left, y: top, width: 0, height: 0 }),
    });
  }, [refs, left, top]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = instruction.trim();
    if (!trimmed || running) return;
    onSubmit(trimmed);
  };

  return (
    <div
      ref={refs.setFloating}
      style={floatingStyles}
      className="notion-dialog z-40 w-[456px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-[12px]"
    >
      <form
        onSubmit={handleSubmit}
        className="flex items-center gap-2 border-b border-[rgba(55,53,47,0.08)] px-3 py-2.5"
      >
        <Sparkles className="h-4 w-4 shrink-0 text-ai" />
        <input
          ref={inputRef}
          type="text"
          value={instruction}
          disabled={running}
          onChange={(e) => setInstruction(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            }
          }}
          placeholder="Ask Anvil to edit selection…"
          className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink placeholder:text-ink-muted outline-none disabled:opacity-60"
        />
        <button
          type="submit"
          disabled={running || !instruction.trim()}
          title="Run edit"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent text-white transition-colors hover:bg-accent-hover disabled:bg-[rgba(55,53,47,0.12)] disabled:text-ink-muted"
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          title="Close (Esc)"
          aria-label="Close"
          className="text-ink-muted hover:text-ink"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </form>

      <div className="flex items-center justify-between gap-2 bg-surface-sidebar px-3 py-2">
        <div className="flex flex-wrap items-center gap-1">
          {QUICK_ACTIONS.map((action) => (
            <Button
              key={action}
              variant="secondary"
              size="xs"
              disabled={running}
              onClick={() => onSubmit(action)}
              className="h-6 border-[rgba(55,53,47,0.1)] text-[11.5px] font-medium hover:bg-[rgba(55,53,47,0.04)]"
            >
              {action}
            </Button>
          ))}
        </div>
        <span className="max-w-[120px] truncate text-[10.5px] text-ink-muted">
          “{selectedText.slice(0, 26)}”
        </span>
      </div>

      {error && (
        <p className="border-t border-[rgba(212,76,71,0.2)] bg-danger-bg px-3 py-1.5 text-[11.5px] text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
