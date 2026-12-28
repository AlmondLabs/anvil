import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditDiffEntry } from "../../../shared/types.ts";
import { findActiveBlockIndex } from "./diffMapper.ts";

export interface EditHistoryOptions {
  maxEntries: number;
  coalesceMs?: number;
  onHistoryChange?: (entries: EditDiffEntry[]) => void;
}

const editHistoryKey = new PluginKey<EditDiffEntry[]>("anvilEditHistory");

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    anvilEditHistory: {
      resetEditHistory: () => ReturnType;
    };
  }
}

export const EditHistoryExtension = Extension.create<EditHistoryOptions>({
  name: "anvilEditHistory",

  addOptions() {
    return {
      maxEntries: 5,
      coalesceMs: 4000,
    };
  },

  addCommands() {
    return {
      resetEditHistory:
        () =>
        ({ tr, dispatch }) => {
          if (dispatch) {
            dispatch(tr.setMeta(editHistoryKey, { reset: true }));
          }
          return true;
        },
    };
  },

  addProseMirrorPlugins() {
    const { maxEntries, coalesceMs = 4000, onHistoryChange } = this.options;
    return [
      new Plugin<EditDiffEntry[]>({
        key: editHistoryKey,
        state: {
          init() {
            return [];
          },
          apply(tr, prev, oldState, newState) {
            const meta = tr.getMeta(editHistoryKey) as { reset?: boolean } | undefined;
            if (meta?.reset) {
              onHistoryChange?.([]);
              return [];
            }
            if (!tr.docChanged) return prev;
            if (tr.getMeta("anvilSkipHistory")) return prev;

            const blockIndex = findActiveBlockIndex(newState.doc, newState.selection.from);
            if (blockIndex < 0) return prev;

            const $old = oldState.selection.$from;
            const $new = newState.selection.$from;
            const before = $old.parent.isTextblock ? $old.parent.textContent.slice(0, 240) : "";
            const after = $new.parent.isTextblock ? $new.parent.textContent.slice(0, 240) : "";
            if (before === after) return prev;

            const nowMs = Date.now();
            const nowIso = new Date(nowMs).toISOString();
            const last = prev[prev.length - 1];
            let next: EditDiffEntry[];

            if (
              last &&
              last.blockIndex === blockIndex &&
              nowMs - Date.parse(last.timestamp) < coalesceMs
            ) {
              if (last.before === after) {
                next = prev.slice(0, -1);
              } else {
                next = [
                  ...prev.slice(0, -1),
                  { ...last, after, timestamp: nowIso },
                ];
              }
            } else {
              const entry: EditDiffEntry = {
                timestamp: nowIso,
                before,
                after,
                blockIndex,
              };
              next = [...prev, entry].slice(-maxEntries);
            }

            onHistoryChange?.(next);
            return next;
          },
        },
      }),
    ];
  },
});

export function getEditHistorySnapshot(
  state: import("@tiptap/pm/state").EditorState,
): EditDiffEntry[] {
  return editHistoryKey.getState(state) ?? [];
}
