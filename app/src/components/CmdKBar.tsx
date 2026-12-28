import { useEffect, useRef, useState } from "react";
import { ArrowUp, Sparkles, X } from "lucide-react";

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
      style={{
        position: "fixed",
        top: Math.max(58, Math.min(top, window.innerHeight - 170)),
        left: Math.max(20, Math.min(left, window.innerWidth - 480)),
      }}
      className="notion-dialog z-40 w-[456px] overflow-hidden rounded-[12px]"
    >
      <form
        onSubmit={handleSubmit}
        className="flex items-center gap-2 border-b border-[rgba(55,53,47,0.08)] px-3 py-2.5"
      >
        <Sparkles className="h-4 w-4 shrink-0 text-[#6e56cf]" />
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
          className="min-w-0 flex-1 bg-transparent text-[13.5px] text-[#37352f] placeholder:text-[#9b9a97] outline-none disabled:opacity-60"
        />
        <button
          type="submit"
          disabled={running || !instruction.trim()}
          title="Run edit"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#2383e2] text-white transition-colors hover:bg-[#1b6ec2] disabled:bg-[rgba(55,53,47,0.12)] disabled:text-[#9b9a97]"
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onClose}
          title="Close (Esc)"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[5px] text-[#9b9a97] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </form>

      <div className="flex items-center justify-between gap-2 bg-[#f8f8f7] px-3 py-2">
        <div className="flex flex-wrap items-center gap-1">
          {QUICK_ACTIONS.map((action) => (
            <button
              key={action}
              type="button"
              disabled={running}
              onClick={() => onSubmit(action)}
              className="rounded-[5px] border border-[rgba(55,53,47,0.1)] bg-white px-2 py-0.5 text-[11.5px] font-medium text-[#37352f] transition-colors hover:bg-[rgba(55,53,47,0.04)] disabled:opacity-50"
            >
              {action}
            </button>
          ))}
        </div>
        <span className="max-w-[120px] truncate text-[10.5px] text-[#9b9a97]">
          “{selectedText.slice(0, 26)}”
        </span>
      </div>

      {error && (
        <p className="border-t border-[rgba(212,76,71,0.2)] bg-[#fdebeb] px-3 py-1.5 text-[11.5px] text-[#c2413c]">
          {error}
        </p>
      )}
    </div>
  );
}
