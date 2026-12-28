import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { EditorView } from "@tiptap/pm/view";
import type {
  CadenceMode,
  DocumentBlock,
  EditDiffEntry,
  NextEditSuggestion,
  TabProviderKind,
  TrajectoryOutcome,
} from "../../../shared/types.ts";
import { extractDocumentBlocks, findActiveBlockIndex } from "./diffMapper.ts";
import { getEditHistorySnapshot } from "./EditHistoryExtension.ts";
import { getPendingDiff, inlineDiffKey } from "./InlineDiffExtension.ts";

export interface ActiveNextEditCue {
  id: string;
  blockIndex: number;
  from: number;
  to: number;
  originalText: string;
  proposedText: string;
  reason: string;
  provider: TabProviderKind;
  model: string;
  latencyMs: number;
}

export interface NextEditOptions {
  getCadence: () => CadenceMode;
  requestNextEdit: (
    ctx: {
      blocks: DocumentBlock[];
      activeBlockIndex: number;
      recentEdits: EditDiffEntry[];
    },
    signal: AbortSignal,
  ) => Promise<{
    suggestion: NextEditSuggestion | null;
    provider: TabProviderKind;
    model: string;
    latencyMs: number;
  }>;
  onCueChange?: (cue: ActiveNextEditCue | null) => void;
  onOutcome?: (
    cue: ActiveNextEditCue,
    outcome: TrajectoryOutcome,
  ) => void;
}

interface NextEditState {
  cue: ActiveNextEditCue | null;
  decorations: DecorationSet;
}

export const nextEditKey = new PluginKey<NextEditState>("anvilNextEdit");

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    anvilNextEdit: {
      resetNextEdit: () => ReturnType;
      jumpToNextEdit: () => ReturnType;
      dismissNextEdit: () => ReturnType;
    };
  }
}

function buildCueDecoration(
  doc: EditorView["state"]["doc"],
  cue: ActiveNextEditCue | null,
): DecorationSet {
  if (!cue) return DecorationSet.empty;
  const clamped = Math.max(0, Math.min(cue.to, doc.content.size));
  const widget = Decoration.widget(
    clamped,
    () => {
      const span = document.createElement("span");
      span.className = "anvil-next-edit-cue";
      span.setAttribute("contenteditable", "false");
      span.textContent = `Tab → §${cue.blockIndex + 1}`;
      return span;
    },
    { side: 1, key: `next-edit-${cue.id}` },
  );
  return DecorationSet.create(doc, [widget]);
}

