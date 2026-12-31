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
import { cn } from "../lib/utils.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import { SimpleTooltip } from "./ui/tooltip.tsx";

interface ResearchCanvasProps {
  project: ProjectBundle;
  note: ResearchNote;
  fullWidth: boolean;
  pageFont?: PageFontMode;
  externalRevision?: number;
  autoFocusTitle?: boolean;
  onDidAutoFocusTitle?: () => void;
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
  externalRevision = 0,
  autoFocusTitle = false,
  onDidAutoFocusTitle,
  onChangeTitle,
  onChangeMarkdown,
  onOutlineChange,
  onStatsChange,
  onDeleteNote,
  onOpenProjectInSidebar,
}: ResearchCanvasProps) {
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const editorRef = useRef<RichEditorHandle | null>(null);
  const lastRevisionRef = useRef(externalRevision);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  useEffect(() => {
    if (externalRevision === lastRevisionRef.current) return;
    lastRevisionRef.current = externalRevision;
    editorRef.current?.resetDocument(note.markdown, false);
  }, [externalRevision, note.markdown]);

  useEffect(() => {
    setConfirmDeleteOpen(false);
  }, [project.meta.id, note.id]);

  useEffect(() => {
    if (!autoFocusTitle) return;
    const raf = requestAnimationFrame(() => {
      titleRef.current?.focus();
      titleRef.current?.select();
    });
    onDidAutoFocusTitle?.();
    return () => cancelAnimationFrame(raf);
  }, [autoFocusTitle, note.id, onDidAutoFocusTitle]);

  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [note.id, note.title, fullWidth, pageFont]);

  const isInbox =
    Boolean(project.meta.isDefault) || project.meta.id === INBOX_PROJECT_ID;
  const words = note.markdown.trim()
    ? note.markdown.trim().split(/\s+/).length
    : 0;

  return (
    <div
      className={cn(
        "mx-auto px-12 pb-40 pt-14 transition-[max-width] duration-150",
        fullWidth ? "max-w-[980px]" : "max-w-[740px]",
      )}
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded-[5px] bg-surface-subtle px-2 py-0.5 font-medium text-ink-secondary">
            <BookOpen className="h-3 w-3 text-ink-muted" />
            Research
          </span>
          {onOpenProjectInSidebar ? (
            <button
              type="button"
              onClick={onOpenProjectInSidebar}
              className="inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-ink-secondary transition-colors hover:bg-surface-subtle hover:text-ink"
            >
              {isInbox ? (
                <Inbox className="h-3 w-3 text-ink-muted" />
              ) : (
                <Folder className="h-3 w-3 text-ink-muted" />
              )}
              <span>{project.meta.name}</span>
            </button>
          ) : (
            <span className="text-ink-muted">{project.meta.name}</span>
          )}
          {note.source === "chat" && (
            <span className="rounded-[4px] bg-ai-soft px-1.5 py-0.5 text-[10.5px] font-medium text-ai">
              From Chat
            </span>
          )}
          {note.source === "legacy-context-pack" && (
            <span className="rounded-[4px] bg-surface-subtle px-1.5 py-0.5 text-[10.5px] font-medium text-ink-secondary">
              Imported
            </span>
          )}
          <span className="tabular-nums text-ink-muted">
            {words} word{words === 1 ? "" : "s"}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <SimpleTooltip label="Delete research note">
            <Button
              variant="ghost"
              size="icon"
              aria-label="Delete research note"
              onClick={() => setConfirmDeleteOpen(true)}
              className="text-ink-muted hover:text-danger-solid"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </SimpleTooltip>
        </div>
      </div>

      <AlertDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete “{note.title || "Untitled"}”?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes this research note from the project.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              onClick={() => {
                setConfirmDeleteOpen(false);
                onDeleteNote();
              }}
            >
              Delete note
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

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
        placeholder="Untitled"
        aria-label="Research note title"
        className={cn(
          "mb-4 w-full resize-none overflow-hidden bg-transparent text-[40px] font-bold leading-[1.18] tracking-[-0.025em] text-ink placeholder:text-[rgba(55,53,47,0.2)] outline-none",
          pageFont === "serif" && "font-serif",
          pageFont === "mono" && "font-mono text-[32px]",
        )}
      />

      <RichEditor
        key={`${project.meta.id}:${note.id}`}
        ref={editorRef}
        mode="research"
        postId={note.id}
        initialMarkdown={note.markdown}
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
