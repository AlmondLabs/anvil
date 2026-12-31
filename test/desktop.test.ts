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

    const editMenu = template[2].submenu as Array<{
      label?: string;
      accelerator?: string;
      click?: () => void;
    }>;
    const searchItem = editMenu.find((item) => item.label === "Quick Search…");
    expect(searchItem?.accelerator).toBe("CommandOrControl+K");
    searchItem?.click?.();

    expect(emitted).toEqual(["open-settings", "open-search"]);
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

describe("desktop/build icon", () => {
  it("keeps desktop/build/icon.png at 1024x1024 RGBA with transparent corners", async () => {
    const zlib = await import("node:zlib");
    const iconPath = path.resolve(import.meta.dir, "..", "desktop", "build", "icon.png");
    const buf = fs.readFileSync(iconPath);
    expect(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);

    let pos = 8;
    let width = 0;
    let height = 0;
    let colorType = 0;
    const idatParts: Buffer[] = [];
    while (pos < buf.length) {
      const length = buf.readUInt32BE(pos);
      const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
      const data = buf.subarray(pos + 8, pos + 8 + length);
      if (type === "IHDR") {
        width = data.readUInt32BE(0);
        height = data.readUInt32BE(4);
        colorType = data[9];
      } else if (type === "IDAT") {
        idatParts.push(data);
      }
      pos += 12 + length;
    }

    expect(width).toBe(1024);
    expect(height).toBe(1024);
    expect(colorType).toBe(6); // RGBA

    const raw = zlib.inflateSync(Buffer.concat(idatParts));
    const bpp = 4;
    const stride = width * bpp;
    const rows: Uint8Array[] = [];
    const paeth = (a: number, b: number, c: number) => {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      if (pa <= pb && pa <= pc) return a;
      if (pb <= pc) return b;
      return c;
    };
    for (let y = 0; y < height; y++) {
      const filter = raw[y * (stride + 1)];
      const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      const dst = new Uint8Array(stride);
      const prev = y > 0 ? rows[y - 1] : null;
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? dst[x - bpp] : 0;
        const b = prev ? prev[x] : 0;
        const c = prev && x >= bpp ? prev[x - bpp] : 0;
        let val = src[x];
        if (filter === 1) val += a;
        else if (filter === 2) val += b;
        else if (filter === 3) val += Math.floor((a + b) / 2);
        else if (filter === 4) val += paeth(a, b, c);
        dst[x] = val & 0xff;
      }
      rows.push(dst);
    }

    const alphaAt = (x: number, y: number) => rows[y][x * 4 + 3];
    expect(alphaAt(0, 0)).toBe(0);
    expect(alphaAt(1023, 0)).toBe(0);
    expect(alphaAt(0, 1023)).toBe(0);
    expect(alphaAt(1023, 1023)).toBe(0);
    expect(alphaAt(512, 512)).toBe(255);
  });
});
