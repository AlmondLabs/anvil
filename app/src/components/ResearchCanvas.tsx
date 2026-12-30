import { useEffect, useRef, useState } from "react";
import {
  BookOpen,
  Layers,
  Pin,
  Plug,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { ProjectBundle, ResearchNote } from "../../../shared/types.ts";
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
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { SimpleTooltip } from "./ui/tooltip.tsx";

interface ResearchNoteCanvasProps {
  mode: "note";
  project: ProjectBundle;
  note: ResearchNote;
  fullWidth: boolean;
  distilling: boolean;
  onChangeTitle: (title: string) => void;
  onChangeMarkdown: (markdown: string) => void;
  onDeleteNote: () => void;
  onDistillProject: () => void;
}

interface ProjectContextCanvasProps {
  mode: "context";
  project: ProjectBundle;
  fullWidth: boolean;
  distilling: boolean;
  refreshing: boolean;
  onChangeContextPack: (contextPack: string) => void;
  onDistillProject: () => void;
  onRefreshPinned: () => void;
  onUnpinSource: (sourceId: string) => void;
  onRenameProject?: (name: string) => void;
  onOpenMcpBrowser?: () => void;
}

type ResearchCanvasProps = ResearchNoteCanvasProps | ProjectContextCanvasProps;

export function ResearchCanvas(props: ResearchCanvasProps) {
  const noteTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const contextTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [editingName, setEditingName] = useState(props.project.meta.name);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  useEffect(() => {
    setEditingName(props.project.meta.name);
    setConfirmDeleteOpen(false);
  }, [
    props.project.meta.id,
    props.project.meta.name,
    props.mode === "note" ? props.note.id : "",
  ]);

  useEffect(() => {
    const el =
      props.mode === "note"
        ? noteTextareaRef.current
        : contextTextareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [
    props.mode,
    props.fullWidth,
    props.mode === "note" ? props.note.id : props.project.meta.id,
    props.mode === "note" ? props.note.markdown : props.project.contextPack,
  ]);

  const containerClass = cn(
    "mx-auto px-12 pb-36 pt-14 transition-[max-width] duration-150",
    props.fullWidth ? "max-w-[980px]" : "max-w-[740px]",
  );

  if (props.mode === "note") {
    return (
      <div className={containerClass}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
          <div className="flex items-center gap-2">
            <Badge tone="neutral" shape="tag" className="px-2 py-1 text-[11.5px]">
              <BookOpen className="h-3 w-3" />
              Project Research
            </Badge>
            <span className="text-ink-muted">{props.project.meta.name}</span>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              variant="ai"
              size="sm"
              disabled={props.distilling}
              onClick={props.onDistillProject}
              className="text-[11.5px]"
            >
              <Sparkles className="h-3 w-3" />
              {props.distilling ? "Distilling…" : "Distill to Context Pack"}
            </Button>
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

        <input
          type="text"
          value={props.note.title}
          onChange={(e) => props.onChangeTitle(e.target.value)}
          placeholder="Untitled research note"
          className="mb-4 w-full bg-transparent text-[36px] font-bold leading-[1.2] tracking-[-0.02em] text-ink placeholder:text-[rgba(55,53,47,0.2)] outline-none"
        />

        <textarea
          ref={noteTextareaRef}
          value={props.note.markdown}
          onChange={(e) => props.onChangeMarkdown(e.target.value)}
          placeholder="Paste interviews, sources, quotes, stats, or raw research notes here. Distill them into the shared Project Context Pack so every draft in this project gets fast, grounded Tab autocomplete."
          className="min-h-[60vh] w-full resize-none overflow-hidden bg-transparent text-[15px] leading-[1.7] text-ink placeholder:text-ink-muted outline-none"
        />

        <AlertDialog open={confirmDeleteOpen} onOpenChange={setConfirmDeleteOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Delete research note “{props.note.title || "Untitled"}”?
              </AlertDialogTitle>
              <AlertDialogDescription>
                This research note will be permanently removed from{" "}
                {props.project.meta.name}.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="danger"
                onClick={() => {
                  setConfirmDeleteOpen(false);
                  props.onDeleteNote();
                }}
              >
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    );
  }

  return (
    <div className={containerClass}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
        <div className="flex items-center gap-2">
          <Badge tone="neutral" shape="tag" className="px-2 py-1 text-[11.5px]">
            <Layers className="h-3 w-3" />
            Shared Context Pack
          </Badge>
          <span className="text-ink-muted">cache-stable · inherited by Tab</span>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            variant="ai"
            size="sm"
            disabled={
              props.distilling || props.project.researchNotes.length === 0
            }
            onClick={props.onDistillProject}
            className="text-[11.5px]"
          >
            <Sparkles className="h-3 w-3" />
            {props.distilling
              ? "Distilling…"
              : `Distill from ${props.project.researchNotes.length} note${props.project.researchNotes.length === 1 ? "" : "s"}`}
          </Button>
          {props.onOpenMcpBrowser && (
            <Button
              variant="secondary"
              size="sm"
              onClick={props.onOpenMcpBrowser}
              className="text-[11.5px]"
            >
              <Plug className="h-3 w-3 text-ink-secondary" />
              Add from MCP
            </Button>
          )}
          {props.project.meta.pinnedSources.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              disabled={props.refreshing}
              onClick={props.onRefreshPinned}
              className="text-[11.5px]"
            >
              <RefreshCw
                className={cn("h-3 w-3", props.refreshing && "animate-spin")}
              />
              Refresh MCP
            </Button>
          )}
        </div>
      </div>

      {props.onRenameProject ? (
        <div className="mb-2 flex flex-wrap items-baseline gap-2">
          <input
            type="text"
            value={editingName}
            onChange={(e) => setEditingName(e.target.value)}
            onBlur={() => {
              const trimmed = editingName.trim();
              if (trimmed && trimmed !== props.project.meta.name) {
                props.onRenameProject?.(trimmed);
              } else {
                setEditingName(props.project.meta.name);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                (e.target as HTMLInputElement).blur();
              } else if (e.key === "Escape") {
                setEditingName(props.project.meta.name);
                (e.target as HTMLInputElement).blur();
              }
            }}
            aria-label="Project name"
            className="min-w-[160px] flex-1 rounded-[6px] bg-transparent text-[36px] font-bold leading-[1.2] tracking-[-0.02em] text-ink outline-none transition-colors hover:bg-surface-sidebar focus:bg-surface-sidebar"
          />
          <span className="shrink-0 text-[16px] font-medium text-ink-muted">
            Context Pack
          </span>
        </div>
      ) : (
        <h1 className="mb-2 text-[36px] font-bold leading-[1.2] tracking-[-0.02em] text-ink">
          {props.project.meta.name} — Context Pack
        </h1>
      )}
      <p className="mb-6 text-[13.5px] leading-relaxed text-ink-secondary">
        Shared across every draft inside <strong>{props.project.meta.name}</strong>.
        Sent in Tier 1 of the Tab prompt cache so switching between a long-form
        essay and companion short-form posts keeps completions fast and grounded.
      </p>

      {props.project.meta.pinnedSources.length > 0 && (
        <div className="mb-5 flex flex-wrap gap-1.5">
          {props.project.meta.pinnedSources.map((src) => (
            <span
              key={src.id}
              className="inline-flex items-center gap-1.5 rounded-[6px] border border-[rgba(55,53,47,0.1)] bg-surface-sidebar px-2 py-1 text-[11.5px] text-ink"
            >
              <Pin className="h-3 w-3 text-ink-muted" />
              <span>{src.title}</span>
              <SimpleTooltip label="Unpin source">
                <button
                  type="button"
                  onClick={() => props.onUnpinSource(src.id)}
                  aria-label={`Unpin ${src.title}`}
                  className="text-ink-muted hover:text-ink"
                >
                  <X className="h-3 w-3" />
                </button>
              </SimpleTooltip>
            </span>
          ))}
        </div>
      )}

      <textarea
        ref={contextTextareaRef}
        value={props.project.contextPack}
        onChange={(e) => props.onChangeContextPack(e.target.value)}
        placeholder="### Core thesis&#10;- ...&#10;&#10;### Key stats & verbatim quotes&#10;- ..."
        className="min-h-[55vh] w-full resize-none overflow-hidden rounded-[8px] border border-[rgba(55,53,47,0.1)] bg-surface-sidebar p-4 font-mono text-[12.5px] leading-[1.7] text-ink placeholder:text-ink-muted outline-none focus:border-accent focus:bg-white"
      />
    </div>
  );
}