export const NextEditExtension = Extension.create<NextEditOptions>({
  name: "anvilNextEdit",

  addOptions() {
    return {
      getCadence: () => "standard",
      requestNextEdit: async () => ({
        suggestion: null,
        provider: "anthropic",
        model: "",
        latencyMs: 0,
      }),
    };
  },

  addCommands() {
    return {
      resetNextEdit:
        () =>
        ({ tr, dispatch }) => {
          if (dispatch) {
            dispatch(tr.setMeta(nextEditKey, { clear: true, resetTracking: true }));
            this.options.onCueChange?.(null);
          }
          return true;
        },
      jumpToNextEdit:
        () =>
        ({ editor, state, tr, dispatch }) => {
          const cue = nextEditKey.getState(state)?.cue;
          if (!cue) return false;
          if (dispatch) {
            const clampedFrom = Math.max(0, Math.min(cue.from, state.doc.content.size));
            const clampedTo = Math.max(clampedFrom, Math.min(cue.to, state.doc.content.size));
            tr.setMeta(nextEditKey, { clear: true });
            tr.setMeta(inlineDiffKey, {
              set: {
                id: cue.id,
                source: "next_edit",
                from: clampedFrom,
                to: clampedTo,
                originalText: cue.originalText,
                replacementText: cue.proposedText,
                summary: cue.reason,
                provider: cue.provider,
                model: cue.model,
                latencyMs: cue.latencyMs,
              },
            });
            dispatch(tr);
            this.options.onCueChange?.(null);
            editor.commands.setTextSelection(clampedFrom);
            editor.commands.scrollIntoView();
          }
          return true;
        },
      dismissNextEdit:
        () =>
        ({ state, tr, dispatch }) => {
          const cue = nextEditKey.getState(state)?.cue;
          if (!cue) return false;
          if (dispatch) {
            tr.setMeta(nextEditKey, { clear: true });
            dispatch(tr);
            this.options.onCueChange?.(null);
            this.options.onOutcome?.(cue, "rejected_explicit");
          }
          return true;
        },
    };
  },

  addKeyboardShortcuts() {
    return {
      Tab: ({ editor }) => {
        if (getPendingDiff(editor.state)) return false;
        const cue = nextEditKey.getState(editor.state)?.cue;
        if (!cue) return false;
        return editor.commands.jumpToNextEdit();
      },
      Escape: ({ editor }) => {
        if (getPendingDiff(editor.state)) return false;
        const cue = nextEditKey.getState(editor.state)?.cue;
        if (!cue) return false;
        return editor.commands.dismissNextEdit();
      },
    };
  },

  addProseMirrorPlugins() {
    const extensionOptions = this.options;
    let pauseTimer: ReturnType<typeof setTimeout> | null = null;
    let inFlight: AbortController | null = null;
    let lastEditedBlock: number | null = null;
    let editedBlockDelta = 0;

    const cancelPending = () => {
      if (pauseTimer) {
        clearTimeout(pauseTimer);
        pauseTimer = null;
      }
      if (inFlight) {
        inFlight.abort();
        inFlight = null;
      }
    };

    const runCheck = async (view: EditorView, activeBlockIndex: number) => {
      if (extensionOptions.getCadence() === "off") return;
      if (getPendingDiff(view.state)) return;

      const blocks = extractDocumentBlocks(view.state.doc);
      if (blocks.length < 2) return;
      const recentEdits = getEditHistorySnapshot(view.state);
      if (recentEdits.length === 0) return;

      const snapshotDoc = view.state.doc;
      cancelPending();
      const controller = new AbortController();
      inFlight = controller;
      try {
        const res = await extensionOptions.requestNextEdit(
          { blocks, activeBlockIndex, recentEdits },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (!res.suggestion) return;
        if (view.state.doc !== snapshotDoc) return;
        if (getPendingDiff(view.state)) return;

        const targetBlock = blocks.find(
          (b) => b.blockIndex === res.suggestion?.blockIndex,
        );
        if (!targetBlock || targetBlock.blockIndex === activeBlockIndex) return;
        const cue: ActiveNextEditCue = {
          id: crypto.randomUUID(),
          blockIndex: targetBlock.blockIndex,
          from: targetBlock.from,
          to: targetBlock.to,
          originalText: targetBlock.text,
          proposedText: res.suggestion.proposedText,
          reason: res.suggestion.reason,
          provider: res.provider,
          model: res.model,
          latencyMs: res.latencyMs,
        };
        view.dispatch(view.state.tr.setMeta(nextEditKey, { set: cue }));
        extensionOptions.onCueChange?.(cue);
      } catch {
        // Silent failure for background Next-Edit checks.
      } finally {
        if (inFlight === controller) inFlight = null;
      }
    };

    return [
      new Plugin<NextEditState>({
        key: nextEditKey,
        state: {
          init() {
            return { cue: null, decorations: DecorationSet.empty };
          },
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(nextEditKey) as
              | { clear?: boolean; set?: ActiveNextEditCue; resetTracking?: boolean }
              | undefined;
            if (meta?.resetTracking) {
              cancelPending();
              lastEditedBlock = null;
              editedBlockDelta = 0;
            }
            if (meta?.clear) {
              return { cue: null, decorations: DecorationSet.empty };
            }
            if (meta?.set) {
              return {
                cue: meta.set,
                decorations: buildCueDecoration(newState.doc, meta.set),
              };
            }
            if (tr.docChanged && prev.cue) {
              const dismissed = prev.cue;
              queueMicrotask(() => {
                extensionOptions.onCueChange?.(null);
                extensionOptions.onOutcome?.(dismissed, "typed_over");
              });
              return { cue: null, decorations: DecorationSet.empty };
            }
            return prev;
          },
        },
        props: {
          decorations(state) {
            return this.getState(state)?.decorations ?? DecorationSet.empty;
          },
        },
        view() {
          return {
            update(updatedView, prevState) {
              if (extensionOptions.getCadence() === "off") return;

              const prevBlock = findActiveBlockIndex(
                prevState.doc,
                prevState.selection.from,
              );
              const nextBlock = findActiveBlockIndex(
                updatedView.state.doc,
                updatedView.state.selection.from,
              );

              if (updatedView.state.doc !== prevState.doc) {
                if (nextBlock < 0) return;
                const delta = Math.abs(
                  updatedView.state.doc.textContent.length -
                    prevState.doc.textContent.length,
                );
                if (lastEditedBlock === nextBlock) {
                  editedBlockDelta += Math.max(1, delta);
                } else {
                  lastEditedBlock = nextBlock;
                  editedBlockDelta = Math.max(1, delta);
                }

                if (pauseTimer) clearTimeout(pauseTimer);
                if (editedBlockDelta >= 4) {
                  const capturedBlock = nextBlock;
                  pauseTimer = setTimeout(() => {
                    void runCheck(updatedView, capturedBlock);
                  }, 1750);
                }
                return;
              }

              // Leaving an edited block triggers a Next-Edit check right away.
              if (
                prevBlock >= 0 &&
                prevBlock !== nextBlock &&
                lastEditedBlock === prevBlock &&
                editedBlockDelta >= 4
              ) {
                const settledBlock = prevBlock;
                lastEditedBlock = null;
                editedBlockDelta = 0;
                void runCheck(updatedView, settledBlock);
              }
            },
            destroy() {
              cancelPending();
            },
          };
        },
      }),
    ];
  },
});
