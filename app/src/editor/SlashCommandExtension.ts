import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

export interface SlashTrigger {
  from: number;
  to: number;
  query: string;
}

export type SlashCommandId =
  | "text"
  | "heading1"
  | "heading2"
  | "heading3"
  | "bulletList"
  | "orderedList"
  | "blockquote"
  | "codeBlock"
  | "horizontalRule"
  | "image"
  | "askAi";

export type SlashCommandGroup = "Basic blocks" | "Media & AI";

export interface SlashCommandItem {
  id: SlashCommandId;
  label: string;
  description: string;
  group: SlashCommandGroup;
  keywords: string[];
  shortcut?: string;
}

export interface SlashMenuSnapshot {
  trigger: SlashTrigger;
  items: SlashCommandItem[];
  selectedIndex: number;
  top: number;
  bottom: number;
  left: number;
}

export interface SlashPluginState {
  active: SlashTrigger | null;
  dismissedFrom: number | null;
  selectedIndex: number;
}

export interface SlashCommandOptions {
  commands: readonly SlashCommandItem[];
  onSelect: (item: SlashCommandItem, trigger: SlashTrigger) => void;
  onStateChange?: (snapshot: SlashMenuSnapshot | null) => void;
}

export const SLASH_COMMANDS: readonly SlashCommandItem[] = [
  {
    id: "text",
    label: "Text",
    description: "Plain paragraph",
    group: "Basic blocks",
    keywords: ["paragraph", "p", "plain", "body"],
  },
  {
    id: "heading1",
    label: "Heading 1",
    description: "Big section heading",
    group: "Basic blocks",
    keywords: ["h1", "title", "big"],
    shortcut: "#",
  },
  {
    id: "heading2",
    label: "Heading 2",
    description: "Medium section heading",
    group: "Basic blocks",
    keywords: ["h2", "subtitle", "section"],
    shortcut: "##",
  },
  {
    id: "heading3",
    label: "Heading 3",
    description: "Small subsection heading",
    group: "Basic blocks",
    keywords: ["h3", "sub"],
    shortcut: "###",
  },
  {
    id: "bulletList",
    label: "Bulleted list",
    description: "Simple unordered list",
    group: "Basic blocks",
    keywords: ["ul", "list", "bullets", "dots", "-"],
    shortcut: "-",
  },
  {
    id: "orderedList",
    label: "Numbered list",
    description: "Ordered numbered list",
    group: "Basic blocks",
    keywords: ["ol", "numbers", "1"],
    shortcut: "1.",
  },
  {
    id: "blockquote",
    label: "Quote",
    description: "Capture a pull-quote or note",
    group: "Basic blocks",
    keywords: ["quote", "callout", "cite", ">"],
    shortcut: ">",
  },
  {
    id: "codeBlock",
    label: "Code block",
    description: "Fenced snippet or prompt",
    group: "Basic blocks",
    keywords: ["code", "pre", "snippet", "fence"],
    shortcut: "```",
  },
  {
    id: "horizontalRule",
    label: "Divider",
    description: "Visual section separator",
    group: "Basic blocks",
    keywords: ["hr", "line", "separator", "rule", "---"],
    shortcut: "---",
  },
  {
    id: "image",
    label: "Image",
    description: "Upload & embed an image",
    group: "Media & AI",
    keywords: ["img", "photo", "picture", "upload", "media"],
  },
  {
    id: "askAi",
    label: "Ask AI",
    description: "Rewrite current paragraph with ⌘J",
    group: "Media & AI",
    keywords: ["ai", "edit", "rewrite", "cmdj", "cmdk", "sparkle"],
    shortcut: "⌘J",
  },
];

const SLASH_TRIGGER_RE = /(?:^|\s)(\/([^\s/]*))$/;

export function detectSlashTrigger(
  textBeforeCursor: string,
  parentStartPos: number,
  inCodeBlock: boolean,
): SlashTrigger | null {
  if (inCodeBlock) return null;
  const match = SLASH_TRIGGER_RE.exec(textBeforeCursor);
  if (!match) return null;
  const token = match[1];
  const query = match[2] ?? "";
  const slashStartIndex = match.index + match[0].length - token.length;
  return {
    from: parentStartPos + slashStartIndex,
    to: parentStartPos + textBeforeCursor.length,
    query,
  };
}

