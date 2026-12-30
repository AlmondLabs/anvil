import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { Extension } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Image from "@tiptap/extension-image";
import Placeholder from "@tiptap/extension-placeholder";
import { Check, CornerDownRight, X } from "lucide-react";
import { marked } from "marked";
import TurndownService from "turndown";
import {
  apiLogTrajectoryEvent,
  apiLogTrajectorySettle,
  apiPredictNextEdit,
  apiRunCmdK,
  apiStreamTabCompletion,
  apiUploadAsset,
} from "../api.ts";
import type {
  CadenceMode,
  ChatMessage,
  EditDiffEntry,
  OutlineHeading,
  PostType,
  ProposedEdit,
} from "../../../shared/types.ts";
import { CmdKBar } from "../components/CmdKBar.tsx";
import { SelectionToolbar } from "../components/SelectionToolbar.tsx";
import { SlashCommandMenu } from "../components/SlashCommandMenu.tsx";
import { findTextRangeInDoc } from "./diffMapper.ts";
import {
  SLASH_COMMANDS,
  SlashCommandExtension,
  dismissSlashCommand,
  isSlashCommandOpen,
  setSlashCommandSelectedIndex,
  type SlashCommandItem,
  type SlashMenuSnapshot,
  type SlashTrigger,
} from "./SlashCommandExtension.ts";
import {
  GhostTextExtension,
  type ActiveGhostSuggestion,
} from "./GhostTextExtension.ts";
import {
  EditHistoryExtension,
  getEditHistorySnapshot,
} from "./EditHistoryExtension.ts";
import {
  getPendingDiff,
  InlineDiffExtension,
  type PendingDiff,
} from "./InlineDiffExtension.ts";
import {
  NextEditExtension,
  type ActiveNextEditCue,
} from "./NextEditExtension.ts";

export interface TabMetrics {
  latencyMs: number;
  cachedInputTokens?: number;
  model: string;
}

export interface RichEditorHandle {
  resetDocument: (markdown: string, resetHistory?: boolean) => void;
  focusStart: () => void;
  focusHeading: (pos: number) => void;
  previewProposedEdit: (edit: ProposedEdit) => boolean;
  getMarkdown: () => string;
  getHtml: () => string;
  getPlainText: () => string;
}

export type PageFontMode = "default" | "serif" | "mono";

interface RichEditorProps {
  mode?: "post" | "research";
  postId: string;
  postType: PostType;
  initialMarkdown: string;
  projectName?: string;
  projectContextPack?: string;
  contextPack: string;
  recentChatTurns: ChatMessage[];
  cadence: CadenceMode;
  pageFont?: PageFontMode;
  placeholder?: string;
  onUploadImage?: (filename: string, base64: string) => Promise<{ url: string }>;
  onMarkdownChange: (markdown: string) => void;
  onOutlineChange: (headings: OutlineHeading[]) => void;
  onStatsChange: (stats: { words: number; chars: number }) => void;
  onTabMetrics?: (metrics: TabMetrics) => void;
  onMlxStarting?: () => void;
  onTabError?: (message: string) => void;
  onTabSuccess?: () => void;
  onChatEditResolved?: (chatEditId: string, status: "accepted" | "rejected") => void;
}

interface CmdKTarget {
  from: number;
  to: number;
  selectedText: string;
  top: number;
  left: number;
}

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
});

function markdownToHtml(md: string): string {
  if (!md.trim()) return "";
  return marked.parse(md, { async: false });
}

function collectHeadings(doc: import("@tiptap/pm/model").Node): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      headings.push({
        level: Number(node.attrs.level ?? 1),
        text: node.textContent.trim() || "Untitled heading",
        pos,
      });
    }
  });
  return headings;
}

function countStats(text: string): { words: number; chars: number } {
  const trimmed = text.trim();
  const words = trimmed ? trimmed.split(/\s+/).length : 0;
  return { words, chars: text.length };
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("File read failed"));
    reader.readAsDataURL(file);
  });
}

