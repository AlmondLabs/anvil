import type { MenuItemConstructorOptions } from "electron";

export type AnvilMenuAction =
  | "open-settings"
  | "open-search"
  | "reveal-data-dir"
  | "new-post"
  | "save-snapshot"
  | "export-markdown"
  | "toggle-left"
  | "toggle-right"
  | "cycle-cadence";

export function buildMacMenuTemplate(
  emit: (action: AnvilMenuAction) => void,
): MenuItemConstructorOptions[] {
  return [
    {
      label: "Anvil",
      submenu: [
        { role: "about", label: "About Anvil" },
        { type: "separator" },
        {
          label: "Settings…",
          accelerator: "CommandOrControl+,",
          click: () => emit("open-settings"),
        },
        {
          label: "Reveal Data Folder",
          click: () => emit("reveal-data-dir"),
        },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "File",
      submenu: [
        {
          label: "New Post",
          accelerator: "CommandOrControl+N",
          click: () => emit("new-post"),
        },
        { type: "separator" },
        {
          label: "Save Rewrite Snapshot",
          accelerator: "CommandOrControl+S",
          click: () => emit("save-snapshot"),
        },
        {
          label: "Export Markdown…",
          accelerator: "CommandOrControl+E",
          click: () => emit("export-markdown"),
        },
        { type: "separator" },
        { role: "close" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "pasteAndMatchStyle" },
        { role: "selectAll" },
        { type: "separator" },
        {
          label: "Quick Search…",
          accelerator: "CommandOrControl+K",
          click: () => emit("open-search"),
        },
      ],
    },
    {
      label: "View",
      submenu: [
        {
          label: "Toggle Context Binder",
          accelerator: "CommandOrControl+\\",
          click: () => emit("toggle-left"),
        },
        {
          label: "Toggle Ideation Chat",
          accelerator: "CommandOrControl+Shift+\\",
          click: () => emit("toggle-right"),
        },
        {
          label: "Cycle Tab Cadence",
          accelerator: "CommandOrControl+Shift+T",
          click: () => emit("cycle-cadence"),
        },
        { type: "separator" },
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { type: "separator" },
        { role: "front" },
      ],
    },
  ];
}