function scoreSlashCommand(item: SlashCommandItem, query: string): number {
  const label = item.label.toLowerCase();
  const description = item.description.toLowerCase();
  const keywords = item.keywords.map((k) => k.toLowerCase());

  if (label === query || keywords.includes(query)) return 0;
  if (label.startsWith(query) || keywords.some((k) => k.startsWith(query))) return 1;
  if (label.includes(query) || keywords.some((k) => k.includes(query))) return 2;
  if (description.includes(query)) return 3;
  return -1;
}

export function filterSlashCommands(
  commands: readonly SlashCommandItem[],
  query: string,
): SlashCommandItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...commands];

  const ranked: Array<{ item: SlashCommandItem; score: number; index: number }> = [];
  for (let i = 0; i < commands.length; i += 1) {
    const item = commands[i];
    const score = scoreSlashCommand(item, normalized);
    if (score >= 0) {
      ranked.push({ item, score, index: i });
    }
  }
  ranked.sort((a, b) => a.score - b.score || a.index - b.index);
  return ranked.map((entry) => entry.item);
}

interface SlashPluginMeta {
  dismiss?: number;
  setSelectedIndex?: number;
}

export const slashCommandKey = new PluginKey<SlashPluginState>("anvilSlashCommand");

function getTriggerFromState(state: EditorState): SlashTrigger | null {
  if (!state.selection.empty) return null;
  const { $from } = state.selection;
  if (!$from.parent.isTextblock) return null;
  const inCodeBlock =
    $from.parent.type.spec.code === true || $from.parent.type.name === "codeBlock";
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, "\n", "\ufffc");
  return detectSlashTrigger(textBefore, $from.start(), inCodeBlock);
}

export function getSlashCommandState(state: EditorState): SlashPluginState | undefined {
  return slashCommandKey.getState(state);
}

export function isSlashCommandOpen(state: EditorState): boolean {
  return Boolean(slashCommandKey.getState(state)?.active);
}

export function dismissSlashCommand(view: EditorView): void {
  const pluginState = slashCommandKey.getState(view.state);
  if (!pluginState?.active) return;
  view.dispatch(
    view.state.tr.setMeta(slashCommandKey, {
      dismiss: pluginState.active.from,
    } satisfies SlashPluginMeta),
  );
}

export function setSlashCommandSelectedIndex(view: EditorView, index: number): void {
  const pluginState = slashCommandKey.getState(view.state);
  if (!pluginState?.active) return;
  view.dispatch(
    view.state.tr.setMeta(slashCommandKey, {
      setSelectedIndex: index,
    } satisfies SlashPluginMeta),
  );
}

