import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appFile,
  inlineScriptHashes,
  pageCsp,
  serveApp,
} from "../desktop/scheme.ts";
import { handleInvokes, openableUrl, sendEvent } from "../desktop/ipc.ts";
import {
  linkLeavesAnvil,
  mainWindowOptions,
  sameOrigin,
  trafficLights,
} from "../desktop/windows.ts";
import { buildMacMenuTemplate, type AnvilMenuAction } from "../desktop/menus.ts";
import {
  findBunBinary,
  AnvilDaemonSupervisor,
  type DaemonStatus,
} from "../desktop/daemon.ts";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-desktop-test-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("desktop/scheme", () => {
  it("normalizes app paths and rejects traversal", () => {
    expect(appFile("/")).toBe("index.html");
    expect(appFile("/assets/app.js")).toBe("assets/app.js");
    expect(appFile("/../etc/passwd")).toBeNull();
    expect(appFile("/assets/../../secret")).toBeNull();
    expect(appFile("/a\\b")).toBeNull();
    expect(appFile("/c:/win")).toBeNull();
  });

  it("computes CSP hashes and serves static files + SPA fallback", async () => {
    const html = '<html><head><script>window.x=1;</script></head><body>ok</body></html>';
    const hashes = inlineScriptHashes(html);
    expect(hashes).toHaveLength(1);
    const csp = pageCsp(hashes);
    expect(csp).toContain("script-src 'self' 'sha256-");
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:*");

    fs.mkdirSync(path.join(tempDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(tempDir, "index.html"), html, "utf8");
    fs.writeFileSync(path.join(tempDir, "assets", "main.js"), "console.log(1);", "utf8");

    const htmlRes = await serveApp(tempDir, new URL("anvil://app/"));
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toContain("default-src 'self'");

    const jsRes = await serveApp(tempDir, new URL("anvil://app/assets/main.js"));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("cache-control")).toContain("immutable");

    const spaRes = await serveApp(tempDir, new URL("anvil://app/posts/my-essay"));
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("window.x=1");

    const missingAsset = await serveApp(tempDir, new URL("anvil://app/assets/missing.js"));
    expect(missingAsset.status).toBe(404);
  });
});

describe("desktop/ipc", () => {
  it("enforces frame trust and rejects unknown commands", async () => {
    let listener:
      | ((event: { senderFrame: string | null; sender: string }, ...args: unknown[]) => Promise<unknown>)
      | null = null;
    handleInvokes<string, string>({
      ipc: {
        handle: (_channel, fn) => {
          listener = fn;
        },
      },
      trusted: (frame) => frame === "anvil://app",
      handlers: {
        ping: (args) => ({ pong: args.msg ?? "ok" }),
      },
    });
    expect(listener).not.toBeNull();
    const invoke = listener!;

    expect(await invoke({ senderFrame: "anvil://app", sender: "s1" }, "ping", { msg: "hi" })).toEqual({ pong: "hi" });
    await expect(invoke({ senderFrame: "https://evil.example", sender: "s1" }, "ping", {})).rejects.toThrow(/own page/i);
    await expect(invoke({ senderFrame: "anvil://app", sender: "s1" }, "nope", {})).rejects.toThrow(/no command/i);
  });

  it("validates openable URLs and skips destroyed event targets", () => {
    expect(openableUrl("https://example.com")).toBe("https://example.com");
    expect(openableUrl("mailto:hi@example.com")).toBe("mailto:hi@example.com");
    expect(openableUrl("file:///etc/passwd")).toBeNull();
    expect(openableUrl("javascript:alert(1)")).toBeNull();

    const sent: unknown[][] = [];
    sendEvent({ isDestroyed: () => false, send: (...a) => sent.push(a) }, "anvil:menu", "open-settings");
    sendEvent({ isDestroyed: () => true, send: (...a) => sent.push(a) }, "anvil:menu", "open-settings");
    expect(sent).toHaveLength(1);
  });
});

describe("desktop/windows & desktop/menus", () => {
  it("configures hardened macOS window options and origin guards", () => {
    const opts = mainWindowOptions("/tmp/preload.cjs", undefined, "darwin");
    expect(opts.titleBarStyle).toBe("hidden");
    expect(opts.webPreferences?.contextIsolation).toBe(true);
    expect(opts.webPreferences?.sandbox).toBe(true);
    expect(opts.webPreferences?.nodeIntegration).toBe(false);
    expect(trafficLights({ x: 16, y: 17 })).toEqual({ left: 16, right: 70, middle: 24 });
    expect(sameOrigin("anvil://app/index.html", "anvil://app")).toBe(true);
    expect(sameOrigin("https://evil.example", "anvil://app")).toBe(false);
    expect(linkLeavesAnvil("https://substack.com")).toBe(true);
    expect(linkLeavesAnvil("file:///etc/passwd")).toBe(false);
  });

  it("builds native macOS menu template and emits actions", () => {
    const emitted: AnvilMenuAction[] = [];
    const template = buildMacMenuTemplate((action) => emitted.push(action));
    const labels = template.map((m) => m.label);
    expect(labels).toEqual(["Anvil", "File", "Edit", "View", "Window"]);

    const anvilMenu = template[0].submenu as Array<{ label?: string; click?: () => void }>;
    const settingsItem = anvilMenu.find((item) => item.label === "Settings…");
    settingsItem?.click?.();
    expect(emitted).toEqual(["open-settings"]);
  });
});

describe("desktop/daemon", () => {
  it("resolves Bun binary from ANVIL_BUN_BIN and ~/.bun/bin/bun", () => {
    const exists = (p: string) => p === "/Users/dev/.bun/bin/bun" || p === "/custom/bun";
    expect(findBunBinary("/Users/dev", { ANVIL_BUN_BIN: "/custom/bun" }, exists)).toBe("/custom/bun");
    expect(findBunBinary("/Users/dev", {}, exists)).toBe("/Users/dev/.bun/bin/bun");
    expect(findBunBinary("/Users/empty", {}, exists)).toBeNull();
  });

  it("adopts an already-healthy daemon without spawning a duplicate", async () => {
    const statuses: DaemonStatus[] = [];
    const supervisor = new AnvilDaemonSupervisor({
      home: "/Users/dev",
      dataDir: tempDir,
      port: 42424,
      entry: path.join(tempDir, "server.ts"),
      parentPid: process.pid,
      env: {},
      publish: (s) => statuses.push(s),
      log: () => {},
      healthCheck: async () => true,
      existsFn: () => false,
    });

    await supervisor.start();
    expect(supervisor.status().state).toBe("reused");
    expect(statuses.map((s) => s.state)).toEqual(["starting", "reused"]);
    await supervisor.quit();
  });
});
