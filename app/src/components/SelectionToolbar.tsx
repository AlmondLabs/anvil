import { useEffect, useState } from "react";
import type { Editor } from "@tiptap/react";
import {
  Bold,
  Code,
  Heading2,
  Heading3,
  Italic,
  Link2,
  List,
  Quote,
  Sparkles,
} from "lucide-react";

interface SelectionToolbarProps {
  editor: Editor;
  top: number;
  left: number;
  showAskAi?: boolean;
  onAskAi: () => void;
  onLinkEditingChange?: (editing: boolean) => void;
}

export function SelectionToolbar({
  editor,
  top,
  left,
  showAskAi = true,
  onAskAi,
  onLinkEditingChange,
}: SelectionToolbarProps) {
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");

  useEffect(() => {
    onLinkEditingChange?.(linkOpen);
  }, [linkOpen, onLinkEditingChange]);

  useEffect(() => {
    return () => {
      onLinkEditingChange?.(false);
    };
  }, [onLinkEditingChange]);

  const applyLink = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = linkUrl.trim();
    if (!trimmed) {
      editor.chain().focus().unsetLink().run();
    } else {
      const normalized = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : `https://${trimmed}`;
      editor.chain().focus().setLink({ href: normalized }).run();
    }
    setLinkUrl("");
    setLinkOpen(false);
  };

  const clampedTop = Math.max(52, top - 44);
  const clampedLeft = Math.max(16, Math.min(left, window.innerWidth - 360));

  const btnClass = (active: boolean) =>
    `flex h-7 w-7 items-center justify-center rounded-[5px] transition-colors ${
      active
        ? "bg-[rgba(35,131,226,0.12)] text-[#2383e2]"
        : "text-[#37352f] hover:bg-[rgba(55,53,47,0.06)]"
    }`;

  return (
    <div
      onMouseDown={(e) => {
        // Keep TipTap text selection intact when clicking formatting buttons
        if ((e.target as HTMLElement).tagName !== "INPUT") {
          e.preventDefault();
        }
      }}
      style={{
        position: "fixed",
        top: clampedTop,
        left: clampedLeft,
      }}
      className="notion-popover z-40 flex items-center gap-0.5 rounded-[8px] px-1 py-1"
    >
      {!linkOpen ? (
        <>
          {showAskAi && (
            <>
              <button
                type="button"
                onClick={onAskAi}
                className="flex h-7 items-center gap-1.5 rounded-[5px] px-2 text-[12px] font-medium text-[#6e56cf] transition-colors hover:bg-[rgba(110,86,207,0.09)]"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>Ask AI</span>
                <span className="font-mono text-[10px] text-[#9b9a97]">⌘K</span>
              </button>

              <span className="mx-1 h-4 w-px bg-[rgba(55,53,47,0.1)]" />
            </>
          )}

          <button
            type="button"
            title="Bold"
            onClick={() => editor.chain().focus().toggleBold().run()}
            className={btnClass(editor.isActive("bold"))}
          >
            <Bold className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Italic"
            onClick={() => editor.chain().focus().toggleItalic().run()}
            className={btnClass(editor.isActive("italic"))}
          >
            <Italic className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Inline code"
            onClick={() => editor.chain().focus().toggleCode().run()}
            className={btnClass(editor.isActive("code"))}
          >
            <Code className="h-3.5 w-3.5" />
          </button>

          <span className="mx-0.5 h-4 w-px bg-[rgba(55,53,47,0.1)]" />

          <button
            type="button"
            title="Heading 2"
            onClick={() =>
              editor.chain().focus().toggleHeading({ level: 2 }).run()
            }
            className={btnClass(editor.isActive("heading", { level: 2 }))}
          >
            <Heading2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Heading 3"
            onClick={() =>
              editor.chain().focus().toggleHeading({ level: 3 }).run()
            }
            className={btnClass(editor.isActive("heading", { level: 3 }))}
          >
            <Heading3 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Quote"
            onClick={() => editor.chain().focus().toggleBlockquote().run()}
            className={btnClass(editor.isActive("blockquote"))}
          >
            <Quote className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Bullet list"
            onClick={() => editor.chain().focus().toggleBulletList().run()}
            className={btnClass(editor.isActive("bulletList"))}
          >
            <List className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Link"
            onClick={() => {
              const prev = editor.getAttributes("link").href as string | undefined;
              setLinkUrl(prev ?? "");
              setLinkOpen(true);
            }}
            className={btnClass(editor.isActive("link"))}
          >
            <Link2 className="h-3.5 w-3.5" />
          </button>
        </>
      ) : (
        <form onSubmit={applyLink} className="flex items-center gap-1 px-1">
          <input
            type="text"
            value={linkUrl}
            onChange={(e) => setLinkUrl(e.target.value)}
            placeholder="https://…"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setLinkOpen(false);
                editor.commands.focus();
              }
            }}
            className="h-7 w-52 rounded-[5px] border border-[rgba(55,53,47,0.16)] bg-[#f8f8f7] px-2 text-[12px] text-[#37352f] outline-none focus:border-[#2383e2]"
          />
          <button
            type="submit"
            className="h-7 rounded-[5px] bg-[#2383e2] px-2.5 text-[11.5px] font-medium text-white hover:bg-[#1b6ec2]"
          >
            Apply
          </button>
        </form>
      )}
    </div>
  );
}