export const SlashCommandExtension = Extension.create<SlashCommandOptions>({
  name: "anvilSlashCommand",
  priority: 1000,

  addOptions() {
    return {
      commands: SLASH_COMMANDS,
      onSelect: () => {},
      onStateChange: undefined,
    };
  },

  addKeyboardShortcuts() {
    const moveSelection = (view: EditorView, delta: number): boolean => {
      const pluginState = slashCommandKey.getState(view.state);
      if (!pluginState?.active) return false;
      const items = filterSlashCommands(this.options.commands, pluginState.active.query);
      if (items.length === 0) return true;
      const next = (pluginState.selectedIndex + delta + items.length) % items.length;
      view.dispatch(
        view.state.tr.setMeta(slashCommandKey, {
          setSelectedIndex: next,
        } satisfies SlashPluginMeta),
      );
      return true;
    };

    const selectCurrent = (view: EditorView): boolean => {
      const pluginState = slashCommandKey.getState(view.state);
      if (!pluginState?.active) return false;
      const items = filterSlashCommands(this.options.commands, pluginState.active.query);
      if (items.length === 0) return false;
      const index = Math.max(0, Math.min(pluginState.selectedIndex, items.length - 1));
      const item = items[index];
      if (!item) return false;
      this.options.onSelect(item, pluginState.active);
      return true;
    };

    return {
      ArrowDown: ({ editor }) => moveSelection(editor.view, 1),
      ArrowUp: ({ editor }) => moveSelection(editor.view, -1),
      Enter: ({ editor }) => selectCurrent(editor.view),
      Tab: ({ editor }) => selectCurrent(editor.view),
      Escape: ({ editor }) => {
        const pluginState = slashCommandKey.getState(editor.state);
        if (!pluginState?.active) return false;
        dismissSlashCommand(editor.view);
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    const extensionOptions = this.options;
    let lastEmitKey = "";

    const emitSnapshot = (view: EditorView) => {
      const onStateChange = extensionOptions.onStateChange;
      if (!onStateChange) return;

      const pluginState = slashCommandKey.getState(view.state);
      const trigger = pluginState?.active ?? null;
      if (!trigger) {
        if (lastEmitKey !== "null") {
          lastEmitKey = "null";
          onStateChange(null);
        }
        return;
      }

      const items = filterSlashCommands(extensionOptions.commands, trigger.query);
      const selectedIndex =
        items.length > 0
          ? Math.max(0, Math.min(pluginState?.selectedIndex ?? 0, items.length - 1))
          : 0;

      let coords: { top: number; bottom: number; left: number };
      try {
        coords = view.coordsAtPos(Math.min(trigger.from, view.state.doc.content.size));
      } catch {
        if (lastEmitKey !== "null") {
          lastEmitKey = "null";
          onStateChange(null);
        }
        return;
      }

      const nextKey = [
        trigger.from,
        trigger.to,
        trigger.query,
        selectedIndex,
        items.length,
        Math.round(coords.top),
        Math.round(coords.bottom),
        Math.round(coords.left),
      ].join(":");
      if (nextKey === lastEmitKey) return;
      lastEmitKey = nextKey;

      onStateChange({
        trigger,
        items,
        selectedIndex,
        top: coords.top,
        bottom: coords.bottom,
        left: coords.left,
      });
    };

    return [
      new Plugin<SlashPluginState>({
        key: slashCommandKey,
        state: {
          init() {
            return { active: null, dismissedFrom: null, selectedIndex: 0 };
          },
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(slashCommandKey) as SlashPluginMeta | undefined;
            if (meta?.dismiss !== undefined) {
              return {
                active: null,
                dismissedFrom: meta.dismiss,
                selectedIndex: 0,
              };
            }

            if (meta?.setSelectedIndex !== undefined && prev.active) {
              const items = filterSlashCommands(extensionOptions.commands, prev.active.query);
              const clamped =
                items.length > 0
                  ? Math.max(0, Math.min(meta.setSelectedIndex, items.length - 1))
                  : 0;
              return {
                ...prev,
                selectedIndex: clamped,
              };
            }

            const trigger = getTriggerFromState(newState);
            if (!trigger) {
              return { active: null, dismissedFrom: null, selectedIndex: 0 };
            }

            if (prev.dismissedFrom === trigger.from) {
              return { active: null, dismissedFrom: prev.dismissedFrom, selectedIndex: 0 };
            }

            const items = filterSlashCommands(extensionOptions.commands, trigger.query);
            if (
              prev.active &&
              prev.active.from === trigger.from &&
              prev.active.query === trigger.query
            ) {
              const clamped =
                items.length > 0
                  ? Math.max(0, Math.min(prev.selectedIndex, items.length - 1))
                  : 0;
              return {
                active: trigger,
                dismissedFrom: null,
                selectedIndex: clamped,
              };
            }

            return {
              active: trigger,
              dismissedFrom: null,
              selectedIndex: 0,
            };
          },
        },
        view(view) {
          emitSnapshot(view);
          return {
            update(updatedView) {
              emitSnapshot(updatedView);
            },
            destroy() {
              if (lastEmitKey !== "null") {
                lastEmitKey = "null";
                extensionOptions.onStateChange?.(null);
              }
            },
          };
        },
      }),
    ];
  },
});