export const RichEditor = forwardRef<RichEditorHandle, RichEditorProps>(
  function RichEditor(
    {
      mode = "post",
      postId,
      postType,
      initialMarkdown,
      projectName,
      projectContextPack,
      contextPack,
      recentChatTurns,
      cadence,
      pageFont = "default",
      placeholder,
      onUploadImage,
      onMarkdownChange,
      onOutlineChange,
      onStatsChange,
      onTabMetrics,
      onMlxStarting,
      onTabError,
      onTabSuccess,
      onChatEditResolved,
    },
    ref,
  ) {
    const isResearch = mode === "research";
    const [pendingDiff, setPendingDiff] = useState<PendingDiff | null>(null);
    const [nextEditCue, setNextEditCue] = useState<ActiveNextEditCue | null>(null);
    const [cmdKTarget, setCmdKTarget] = useState<CmdKTarget | null>(null);
    const [cmdKRunning, setCmdKRunning] = useState(false);
    const [cmdKError, setCmdKError] = useState<string | null>(null);
    const [selectionPos, setSelectionPos] = useState<{ top: number; left: number } | null>(null);
    const [slashMenu, setSlashMenu] = useState<SlashMenuSnapshot | null>(null);
    const linkEditingRef = useRef(false);
    const imageInputRef = useRef<HTMLInputElement | null>(null);

    const latestRef = useRef({
      isResearch,
      postId,
      postType,
      projectName,
      projectContextPack,
      contextPack,
      recentChatTurns,
      cadence,
      onUploadImage,
      onMarkdownChange,
      onOutlineChange,
      onStatsChange,
      onTabMetrics,
      onMlxStarting,
      onTabError,
      onTabSuccess,
      onChatEditResolved,
    });
    latestRef.current = {
      isResearch,
      postId,
      postType,
      projectName,
      projectContextPack,
      contextPack,
      recentChatTurns,
      cadence,
      onUploadImage,
      onMarkdownChange,
      onOutlineChange,
      onStatsChange,
      onTabMetrics,
      onMlxStarting,
      onTabError,
      onTabSuccess,
      onChatEditResolved,
    };

    const pendingSettlesRef = useRef<
      Map<
        string,
        {
          id: string;
          postId: string;
          from: number;
          to: number;
          timer: ReturnType<typeof setTimeout>;
        }
      >
    >(new Map());
    const editorInstanceRef = useRef<import("@tiptap/react").Editor | null>(null);
    const historyRef = useRef<EditDiffEntry[]>([]);
    const openCmdKRef = useRef<() => void>(() => {});
    const executeSlashCommandRef = useRef<
      (item: SlashCommandItem, trigger: SlashTrigger) => void
    >(() => {});

    const insertImageFile = (file: File) => {
      const ed = editorInstanceRef.current;
      if (!ed) return;
      void fileToBase64(file)
        .then((base64) => {
          const fname = file.name || "pasted-image.png";
          if (latestRef.current.onUploadImage) {
            return latestRef.current.onUploadImage(fname, base64);
          }
          return apiUploadAsset(latestRef.current.postId, fname, base64);
        })
        .then(({ url }) => {
          const view = editorInstanceRef.current?.view;
          if (!view) return;
          const { schema } = view.state;
          const node = schema.nodes.image.create({ src: url });
          const tr = view.state.tr.replaceSelectionWith(node);
          view.dispatch(tr);
        })
        .catch(() => {
          // Keep editor usable on failed upload
        });
    };

    const cmdKShortcut = Extension.create({
      name: "anvilCmdKShortcut",
      addKeyboardShortcuts() {
        return {
          "Mod-k": () => {
            if (latestRef.current.isResearch) return false;
            openCmdKRef.current();
            return true;
          },
        };
      },
    });

    const readMappedRegion = (from: number, to: number): string => {
      const ed = editorInstanceRef.current;
      if (!ed) return "";
      const doc = ed.state.doc;
      const clampedFrom = Math.max(0, Math.min(from, doc.content.size));
      const clampedTo = Math.max(clampedFrom, Math.min(to, doc.content.size));
      const $pos = doc.resolve(clampedFrom);
      return $pos.parent.isTextblock
        ? $pos.parent.textContent
        : doc.textBetween(clampedFrom, clampedTo, "\n");
    };

    const flushSettleEntry = (id: string) => {
      const entry = pendingSettlesRef.current.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pendingSettlesRef.current.delete(id);
      void apiLogTrajectorySettle({
        id: entry.id,
        postId: entry.postId,
        editableRegionAfter: readMappedRegion(entry.from, entry.to),
        settledAt: new Date().toISOString(),
      });
    };

    const scheduleSettleLog = (id: string, from: number, to: number) => {
      const existing = pendingSettlesRef.current.get(id);
      if (existing) clearTimeout(existing.timer);
      const currentPostId = latestRef.current.postId;
      const timer = setTimeout(() => {
        flushSettleEntry(id);
      }, 7000);
      pendingSettlesRef.current.set(id, {
        id,
        postId: currentPostId,
        from,
        to,
        timer,
      });
    };

    const editor = useEditor({
      extensions: [
        StarterKit.configure({
          heading: { levels: [1, 2, 3] },
          link: { openOnClick: false },
        }),
        Image.configure({
          inline: false,
        }),
        Placeholder.configure({
          placeholder:
            placeholder ??
            "Start writing… type / for commands, highlight text to format, pause for Tab, or press ⌘K.",
        }),
        EditHistoryExtension.configure({
          maxEntries: 5,
          onHistoryChange: (entries) => {
            historyRef.current = entries;
          },
        }),
        cmdKShortcut,
        // Shortcut priority: SlashCommand -> GhostText -> InlineDiff -> NextEdit
        SlashCommandExtension.configure({
          commands: isResearch
            ? SLASH_COMMANDS.filter((c) => c.id !== "askAi")
            : SLASH_COMMANDS,
          onSelect: (item, trigger) => {
            executeSlashCommandRef.current(item, trigger);
          },
          onStateChange: (snapshot) => {
            setSlashMenu(snapshot);
          },
        }),
        GhostTextExtension.configure({
          getCadence: () =>
            latestRef.current.isResearch ? "off" : latestRef.current.cadence,
          isSuppressed: () =>
            Boolean(
              editorInstanceRef.current &&
                isSlashCommandOpen(editorInstanceRef.current.state),
            ),
          requestCompletion: async (ctx, signal, onPartial) => {
            const current = latestRef.current;
            const docMarkdown = editor
              ? turndown.turndown(editor.getHTML())
              : "";
            const res = await apiStreamTabCompletion(
              {
                postId: current.postId,
                postType: current.postType,
                docMarkdown,
                prefix: ctx.prefix,
                suffix: ctx.suffix,
                cursorOffset: ctx.cursorOffset,
                editableRegionBefore: ctx.editableRegionBefore,
                projectName: current.projectName,
                projectContextPack: current.projectContextPack,
                contextPack: current.contextPack,
                recentChatTurns: current.recentChatTurns,
                recentEdits: editor
                  ? getEditHistorySnapshot(editor.state)
                  : historyRef.current,
                cadence: current.cadence,
              },
              (partial) => onPartial?.(partial),
              signal,
            );
            if (res.skippedReason === "mlx_starting") {
              current.onMlxStarting?.();
            } else if (!res.skippedReason) {
              current.onTabSuccess?.();
              current.onTabMetrics?.({
                latencyMs: res.latencyMs,
                cachedInputTokens: res.cachedInputTokens,
                model: res.model,
              });
            }
            if (!res.suggestion) return null;
            return {
              suggestion: res.suggestion,
              provider: res.provider,
              model: res.model,
              latencyMs: res.latencyMs,
            };
          },
          onError: (err) => {
            latestRef.current.onTabError?.(err.message);
          },
          onOutcome: (
            suggestion: ActiveGhostSuggestion,
            outcome,
            acceptedText,
          ) => {
            const current = latestRef.current;
            const docSnapshot = editor
              ? turndown.turndown(editor.getHTML())
              : "";
            void apiLogTrajectoryEvent({
              id: suggestion.id,
              postId: current.postId,
              kind: "tab",
              timestamp: new Date().toISOString(),
              docSnapshot,
              contextPack: current.contextPack,
              recentEdits: editor
                ? getEditHistorySnapshot(editor.state)
                : historyRef.current,
              editableRegionBefore: suggestion.editableRegionBefore,
              cursorOffset: suggestion.cursorOffset,
              prediction: suggestion.fullText,
              provider: suggestion.provider,
              model: suggestion.model,
              latencyMs: suggestion.latencyMs,
              outcome,
              acceptedText,
            });
            const acceptedLen = acceptedText?.length ?? 0;
            scheduleSettleLog(
              suggestion.id,
              suggestion.pos,
              suggestion.pos + Math.max(1, acceptedLen),
            );
          },
        }),
        InlineDiffExtension.configure({
          onPendingDiffChange: (diff) => setPendingDiff(diff),
          onDiffOutcome: (diff, outcome, acceptedText) => {
            const current = latestRef.current;
            const docSnapshot = editor
              ? turndown.turndown(editor.getHTML())
              : "";
            void apiLogTrajectoryEvent({
              id: diff.id,
              postId: current.postId,
              kind: diff.source,
              timestamp: new Date().toISOString(),
              docSnapshot,
              contextPack: current.contextPack,
              recentEdits: editor
                ? getEditHistorySnapshot(editor.state)
                : historyRef.current,
              editableRegionBefore: diff.originalText,
              cursorOffset: diff.from,
              prediction: diff.replacementText,
              provider: diff.provider ?? "anthropic",
              model: diff.model ?? "",
              latencyMs: diff.latencyMs ?? 0,
              outcome,
              acceptedText,
            });
            const settleEnd =
              outcome === "accepted_full"
                ? diff.from + Math.max(1, diff.replacementText.length)
                : diff.to;
            scheduleSettleLog(diff.id, diff.from, settleEnd);

            if (diff.source === "chat" && diff.chatEditId) {
              if (outcome === "accepted_full") {
                current.onChatEditResolved?.(diff.chatEditId, "accepted");
              } else if (outcome === "rejected_explicit") {
                current.onChatEditResolved?.(diff.chatEditId, "rejected");
              }
            }
          },
        }),
        NextEditExtension.configure({
          getCadence: () =>
            latestRef.current.isResearch ? "off" : latestRef.current.cadence,
          requestNextEdit: async (ctx, signal) => {
            const current = latestRef.current;
            return apiPredictNextEdit(
              {
                postId: current.postId,
                postType: current.postType,
                blocks: ctx.blocks.map((b) => ({
                  blockIndex: b.blockIndex,
                  type: b.type,
                  text: b.text,
                })),
                activeBlockIndex: ctx.activeBlockIndex,
                recentEdits: ctx.recentEdits,
                projectName: current.projectName,
                projectContextPack: current.projectContextPack,
                contextPack: current.contextPack,
              },
              signal,
            );
          },
          onCueChange: (cue) => setNextEditCue(cue),
          onOutcome: (cue, outcome) => {
            const current = latestRef.current;
            const docSnapshot = editor
              ? turndown.turndown(editor.getHTML())
              : "";
            void apiLogTrajectoryEvent({
              id: cue.id,
              postId: current.postId,
              kind: "next_edit",
              timestamp: new Date().toISOString(),
              docSnapshot,
              contextPack: current.contextPack,
              recentEdits: editor
                ? getEditHistorySnapshot(editor.state)
                : historyRef.current,
              editableRegionBefore: cue.originalText,
              cursorOffset: cue.from,
              prediction: cue.proposedText,
              provider: cue.provider,
              model: cue.model,
              latencyMs: cue.latencyMs,
              outcome,
            });
            scheduleSettleLog(cue.id, cue.from, cue.to);
          },
        }),
      ],
      content: markdownToHtml(initialMarkdown),
      editorProps: {
        attributes: {
          class: "anvil-prose min-h-[65vh] pb-32",
        },
        handlePaste(view, event) {
          const items = event.clipboardData?.items;
          if (!items) return false;
          for (const item of Array.from(items)) {
            if (!item.type.startsWith("image/")) continue;
            const file = item.getAsFile();
            if (!file) continue;
            event.preventDefault();
            insertImageFile(file);
            return true;
          }
          return false;
        },
      },
      onCreate({ editor: ed }) {
        editorInstanceRef.current = ed;
        latestRef.current.onOutlineChange(collectHeadings(ed.state.doc));
        latestRef.current.onStatsChange(countStats(ed.getText()));
      },
      onTransaction({ editor: ed, transaction }) {
        if (transaction.docChanged && pendingSettlesRef.current.size > 0) {
          for (const entry of pendingSettlesRef.current.values()) {
            entry.from = transaction.mapping.map(entry.from, -1);
            entry.to = transaction.mapping.map(entry.to, 1);
          }
        }
        setPendingDiff(getPendingDiff(ed.state));
        const { from, to, empty } = ed.state.selection;
        if (empty || from === to || (!ed.view.hasFocus() && !linkEditingRef.current)) {
          setSelectionPos(null);
          return;
        }
        try {
          const coords = ed.view.coordsAtPos(from);
          setSelectionPos({ top: coords.top, left: coords.left });
        } catch {
          setSelectionPos(null);
        }
      },
      onUpdate({ editor: ed }) {
        const md = turndown.turndown(ed.getHTML());
        latestRef.current.onMarkdownChange(md);
        latestRef.current.onOutlineChange(collectHeadings(ed.state.doc));
        latestRef.current.onStatsChange(countStats(ed.getText()));
      },
    });

    openCmdKRef.current = () => {
      if (!editor) return;
      const { from, to, empty, $from } = editor.state.selection;
      let targetFrom = from;
      let targetTo = to;
      if (empty) {
        if (!$from.parent.isTextblock || !$from.parent.textContent.trim()) {
          return;
        }
        targetFrom = $from.start();
        targetTo = $from.end();
      }
      const selectedText = editor.state.doc.textBetween(targetFrom, targetTo, "\n");
      if (!selectedText.trim()) return;

      const coords = editor.view.coordsAtPos(targetFrom);
      setCmdKError(null);
      setCmdKTarget({
        from: targetFrom,
        to: targetTo,
        selectedText,
        top: coords.bottom + 8,
        left: coords.left,
      });
    };

    executeSlashCommandRef.current = (item, trigger) => {
      if (!editor) return;
      const range = { from: trigger.from, to: trigger.to };
      switch (item.id) {
        case "text":
          editor.chain().focus().deleteRange(range).setParagraph().run();
          return;
        case "heading1":
          editor.chain().focus().deleteRange(range).setHeading({ level: 1 }).run();
          return;
        case "heading2":
          editor.chain().focus().deleteRange(range).setHeading({ level: 2 }).run();
          return;
        case "heading3":
          editor.chain().focus().deleteRange(range).setHeading({ level: 3 }).run();
          return;
        case "bulletList":
          editor.chain().focus().deleteRange(range).toggleBulletList().run();
          return;
        case "orderedList":
          editor.chain().focus().deleteRange(range).toggleOrderedList().run();
          return;
        case "blockquote":
          editor.chain().focus().deleteRange(range).toggleBlockquote().run();
          return;
        case "codeBlock":
          editor.chain().focus().deleteRange(range).toggleCodeBlock().run();
          return;
        case "horizontalRule":
          editor.chain().focus().deleteRange(range).setHorizontalRule().run();
          return;
        case "image":
          editor.chain().focus().deleteRange(range).run();
          imageInputRef.current?.click();
          return;
        case "askAi":
          editor.chain().focus().deleteRange(range).run();
          setTimeout(() => openCmdKRef.current(), 0);
          return;
      }
    };

    const handleRunCmdK = async (instruction: string) => {
      if (!editor || !cmdKTarget) return;
      setCmdKRunning(true);
      setCmdKError(null);
      try {
        const current = latestRef.current;
        const docMarkdown = turndown.turndown(editor.getHTML());
        const res = await apiRunCmdK({
          postId: current.postId,
          postType: current.postType,
          instruction,
          selectedText: cmdKTarget.selectedText,
          docMarkdown,
          projectName: current.projectName,
          projectContextPack: current.projectContextPack,
          contextPack: current.contextPack,
          recentChatTurns: current.recentChatTurns,
        });
        if (res.error) {
          setCmdKError(res.error);
          return;
        }
        editor.commands.setPendingDiff({
          id: crypto.randomUUID(),
          source: "cmd_k",
          from: cmdKTarget.from,
          to: cmdKTarget.to,
          originalText: cmdKTarget.selectedText,
          replacementText: res.replacementText,
          summary: res.summary || instruction,
          provider: res.provider,
          model: res.model,
          latencyMs: res.latencyMs,
        });
        setCmdKTarget(null);
        editor.commands.focus();
      } catch (err) {
        setCmdKError(err instanceof Error ? err.message : String(err));
      } finally {
        setCmdKRunning(false);
      }
    };

    useEffect(() => {
      if (!editor) return;
      const fontClass =
        pageFont === "serif"
          ? "anvil-prose anvil-prose--serif min-h-[65vh] pb-32"
          : pageFont === "mono"
            ? "anvil-prose anvil-prose--mono min-h-[65vh] pb-32"
            : "anvil-prose min-h-[65vh] pb-32";
      editor.setOptions({
        editorProps: {
          ...editor.options.editorProps,
          attributes: {
            ...(editor.options.editorProps?.attributes as Record<string, string> | undefined),
            class: fontClass,
          },
        },
      });
    }, [editor, pageFont]);

    useEffect(() => {
      const onScroll = (e: Event) => {
        if (!linkEditingRef.current) {
          setSelectionPos(null);
        }
        const target = e.target as HTMLElement | null;
        if (target?.closest?.("[data-slash-menu]")) return;
        const ed = editorInstanceRef.current;
        if (ed && isSlashCommandOpen(ed.state)) {
          dismissSlashCommand(ed.view);
        }
      };
      const onMouseDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest?.("[data-slash-menu]")) return;
        const ed = editorInstanceRef.current;
        if (ed && isSlashCommandOpen(ed.state)) {
          dismissSlashCommand(ed.view);
        }
      };
      window.addEventListener("scroll", onScroll, true);
      window.addEventListener("mousedown", onMouseDown);
      return () => {
        window.removeEventListener("scroll", onScroll, true);
        window.removeEventListener("mousedown", onMouseDown);
      };
    }, []);

    useEffect(() => {
      editorInstanceRef.current = editor;
    }, [editor]);

    useEffect(() => {
      return () => {
        for (const id of Array.from(pendingSettlesRef.current.keys())) {
          flushSettleEntry(id);
        }
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useImperativeHandle(ref, () => ({
      resetDocument(markdown: string, resetHistory = false) {
        if (!editor) return;
        const html = markdownToHtml(markdown);
        editor.commands.clearPendingDiff();
        editor.commands.resetNextEdit();
        editor.commands.setContent(html, { emitUpdate: false });
        if (resetHistory) {
          editor.commands.resetEditHistory();
          historyRef.current = [];
        }
        latestRef.current.onOutlineChange(collectHeadings(editor.state.doc));
        latestRef.current.onStatsChange(countStats(editor.getText()));
      },
      focusStart() {
        if (!editor) return;
        editor.chain().focus("start").run();
      },
      focusHeading(pos: number) {
        if (!editor) return;
        const clamped = Math.max(0, Math.min(pos + 1, editor.state.doc.content.size));
        editor.chain().focus().setTextSelection(clamped).scrollIntoView().run();
      },
      previewProposedEdit(edit: ProposedEdit): boolean {
        if (!editor) return false;
        const match = findTextRangeInDoc(editor.state.doc, edit.targetText);
        if (!match) return false;
        editor.commands.setPendingDiff({
          id: crypto.randomUUID(),
          source: "chat",
          from: match.from,
          to: match.to,
          originalText: match.matchedText,
          replacementText: edit.replacementText,
          summary: edit.rationale,
          chatEditId: edit.id,
        });
        editor.chain().focus().setTextSelection(match.from).scrollIntoView().run();
        return true;
      },
      getMarkdown() {
        return editor ? turndown.turndown(editor.getHTML()) : "";
      },
      getHtml() {
        return editor ? editor.getHTML() : "";
      },
      getPlainText() {
        return editor ? editor.getText({ blockSeparator: "\n\n" }) : "";
      },
    }));

    return (
      <div className="relative">
        <EditorContent editor={editor} />

        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) insertImageFile(file);
          }}
        />

        {editor && slashMenu && !cmdKTarget && !pendingDiff && (
          <SlashCommandMenu
            snapshot={slashMenu}
            onSelect={(item) => executeSlashCommandRef.current(item, slashMenu.trigger)}
            onHover={(index) => setSlashCommandSelectedIndex(editor.view, index)}
          />
        )}

        {editor && selectionPos && !slashMenu && !cmdKTarget && !pendingDiff && (
          <SelectionToolbar
            editor={editor}
            top={selectionPos.top}
            left={selectionPos.left}
            showAskAi={!isResearch}
            onAskAi={() => openCmdKRef.current()}
            onLinkEditingChange={(editing) => {
              linkEditingRef.current = editing;
            }}
          />
        )}

        {cmdKTarget && (
          <CmdKBar
            selectedText={cmdKTarget.selectedText}
            top={cmdKTarget.top}
            left={cmdKTarget.left}
            running={cmdKRunning}
            error={cmdKError}
            onSubmit={(instruction) => void handleRunCmdK(instruction)}
            onClose={() => {
              setCmdKTarget(null);
              editor?.commands.focus();
            }}
          />
        )}

        {pendingDiff && (
          <div className="notion-popover fixed bottom-6 left-1/2 z-30 flex -translate-x-1/2 items-center gap-3 rounded-[10px] px-3 py-2">
            <div className="max-w-[260px] truncate text-[12.5px] text-[#37352f]">
              <span className="mr-1.5 rounded bg-[rgba(110,86,207,0.09)] px-1.5 py-0.5 text-[10.5px] font-medium text-[#6e56cf]">
                {pendingDiff.source === "cmd_k"
                  ? "⌘K"
                  : pendingDiff.source === "next_edit"
                    ? "Next-Edit"
                    : "Chat"}
              </span>
              {pendingDiff.summary}
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => editor?.commands.acceptPendingDiff()}
                className="flex items-center gap-1 rounded-[6px] bg-[#2383e2] px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-[#1b6ec2]"
              >
                <Check className="h-3 w-3" />
                Accept {pendingDiff.source === "next_edit" ? "(Tab)" : "(⌘↵)"}
              </button>
              <button
                type="button"
                onClick={() => editor?.commands.rejectPendingDiff()}
                className="flex items-center gap-1 rounded-[6px] px-2 py-1 text-[11.5px] font-medium text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
              >
                <X className="h-3 w-3" />
                Reject
              </button>
            </div>
          </div>
        )}

        {!pendingDiff && nextEditCue && (
          <div className="notion-popover fixed bottom-6 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] text-[#37352f]">
            <CornerDownRight className="h-3.5 w-3.5 text-[#cb912f]" />
            <button
              type="button"
              onClick={() => editor?.commands.jumpToNextEdit()}
              className="hover:text-[#2383e2]"
            >
              <span className="font-mono text-[11px] font-semibold">
                Tab → §{nextEditCue.blockIndex + 1}
              </span>
              <span className="ml-1.5 text-[#6f6e69]">· {nextEditCue.reason}</span>
            </button>
            <button
              type="button"
              onClick={() => editor?.commands.dismissNextEdit()}
              title="Dismiss (Esc)"
              className="ml-0.5 rounded-full p-0.5 text-[#9b9a97] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
      </div>
    );
  },
);
