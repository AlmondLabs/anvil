import { useEffect, useRef } from "react";
import {
  Code,
  Heading1,
  Heading2,
  Heading3,
  Image as ImageIcon,
  List,
  ListOrdered,
  Minus,
  Pilcrow,
  Quote,
  Sparkles,
} from "lucide-react";
import type {
  SlashCommandGroup,
  SlashCommandId,
  SlashCommandItem,
  SlashMenuSnapshot,
} from "../editor/SlashCommandExtension.ts";

interface SlashCommandMenuProps {
  snapshot: SlashMenuSnapshot;
  onSelect: (item: SlashCommandItem) => void;
  onHover: (index: number) => void;
}

const ICONS: Record<SlashCommandId, typeof Pilcrow> = {
  text: Pilcrow,
  heading1: Heading1,
  heading2: Heading2,
  heading3: Heading3,
  bulletList: List,
  orderedList: ListOrdered,
  blockquote: Quote,
  codeBlock: Code,
  horizontalRule: Minus,
  image: ImageIcon,
  askAi: Sparkles,
};

const MENU_WIDTH = 280;
const MENU_MAX_HEIGHT = 320;

export function SlashCommandMenu({
  snapshot,
  onSelect,
  onHover,
}: SlashCommandMenuProps) {
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: "nearest" });
  }, [snapshot.selectedIndex, snapshot.trigger.query]);

  const spaceBelow = window.innerHeight - snapshot.bottom - 12;
  const openAbove = spaceBelow < MENU_MAX_HEIGHT && snapshot.top > spaceBelow;
  const top = openAbove
    ? Math.max(12, snapshot.top - Math.min(MENU_MAX_HEIGHT, snapshot.top - 12) - 6)
    : Math.max(12, Math.min(snapshot.bottom + 6, window.innerHeight - 120));
  const left = Math.max(16, Math.min(snapshot.left, window.innerWidth - (MENU_WIDTH + 16)));

  // Group items preserving flat indices for keyboard navigation.
  const groups: Array<{
    group: SlashCommandGroup;
    entries: Array<{ item: SlashCommandItem; flatIndex: number }>;
  }> = [];
  for (let i = 0; i < snapshot.items.length; i += 1) {
    const item = snapshot.items[i];
    const last = groups[groups.length - 1];
    if (last && last.group === item.group) {
      last.entries.push({ item, flatIndex: i });
    } else {
      groups.push({ group: item.group, entries: [{ item, flatIndex: i }] });
    }
  }

  return (
    <div
      data-slash-menu="true"
      onMouseDown={(e) => {
        // Keep TipTap editor focus and cursor position intact when clicking a command
        e.preventDefault();
      }}
      style={{
        position: "fixed",
        top: openAbove ? undefined : top,
        bottom: openAbove ? Math.max(12, window.innerHeight - snapshot.top + 6) : undefined,
        left,
        width: MENU_WIDTH,
        maxHeight: MENU_MAX_HEIGHT,
      }}
      className="notion-popover z-40 overflow-y-auto rounded-[10px] p-1.5"
      role="listbox"
      aria-label="Slash commands"
    >
      {snapshot.items.length === 0 ? (
        <div className="px-2.5 py-3 text-center text-[12px] text-[#9b9a97]">
          No matching commands
        </div>
      ) : (
        groups.map(({ group, entries }, groupIdx) => (
          <div key={group} className={groupIdx > 0 ? "mt-1.5 border-t border-[rgba(55,53,47,0.08)] pt-1.5" : ""}>
            <div className="px-2 pb-1 pt-0.5 text-[10.5px] font-medium uppercase tracking-wider text-[#9b9a97]">
              {group}
            </div>
            {entries.map(({ item, flatIndex }) => {
              const Icon = ICONS[item.id];
              const isSelected = flatIndex === snapshot.selectedIndex;
              const isAi = item.id === "askAi";
              return (
                <button
                  key={item.id}
                  ref={isSelected ? activeItemRef : null}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseEnter={() => onHover(flatIndex)}
                  onClick={() => onSelect(item)}
                  className={`flex w-full items-center gap-2.5 rounded-[6px] px-2 py-1.5 text-left transition-colors ${
                    isSelected
                      ? "bg-[rgba(55,53,47,0.07)] text-[#37352f]"
                      : "text-[#37352f] hover:bg-[rgba(55,53,47,0.05)]"
                  }`}
                >
                  <span
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] border ${
                      isAi
                        ? "border-[rgba(110,86,207,0.2)] bg-[rgba(110,86,207,0.08)] text-[#6e56cf]"
                        : "border-[rgba(55,53,47,0.1)] bg-white text-[#6f6e69]"
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12.5px] font-medium leading-tight text-[#37352f]">
                      {item.label}
                    </span>
                    <span className="block truncate text-[11px] leading-tight text-[#6f6e69]">
                      {item.description}
                    </span>
                  </span>
                  {item.shortcut && (
                    <span className="shrink-0 rounded bg-[rgba(55,53,47,0.05)] px-1.5 py-0.5 font-mono text-[10px] text-[#9b9a97]">
                      {item.shortcut}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))
      )}
    </div>
  );
}
