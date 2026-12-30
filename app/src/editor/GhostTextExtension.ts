import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { EditorView } from "@tiptap/pm/view";
import type {
  CadenceMode,
  TabProviderKind,
  TrajectoryOutcome,
} from "../../../shared/types.ts";

export interface ActiveGhostSuggestion {
  id: string;
  pos: number;
  text: string;
  fullText: string;
  acceptedPrefix: string;
  editableRegionBefore: string;
  cursorOffset: number;
  provider: TabProviderKind;
  model: string;
  latencyMs: number;
}

export interface GhostTextOptions {
  getCadence: () => CadenceMode;
  isSuppressed?: () => boolean;
  requestCompletion: (
    ctx: { prefix: string; suffix: string; cursorOffset: number; editableRegionBefore: string },
    signal: AbortSignal,
    onPartial?: (partialSuggestion: string) => void,
  ) => Promise<{
    suggestion: string;
    provider: TabProviderKind;
    model: string;
    latencyMs: number;
  } | null>;
  onOutcome: (
    suggestion: ActiveGhostSuggestion,
    outcome: TrajectoryOutcome,
    acceptedText?: string,
  ) => void;
  onError?: (error: Error) => void;
}

interface GhostPluginState {
  active: ActiveGhostSuggestion | null;
  decorations: DecorationSet;
}

const ghostTextKey = new PluginKey<GhostPluginState>("anvilGhostText");

function buildDecorations(
  doc: EditorView["state"]["doc"],
  active: ActiveGhostSuggestion | null,
): DecorationSet {
  if (!active || !active.text) return DecorationSet.empty;
  const clampedPos = Math.max(0, Math.min(active.pos, doc.content.size));
  const widget = Decoration.widget(
    clampedPos,
    () => {
      const wrap = document.createElement("span");
      wrap.className = "anvil-ghost-wrap";
      wrap.setAttribute("contenteditable", "false");

      const ghost = document.createElement("span");
      ghost.className = "anvil-ghost-text";
      ghost.textContent = active.text;
      wrap.appendChild(ghost);

      const hint = document.createElement("span");
      hint.className = "anvil-ghost-hint";
      hint.textContent = "Tab";
      wrap.appendChild(hint);

      return wrap;
    },
    { side: 1, key: `ghost-${active.id}-${active.text.length}` },
  );
  return DecorationSet.create(doc, [widget]);
}

function nextWordChunk(text: string): string {
  const match = text.match(/^\s*\S+/);
  return match ? match[0] : text;
}

function extractContext(view: EditorView): {
  prefix: string;
  suffix: string;
  cursorOffset: number;
  editableRegionBefore: string;
} {
  const { state } = view;
  const { from } = state.selection;
  const prefix = state.doc.textBetween(0, from, "\n\n", " ");
  const suffix = state.doc.textBetween(from, state.doc.content.size, "\n\n", " ");
  const $from = state.selection.$from;
  const editableRegionBefore = $from.parent.textContent;
  return {
    prefix,
    suffix,
    cursorOffset: $from.parentOffset,
    editableRegionBefore,
  };
}

