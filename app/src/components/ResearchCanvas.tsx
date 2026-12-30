import { useEffect, useRef, useState } from "react";
import { BookOpen, Folder, Inbox, Trash2 } from "lucide-react";
import {
  INBOX_PROJECT_ID,
  type OutlineHeading,
  type ProjectBundle,
  type ResearchNote,
} from "../../../shared/types.ts";
import { apiUploadProjectAsset } from "../api.ts";
import {
  RichEditor,
  type PageFontMode,
  type RichEditorHandle,
} from "../editor/RichEditor.tsx";

interface ResearchCanvasProps {
  project: ProjectBundle;
  note: ResearchNote;
  fullWidth: boolean;
  pageFont?: PageFontMode;
  onChangeTitle: (title: string) => void;
  onChangeMarkdown: (markdown: string) => void;
  onOutlineChange: (headings: OutlineHeading[]) => void;
  onStatsChange: (stats: { words: number; chars: number }) => void;
  onDeleteNote: () => void;
  onOpenProjectInSidebar?: () => void;
}

export function ResearchCanvas({
  project,
  note,
  fullWidth,
  pageFont = "default",
  onChangeTitle,
  onChangeMarkdown,
  onOutlineChange,
  onStatsChange,
  onDeleteNote,
  onOpenProjectInSidebar,
}: ResearchCanvasProps) {
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const editorRef = useRef<RichEditorHandle | null>(null);
  const [confirmDeleteNote, setConfirmDeleteNote] = useState(false);

  useEffect(() => {
    setConfirmDeleteNote(false);
  }, [project.meta.id, note.id]);

  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [note.id, note.title, fullWidth, pageFont]);

  const isInbox = Boolean(project.meta.isDefault) || project.meta.id === INBOX_PROJECT_ID;
  const words = note.markdown.trim()
    ? note.markdown.trim().split(/\s+/).length
    : 0;

  return (
    <div
      className={`mx-auto px-12 pb-40 pt-14 transition-[max-width] duration-150 ${
        fullWidth ? "max-w-[980px]" : "max-w-[740px]"
      }`}
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded-[5px] bg-[#f7f6f3] px-2 py-0.5 font-medium text-[#6f6e69]">
            <BookOpen className="h-3 w-3 text-[#9b9a97]" />
            Research
          </span>
          {onOpenProjectInSidebar ? (
            <button
              type="button"
              onClick={onOpenProjectInSidebar}
              className="inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[#6f6e69] transition-colors hover:bg-[#f7f6f3] hover:text-[#37352f]"
            >
              {isInbox ? (
                <Inbox className="h-3 w-3 text-[#9b9a97]" />
              ) : (
                <Folder className="h-3 w-3 text-[#9b9a97]" />
              )}
              <span>{project.meta.name}</span>
            </button>
          ) : (
            <span className="text-[#9b9a97]">{project.meta.name}</span>
          )}
          {note.source === "chat" && (
            <span className="rounded-[4px] bg-[rgba(110,86,207,0.09)] px-1.5 py-0.5 text-[10.5px] font-medium text-[#6e56cf]">
              From Chat
            </span>
          )}
          {note.source === "legacy-context-pack" && (
            <span className="rounded-[4px] bg-[#f7f6f3] px-1.5 py-0.5 text-[10.5px] font-medium text-[#6f6e69]">
              Imported
            </span>
          )}
          <span className="tabular-nums text-[#9b9a97]">
            {words} word{words === 1 ? "" : "s"}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {confirmDeleteNote ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setConfirmDeleteNote(false);
                  onDeleteNote();
                }}
                className="rounded-[5px] bg-[#d44c47] px-2 py-1 text-[11px] font-medium text-white hover:bg-[#b83b37]"
              >
                Confirm delete
              </button>
              <button
                type="button"
                onClick={() => setConfirmDeleteNote(false)}
                className="rounded-[5px] px-2 py-1 text-[11px] text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)]"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDeleteNote(true)}
              title="Delete research note"
              className="flex h-7 w-7 items-center justify-center rounded-[5px] text-[#9b9a97] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#d44c47]"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <textarea
        ref={titleRef}
        rows={1}
        value={note.title}
        onChange={(e) => onChangeTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            editorRef.current?.focusStart();
          } else if (
            e.key === "ArrowDown" &&
            e.currentTarget.selectionStart === e.currentTarget.value.length &&
            e.currentTarget.selectionEnd === e.currentTarget.value.length
          ) {
            e.preventDefault();
            editorRef.current?.focusStart();
          }
        }}
        placeholder="Untitled note"
        aria-label="Research note title"
        className={`mb-4 w-full resize-none overflow-hidden bg-transparent text-[40px] font-bold leading-[1.18] tracking-[-0.025em] text-[#37352f] placeholder:text-[rgba(55,53,47,0.2)] outline-none ${
          pageFont === "serif"
            ? "font-serif"
            : pageFont === "mono"
              ? "font-mono text-[32px]"
              : ""
        }`}
      />

      <RichEditor
        key={`${project.meta.id}:${note.id}`}
        ref={editorRef}
        mode="research"
        postId={note.id}
        postType="long-form"
        initialMarkdown={note.markdown}
        contextPack=""
        recentChatTurns={[]}
        cadence="off"
        pageFont={pageFont}
        placeholder="Paste sources, quotes, links, or notes… type / for blocks or highlight text to format."
        onUploadImage={(filename, base64) =>
          apiUploadProjectAsset(project.meta.id, filename, base64)
        }
        onMarkdownChange={onChangeMarkdown}
        onOutlineChange={onOutlineChange}
        onStatsChange={onStatsChange}
      />
    </div>
  );
}
