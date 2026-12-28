import { useEffect, useRef, useState } from "react";
import { BookOpen, Layers, Pin, Plug, RefreshCw, Sparkles, Trash2, X } from "lucide-react";
import type {
  ProjectBundle,
  ResearchNote,
} from "../../../shared/types.ts";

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
  const [confirmDeleteNote, setConfirmDeleteNote] = useState(false);

  useEffect(() => {
    setEditingName(props.project.meta.name);
    setConfirmDeleteNote(false);
  }, [props.project.meta.id, props.project.meta.name, props.mode === "note" ? props.note.id : ""]);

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

  const containerClass = `mx-auto px-12 pb-36 pt-14 transition-[max-width] duration-150 ${
    props.fullWidth ? "max-w-[980px]" : "max-w-[740px]"
  }`;

  if (props.mode === "note") {
    return (
      <div className={containerClass}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-[5px] bg-[#f7f6f3] px-2 py-0.5 font-medium text-[#6f6e69]">
              <BookOpen className="h-3 w-3" />
              Project Research
            </span>
            <span className="text-[#9b9a97]">{props.project.meta.name}</span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={props.distilling}
              onClick={props.onDistillProject}
              className="flex items-center gap-1 rounded-[5px] bg-[rgba(110,86,207,0.09)] px-2.5 py-1 text-[11.5px] font-medium text-[#6e56cf] transition-colors hover:bg-[rgba(110,86,207,0.15)] disabled:opacity-50"
            >
              <Sparkles className="h-3 w-3" />
              {props.distilling ? "Distilling…" : "Distill to Context Pack"}
            </button>
            {confirmDeleteNote ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmDeleteNote(false);
                    props.onDeleteNote();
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

        <input
          type="text"
          value={props.note.title}
          onChange={(e) => props.onChangeTitle(e.target.value)}
          placeholder="Untitled research note"
          className="mb-4 w-full bg-transparent text-[36px] font-bold leading-[1.2] tracking-[-0.02em] text-[#37352f] placeholder:text-[rgba(55,53,47,0.2)] outline-none"
        />

        <textarea
          ref={noteTextareaRef}
          value={props.note.markdown}
          onChange={(e) => props.onChangeMarkdown(e.target.value)}
          placeholder="Paste interviews, sources, quotes, stats, or raw research notes here. Distill them into the shared Project Context Pack so every draft in this project gets fast, grounded Tab autocomplete."
          className="min-h-[60vh] w-full resize-none overflow-hidden bg-transparent text-[15px] leading-[1.7] text-[#37352f] placeholder:text-[#9b9a97] outline-none"
        />
      </div>
    );
  }

  return (
    <div className={containerClass}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded-[5px] bg-[#f7f6f3] px-2 py-0.5 font-medium text-[#6f6e69]">
            <Layers className="h-3 w-3" />
            Shared Context Pack
          </span>
          <span className="text-[#9b9a97]">cache-stable · inherited by Tab</span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={props.distilling || props.project.researchNotes.length === 0}
            onClick={props.onDistillProject}
            className="flex items-center gap-1 rounded-[5px] bg-[rgba(110,86,207,0.09)] px-2.5 py-1 text-[11.5px] font-medium text-[#6e56cf] transition-colors hover:bg-[rgba(110,86,207,0.15)] disabled:opacity-40"
          >
            <Sparkles className="h-3 w-3" />
            {props.distilling
              ? "Distilling…"
              : `Distill from ${props.project.researchNotes.length} note${props.project.researchNotes.length === 1 ? "" : "s"}`}
          </button>
          {props.onOpenMcpBrowser && (
            <button
              type="button"
              onClick={props.onOpenMcpBrowser}
              className="flex items-center gap-1 rounded-[5px] border border-[rgba(55,53,47,0.14)] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#37352f] hover:bg-[#f7f6f3]"
            >
              <Plug className="h-3 w-3 text-[#6f6e69]" />
              Add from MCP
            </button>
          )}
          {props.project.meta.pinnedSources.length > 0 && (
            <button
              type="button"
              disabled={props.refreshing}
              onClick={props.onRefreshPinned}
              className="flex items-center gap-1 rounded-[5px] border border-[rgba(55,53,47,0.14)] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#37352f] hover:bg-[#f7f6f3] disabled:opacity-40"
            >
              <RefreshCw
                className={`h-3 w-3 ${props.refreshing ? "animate-spin" : ""}`}
              />
              Refresh MCP
            </button>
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
            className="min-w-[160px] flex-1 rounded-[6px] bg-transparent text-[36px] font-bold leading-[1.2] tracking-[-0.02em] text-[#37352f] outline-none transition-colors hover:bg-[#f8f8f7] focus:bg-[#f8f8f7]"
          />
          <span className="shrink-0 text-[16px] font-medium text-[#9b9a97]">
            Context Pack
          </span>
        </div>
      ) : (
        <h1 className="mb-2 text-[36px] font-bold leading-[1.2] tracking-[-0.02em] text-[#37352f]">
          {props.project.meta.name} — Context Pack
        </h1>
      )}
      <p className="mb-6 text-[13.5px] leading-relaxed text-[#6f6e69]">
        Shared across every draft inside <strong>{props.project.meta.name}</strong>.
        Sent in Tier 1 of the Tab prompt cache so switching between a long-form
        essay and companion short-form posts keeps completions fast and grounded.
      </p>

      {props.project.meta.pinnedSources.length > 0 && (
        <div className="mb-5 flex flex-wrap gap-1.5">
          {props.project.meta.pinnedSources.map((src) => (
            <span
              key={src.id}
              className="inline-flex items-center gap-1.5 rounded-[6px] border border-[rgba(55,53,47,0.1)] bg-[#f8f8f7] px-2 py-1 text-[11.5px] text-[#37352f]"
            >
              <Pin className="h-3 w-3 text-[#9b9a97]" />
              <span>{src.title}</span>
              <button
                type="button"
                onClick={() => props.onUnpinSource(src.id)}
                className="text-[#9b9a97] hover:text-[#37352f]"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      <textarea
        ref={contextTextareaRef}
        value={props.project.contextPack}
        onChange={(e) => props.onChangeContextPack(e.target.value)}
        placeholder="### Core thesis&#10;- ...&#10;&#10;### Key stats & verbatim quotes&#10;- ..."
        className="min-h-[55vh] w-full resize-none overflow-hidden rounded-[8px] border border-[rgba(55,53,47,0.1)] bg-[#f8f8f7] p-4 font-mono text-[12.5px] leading-[1.7] text-[#37352f] placeholder:text-[#9b9a97] outline-none focus:border-[#2383e2] focus:bg-white"
      />
    </div>
  );
}