export const GhostTextExtension = Extension.create<GhostTextOptions>({
  name: "anvilGhostText",

  addOptions() {
    return {
      getCadence: () => "standard",
      isSuppressed: () => false,
      requestCompletion: async () => null,
      onOutcome: () => {},
      onError: () => {},
    };
  },

  addKeyboardShortcuts() {
    return {
      Tab: ({ editor }) => {
        const pluginState = ghostTextKey.getState(editor.state);
        const active = pluginState?.active;
        if (!active || !active.text) return false;
        const { from } = editor.state.selection;
        const inserted = active.text;
        const totalAccepted = active.acceptedPrefix + inserted;
        editor
          .chain()
          .command(({ tr }) => {
            tr.insertText(inserted, from);
            tr.setMeta(ghostTextKey, { clear: true, handledOutcome: true });
            return true;
          })
          .run();
        this.options.onOutcome(active, "accepted_full", totalAccepted);
        return true;
      },
      "Mod-ArrowRight": ({ editor }) => {
        const pluginState = ghostTextKey.getState(editor.state);
        const active = pluginState?.active;
        if (!active || !active.text) return false;
        const chunk = nextWordChunk(active.text);
        const remaining = active.text.slice(chunk.length);
        const nextAccepted = active.acceptedPrefix + chunk;
        const { from } = editor.state.selection;
        editor
          .chain()
          .command(({ tr }) => {
            tr.insertText(chunk, from);
            if (remaining.length > 0) {
              tr.setMeta(ghostTextKey, {
                set: {
                  ...active,
                  pos: from + chunk.length,
                  text: remaining,
                  acceptedPrefix: nextAccepted,
                },
              });
            } else {
              tr.setMeta(ghostTextKey, { clear: true, handledOutcome: true });
            }
            return true;
          })
          .run();
        if (remaining.length === 0) {
          this.options.onOutcome(active, "accepted_full", nextAccepted);
        }
        return true;
      },
      Escape: ({ editor }) => {
        const pluginState = ghostTextKey.getState(editor.state);
        const active = pluginState?.active;
        if (!active || !active.text) return false;
        editor.view.dispatch(
          editor.state.tr.setMeta(ghostTextKey, { clear: true, handledOutcome: true }),
        );
        if (active.acceptedPrefix.length > 0) {
          this.options.onOutcome(active, "accepted_partial", active.acceptedPrefix);
        } else {
          this.options.onOutcome(active, "rejected_explicit");
        }
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    const extensionOptions = this.options;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight: AbortController | null = null;
    let lastTriggerPos = -1;

    const cancelPending = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlight) {
        inFlight.abort();
        inFlight = null;
      }
    };

    const scheduleCompletion = (view: EditorView) => {
      cancelPending();
      const cadence = extensionOptions.getCadence();
      if (cadence === "off") return;
      if (extensionOptions.isSuppressed?.()) return;
      if (!view.hasFocus() || !view.state.selection.empty) return;

      const ctx = extractContext(view);
      if (ctx.prefix.trim().length === 0) return;
      if (/(?:^|\s)\/\S*$/.test(ctx.prefix)) return;

      // Suppress mid-word suggestions
      const before = ctx.prefix.slice(-1);
      const after = ctx.suffix.slice(0, 1);
      if (/[A-Za-z0-9]/.test(before) && /[A-Za-z0-9]/.test(after)) return;

      // In quiet mode, only trigger on whitespace or clause/sentence punctuation
      if (cadence === "quiet" && !/[\s.,;:!?—–\-)\]"'”’]$/.test(before)) {
        return;
      }

      const delayMs = cadence === "quiet" ? 750 : 300;
      const triggerPos = view.state.selection.from;
      lastTriggerPos = triggerPos;

      timer = setTimeout(async () => {
        if (!view.hasFocus() || view.state.selection.from !== triggerPos) return;
        if (extensionOptions.isSuppressed?.()) return;
        const controller = new AbortController();
        inFlight = controller;
        const suggestionId = crypto.randomUUID();
        let showedPartial = false;
        try {
          const result = await extensionOptions.requestCompletion(
            ctx,
            controller.signal,
            (partial) => {
              if (controller.signal.aborted) return;
              if (view.state.selection.from !== lastTriggerPos) return;
              if (!partial) return;
              const current = ghostTextKey.getState(view.state)?.active;
              if (current && current.id === suggestionId && current.acceptedPrefix) {
                return;
              }
              showedPartial = true;
              const activePartial: ActiveGhostSuggestion = {
                id: suggestionId,
                pos: triggerPos,
                text: partial,
                fullText: partial,
                acceptedPrefix: "",
                editableRegionBefore: ctx.editableRegionBefore,
                cursorOffset: ctx.cursorOffset,
                provider: current?.provider ?? "anthropic",
                model: current?.model ?? "",
                latencyMs: current?.latencyMs ?? 0,
              };
              view.dispatch(view.state.tr.setMeta(ghostTextKey, { set: activePartial }));
            },
          );
          if (controller.signal.aborted) return;
          if (!result || !result.suggestion) {
            if (showedPartial && ghostTextKey.getState(view.state)?.active?.id === suggestionId) {
              view.dispatch(
                view.state.tr.setMeta(ghostTextKey, { clear: true, handledOutcome: true }),
              );
            }
            return;
          }
          const current = ghostTextKey.getState(view.state)?.active;
          if (current && current.id === suggestionId && current.acceptedPrefix) {
            // Preserve partial typing/acceptance while finalizing metadata and tail.
            if (result.suggestion.startsWith(current.acceptedPrefix)) {
              const remaining = result.suggestion.slice(current.acceptedPrefix.length);
              if (remaining.length > 0) {
                view.dispatch(
                  view.state.tr.setMeta(ghostTextKey, {
                    set: {
                      ...current,
                      text: remaining,
                      fullText: result.suggestion,
                      provider: result.provider,
                      model: result.model,
                      latencyMs: result.latencyMs,
                    },
                  }),
                );
              }
            }
            return;
          }
          if (view.state.selection.from !== lastTriggerPos) return;

          const active: ActiveGhostSuggestion = {
            id: suggestionId,
            pos: triggerPos,
            text: result.suggestion,
            fullText: result.suggestion,
            acceptedPrefix: "",
            editableRegionBefore: ctx.editableRegionBefore,
            cursorOffset: ctx.cursorOffset,
            provider: result.provider,
            model: result.model,
            latencyMs: result.latencyMs,
          };
          view.dispatch(view.state.tr.setMeta(ghostTextKey, { set: active }));
        } catch (err) {
          if (
            controller.signal.aborted ||
            (err as { name?: string })?.name === "AbortError"
          ) {
            return;
          }
          extensionOptions.onError?.(
            err instanceof Error ? err : new Error(String(err)),
          );
        } finally {
          if (inFlight === controller) inFlight = null;
        }
      }, delayMs);
    };

    return [
      new Plugin<GhostPluginState>({
        key: ghostTextKey,
        state: {
          init() {
            return { active: null, decorations: DecorationSet.empty };
          },
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(ghostTextKey) as
              | { clear?: boolean; set?: ActiveGhostSuggestion; handledOutcome?: boolean }
              | undefined;
            if (meta?.clear) {
              return { active: null, decorations: DecorationSet.empty };
            }
            if (meta?.set) {
              return {
                active: meta.set,
                decorations: buildDecorations(newState.doc, meta.set),
              };
            }
            if (tr.docChanged && prev.active) {
              if (!meta?.handledOutcome && prev.active.acceptedPrefix.length > 0) {
                const dismissed = prev.active;
                queueMicrotask(() => {
                  extensionOptions.onOutcome(
                    dismissed,
                    "accepted_partial",
                    dismissed.acceptedPrefix,
                  );
                });
              }
              return { active: null, decorations: DecorationSet.empty };
            }
            if (tr.selectionSet && prev.active) {
              if (newState.selection.from !== prev.active.pos) {
                if (!meta?.handledOutcome && prev.active.acceptedPrefix.length > 0) {
                  const dismissed = prev.active;
                  queueMicrotask(() => {
                    extensionOptions.onOutcome(
                      dismissed,
                      "accepted_partial",
                      dismissed.acceptedPrefix,
                    );
                  });
                }
                return { active: null, decorations: DecorationSet.empty };
              }
            }
            return prev;
          },
        },
        props: {
          decorations(state) {
            return this.getState(state)?.decorations ?? DecorationSet.empty;
          },
          handleTextInput(view, from, to, text) {
            const state = ghostTextKey.getState(view.state);
            const active = state?.active;
            if (active && from === to && from === active.pos && active.text) {
              // Local prefix-match: advance ghost text with zero network call
              if (active.text.startsWith(text)) {
                const remaining = active.text.slice(text.length);
                const nextAccepted = active.acceptedPrefix + text;
                const tr = view.state.tr.insertText(text, from, to);
                if (remaining.length > 0) {
                  tr.setMeta(ghostTextKey, {
                    set: {
                      ...active,
                      pos: from + text.length,
                      text: remaining,
                      acceptedPrefix: nextAccepted,
                    },
                  });
                } else {
                  tr.setMeta(ghostTextKey, { clear: true, handledOutcome: true });
                  extensionOptions.onOutcome(active, "accepted_full", active.fullText);
                }
                view.dispatch(tr);
                return true;
              }
              // Diverging typing: record single terminal outcome and clear with handledOutcome flag
              const tr = view.state.tr
                .insertText(text, from, to)
                .setMeta(ghostTextKey, { clear: true, handledOutcome: true });
              view.dispatch(tr);
              if (active.acceptedPrefix.length > 0) {
                extensionOptions.onOutcome(
                  active,
                  "accepted_partial",
                  active.acceptedPrefix,
                );
              } else {
                extensionOptions.onOutcome(active, "typed_over");
              }
              return true;
            }
            return false;
          },
        },
        view(view) {
          return {
            update(updatedView, prevState) {
              if (updatedView.state.doc === prevState.doc) return;
              const meta = ghostTextKey.getState(updatedView.state);
              if (meta?.active) return; // Already showing prefix-matched ghost text
              scheduleCompletion(updatedView);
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
