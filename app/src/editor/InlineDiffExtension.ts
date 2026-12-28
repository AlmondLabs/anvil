import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { DecorationSet } from "@tiptap/pm/view";
import type { TabProviderKind, TrajectoryOutcome } from "../../../shared/types.ts";
import {
  applyMarkPreservingDiff,
  buildDiffDecorations,
} from "./diffMapper.ts";

export interface PendingDiff {
  id: string;
  source: "cmd_k" | "next_edit" | "chat";
  from: number;
  to: number;
  originalText: string;
  replacementText: string;
  summary: string;
  provider?: TabProviderKind;
  model?: string;
  latencyMs?: number;
  chatEditId?: string;
}

export interface InlineDiffOptions {
  onPendingDiffChange?: (diff: PendingDiff | null) => void;
  onDiffOutcome?: (
    diff: PendingDiff,
    outcome: TrajectoryOutcome,
    acceptedText?: string,
  ) => void;
}

interface InlineDiffState {
  active: PendingDiff | null;
  decorations: DecorationSet;
}

export const inlineDiffKey = new PluginKey<InlineDiffState>("anvilInlineDiff");

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    anvilInlineDiff: {
      setPendingDiff: (diff: PendingDiff) => ReturnType;
      clearPendingDiff: () => ReturnType;
      acceptPendingDiff: () => ReturnType;
      rejectPendingDiff: () => ReturnType;
    };
  }
}

export function getPendingDiff(
  state: import("@tiptap/pm/state").EditorState,
): PendingDiff | null {
  return inlineDiffKey.getState(state)?.active ?? null;
}

export const InlineDiffExtension = Extension.create<InlineDiffOptions>({
  name: "anvilInlineDiff",

  addOptions() {
    return {};
  },

  addCommands() {
    return {
      setPendingDiff:
        (diff) =>
        ({ tr, dispatch }) => {
          if (dispatch) {
            dispatch(tr.setMeta(inlineDiffKey, { set: diff }));
            this.options.onPendingDiffChange?.(diff);
          }
          return true;
        },
      clearPendingDiff:
        () =>
        ({ tr, dispatch }) => {
          if (dispatch) {
            dispatch(tr.setMeta(inlineDiffKey, { clear: true }));
            this.options.onPendingDiffChange?.(null);
          }
          return true;
        },
      acceptPendingDiff:
        () =>
        ({ state, tr, dispatch }) => {
          const active = inlineDiffKey.getState(state)?.active;
          if (!active) return false;
          if (dispatch) {
            applyMarkPreservingDiff(tr, active.from, active.to, active.replacementText);
            tr.setMeta(inlineDiffKey, { clear: true });
            dispatch(tr);
            this.options.onPendingDiffChange?.(null);
            this.options.onDiffOutcome?.(
              active,
              "accepted_full",
              active.replacementText,
            );
          }
          return true;
        },
      rejectPendingDiff:
        () =>
        ({ state, tr, dispatch }) => {
          const active = inlineDiffKey.getState(state)?.active;
          if (!active) return false;
          if (dispatch) {
            tr.setMeta(inlineDiffKey, { clear: true });
            dispatch(tr);
            this.options.onPendingDiffChange?.(null);
            this.options.onDiffOutcome?.(active, "rejected_explicit");
          }
          return true;
        },
    };
  },

  addKeyboardShortcuts() {
    return {
      "Mod-Enter": ({ editor }) => {
        const active = inlineDiffKey.getState(editor.state)?.active;
        if (!active) return false;
        return editor.commands.acceptPendingDiff();
      },
      Tab: ({ editor }) => {
        const active = inlineDiffKey.getState(editor.state)?.active;
        if (!active || active.source !== "next_edit") return false;
        return editor.commands.acceptPendingDiff();
      },
      Escape: ({ editor }) => {
        const active = inlineDiffKey.getState(editor.state)?.active;
        if (!active) return false;
        return editor.commands.rejectPendingDiff();
      },
    };
  },

  addProseMirrorPlugins() {
    const extensionOptions = this.options;
    return [
      new Plugin<InlineDiffState>({
        key: inlineDiffKey,
        state: {
          init() {
            return { active: null, decorations: DecorationSet.empty };
          },
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(inlineDiffKey) as
              | { clear?: boolean; set?: PendingDiff }
              | undefined;
            if (meta?.clear) {
              return { active: null, decorations: DecorationSet.empty };
            }
            if (meta?.set) {
              return {
                active: meta.set,
                decorations: buildDiffDecorations(
                  newState.doc,
                  meta.set.from,
                  meta.set.to,
                  meta.set.replacementText,
                ),
              };
            }
            if (tr.docChanged && prev.active) {
              // User edited manually while a diff preview was open -> auto-dismiss cleanly.
              const dismissed = prev.active;
              queueMicrotask(() => {
                extensionOptions.onPendingDiffChange?.(null);
                extensionOptions.onDiffOutcome?.(dismissed, "typed_over");
              });
              return { active: null, decorations: DecorationSet.empty };
            }
            return prev;
          },
        },
        props: {
          decorations(state) {
            return this.getState(state)?.decorations ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});
