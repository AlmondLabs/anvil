import { createHash, randomBytes } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  protocol,
  shell,
  type IpcMainEvent,
  type WebContents,
  type WebFrameMain,
} from "electron";
import { AnvilDaemonSupervisor } from "./daemon.ts";
import {
  DAEMON_EVENT,
  handleInvokes,
  MENU_EVENT,
  openableUrl,
  sendEvent,
  type InvokeHandler,
} from "./ipc.ts";
import { buildMacMenuTemplate } from "./menus.ts";
import { APP_ORIGIN, SCHEME, serveApp } from "./scheme.ts";
import {
  linkLeavesAnvil,
  mainWindowOptions,
  sameOrigin,
  trafficLights,
} from "./windows.ts";

const log = (line: string) => console.error(`anvil: ${line}`);
app.setName("Anvil");
const runtimeDir = app.getAppPath();
const checkout = process.env.ANVIL_CHECKOUT_DIR || join(runtimeDir, "..", "..");
const devUrl = process.env.ANVIL_DEV_URL || null;
const isMac = process.platform === "darwin";
const daemonPort = Number(process.env.ANVIL_PORT ?? 42424);
const daemonBaseUrl = `http://127.0.0.1:${daemonPort}`;
const home = process.env.HOME || homedir();
const dataDir = process.env.ANVIL_DATA_DIR || join(home, ".anvil");
const pageRoot = app.isPackaged
  ? join(process.resourcesPath, "resources", "app")
  : join(checkout, "app", "dist");
const daemonEntry = app.isPackaged
  ? join(process.resourcesPath, "resources", "daemon", "daemon.mjs")
  : join(checkout, "daemon", "server.ts");
const preload = join(runtimeDir, "preload.cjs");
const appIcon = app.isPackaged
  ? join(process.resourcesPath, "assets", "icon.png")
  : join(checkout, "desktop", "build", "icon.png");
const pageOrigin = devUrl ?? APP_ORIGIN;

if (!app.isPackaged) {
  const key = createHash("sha256").update(checkout).digest("hex").slice(0, 12);
  app.setPath("userData", join(app.getPath("appData"), "anvil-dev", key));
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      codeCache: true,
    },
  },
]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let mainWindow: BrowserWindow | null = null;

function broadcast(name: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    sendEvent(win.webContents, name, payload);
  }
}

const daemonToken = randomBytes(32).toString("hex");

const daemon = new AnvilDaemonSupervisor({
  home,
  dataDir,
  port: daemonPort,
  entry: daemonEntry,
  parentPid: process.pid,
  authToken: daemonToken,
  env: process.env,
  publish: (status) => broadcast(DAEMON_EVENT, status),
  log,
});

function trusted(frame: WebFrameMain | null): boolean {
  return Boolean(frame && !frame.parent && sameOrigin(frame.url, pageOrigin));
}

function pageUrl(): string {
  return devUrl ?? `${APP_ORIGIN}/index.html`;
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow(
    mainWindowOptions(preload, existsSync(appIcon) ? appIcon : undefined),
  );
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (linkLeavesAnvil(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (!sameOrigin(url, pageOrigin)) event.preventDefault();
  });
  win.once("ready-to-show", () => win.show());
  win.on("closed", () => {
    mainWindow = null;
  });
  void win.loadURL(pageUrl());
  return win;
}

function showMain(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function ipcHandlers(): Record<string, InvokeHandler<WebContents>> {
  const windowOf = (sender: WebContents) => {
    const win = BrowserWindow.fromWebContents(sender);
    if (!win) throw new Error("window is gone");
    return win;
  };
  return {
    client_log: (args) => log(`[${String(args.level ?? "info")}] ${String(args.message ?? "")}`),
    daemon_status: () => daemon.status(),
    retry_daemon: () => daemon.retry(),
    traffic_lights: (_args, sender) =>
      isMac
        ? trafficLights(windowOf(sender).getWindowButtonPosition?.() ?? null)
        : null,
    window_set_title: (args, sender) => {
      if (typeof args.title === "string") {
        windowOf(sender).setTitle(args.title);
      }
    },
    window_minimize: (_args, sender) => windowOf(sender).minimize(),
    window_toggle_maximize: (_args, sender) => {
      const win = windowOf(sender);
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    },
    window_close: (_args, sender) => windowOf(sender).close(),
    window_is_maximized: (_args, sender) => windowOf(sender).isMaximized(),
    open_url: async (args) => {
      const url = openableUrl(args.url);
      if (url) await shell.openExternal(url);
    },
    reveal_data_dir: () => {
      void shell.openPath(dataDir);
    },
    save_markdown: async (args, sender) => {
      const filename =
        typeof args.filename === "string" && args.filename.trim()
          ? args.filename.trim()
          : "post.md";
      const content = typeof args.content === "string" ? args.content : "";
      const { canceled, filePath } = await dialog.showSaveDialog(windowOf(sender), {
        title: "Export Markdown",
        defaultPath: join(home, "Downloads", filename),
        filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
      });
      if (canceled || !filePath) return { saved: false };
      await writeFile(filePath, content, "utf8");
      return { saved: true, path: filePath };
    },
  };
}

ipcMain.on("anvil:globals", (event: IpcMainEvent) => {
  event.returnValue = trusted(event.senderFrame)
    ? {
        desktop: true,
        os: isMac ? "macos" : process.platform,
        version: app.getVersion(),
        daemonPort,
        dataDir,
      }
    : null;
});

void app.whenReady().then(async () => {
  await daemon.start();

  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    if (url.host !== "app") {
      return new Response("not found", { status: 404 });
    }
    return serveApp(pageRoot, url, daemonBaseUrl, request, () =>
      daemon.activeAuthToken(),
    );
  });

  handleInvokes<WebFrameMain, WebContents>({
    ipc: ipcMain,
    trusted,
    handlers: ipcHandlers(),
  });

  if (isMac) {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        buildMacMenuTemplate((action) => broadcast(MENU_EVENT, action)),
      ),
    );
    if (!app.isPackaged && existsSync(appIcon)) {
      app.dock?.setIcon(appIcon);
    }
  }

  mainWindow = createMainWindow();
  app.on("second-instance", showMain);
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow();
    }
  });

  // Reload built page on changes when running `bun run start` (non-hot)
  if (!devUrl && !app.isPackaged && existsSync(join(pageRoot, "index.html"))) {
    let reloadTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      watch(pageRoot, { recursive: true }, () => {
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          for (const win of BrowserWindow.getAllWindows()) {
            win.webContents.reloadIgnoringCache();
          }
        }, 250);
      });
    } catch {
      // Optional dev reload watcher
    }
  }
});

let quitting = false;
app.on("before-quit", (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  void daemon.quit().finally(() => app.exit(0));
});

app.on("window-all-closed", () => {
  if (!isMac) app.quit();
});

process.on("uncaughtException", (err) => {
  log(`main error: ${String(err)}`);
  void daemon.quit().finally(() => app.exit(1));
});
