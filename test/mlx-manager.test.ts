import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  DEFAULT_MLX_BASE_URL,
  findMlxLaunchCommand,
  MlxManager,
  parseLoopbackPort,
} from "../daemon/mlx-manager.ts";
import { createMemorySecrets } from "../daemon/secrets.ts";
import { createAnvilServer } from "../daemon/server.ts";

class FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kills: string[] = [];

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: string): boolean {
    this.kills.push(signal ?? "SIGTERM");
    this.exitCode = 0;
    queueMicrotask(() => this.emit("exit", 0, signal ?? "SIGTERM"));
    return true;
  }
}

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-mlx-test-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("findMlxLaunchCommand", () => {
  it("resolves runtimes in priority order: ANVIL_MLX_BIN > venv > PATH > python3 > uvx > null", () => {
    const envBin = "/custom/mlx_lm.server";
    expect(
      findMlxLaunchCommand({
        env: { ANVIL_MLX_BIN: envBin, PATH: "" },
        existsFn: (p) => p === envBin,
        probeFn: () => false,
      })?.command,
    ).toBe(envBin);

    const venvBin = path.join(tempDir, "mlx-venv", "bin", "mlx_lm.server");
    expect(
      findMlxLaunchCommand({
        dataDir: tempDir,
        env: { PATH: "" },
        existsFn: (p) => p === venvBin,
        probeFn: () => false,
      })?.command,
    ).toBe(venvBin);

    const pathBin = "/opt/homebrew/bin/mlx_lm.server";
    expect(
      findMlxLaunchCommand({
        env: { PATH: "/opt/homebrew/bin" },
        existsFn: (p) => p === pathBin,
        probeFn: () => false,
      })?.command,
    ).toBe(pathBin);

    const pyBin = "/opt/homebrew/bin/python3";
    const pyCmd = findMlxLaunchCommand({
      env: { PATH: "/opt/homebrew/bin" },
      existsFn: (p) => p === pyBin,
      probeFn: (cmd, args) => cmd === pyBin && args.includes("import mlx_lm"),
    });
    expect(pyCmd?.command).toBe(pyBin);
    expect(pyCmd?.prefixArgs).toEqual(["-m", "mlx_lm.server"]);

    const uvxBin = "/opt/homebrew/bin/uvx";
    const uvxCmd = findMlxLaunchCommand({
      env: { PATH: "/opt/homebrew/bin" },
      existsFn: (p) => p === uvxBin,
      probeFn: () => false,
    });
    expect(uvxCmd?.command).toBe(uvxBin);
    expect(uvxCmd?.prefixArgs).toEqual(["--from", "mlx-lm", "mlx_lm.server"]);

    expect(
      findMlxLaunchCommand({
        env: { PATH: "" },
        home: "/empty",
        existsFn: () => false,
        probeFn: () => false,
      }),
    ).toBeNull();
  });

  it("parses loopback vs remote URLs and defaults port to 42425", () => {
    expect(parseLoopbackPort(DEFAULT_MLX_BASE_URL)).toEqual({
      isLoopback: true,
      host: "127.0.0.1",
      port: 42425,
    });
    expect(parseLoopbackPort("http://localhost:8080/v1")).toEqual({
      isLoopback: true,
      host: "localhost",
      port: 8080,
    });
    expect(parseLoopbackPort("https://api.example.com/v1").isLoopback).toBe(false);
  });
});

describe("MlxManager", () => {
  it("starts managed server, reuses same model, restarts on model change, and stops cleanly", async () => {
    const children: FakeChild[] = [];
    const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
    let probeReady = false;
    let activeModel = "";

    const mgr = new MlxManager({
      dataDir: tempDir,
      pollIntervalMs: 10,
      readyTimeoutMs: 500,
      findRuntime: () => ({
        command: "/fake/mlx_lm.server",
        prefixArgs: [],
        label: "/fake/mlx_lm.server",
      }),
      probeModels: async () => (probeReady ? [activeModel] : null),
      spawnFn: (cmd, args) => {
        spawnCalls.push({ cmd, args });
        const modelIdx = args.indexOf("--model");
        activeModel = modelIdx !== -1 ? args[modelIdx + 1] : "";
        const child = new FakeChild(1000 + children.length);
        children.push(child);
        setTimeout(() => {
          probeReady = true;
        }, 15);
        return child as unknown as ChildProcess;
      },
    });

    const st1 = await mgr.ensureStarted({
      baseUrl: DEFAULT_MLX_BASE_URL,
      model: "mlx-community/Qwen2.5-1.5B-Instruct-4bit",
    });
    expect(st1.state).toBe("running");
    expect(st1.managed).toBe(true);
    expect(st1.model).toBe("mlx-community/Qwen2.5-1.5B-Instruct-4bit");
    expect(spawnCalls).toHaveLength(1);

    // Same model reuses existing process
    const st2 = await mgr.ensureStarted({
      baseUrl: DEFAULT_MLX_BASE_URL,
      model: "mlx-community/Qwen2.5-1.5B-Instruct-4bit",
    });
    expect(st2.pid).toBe(st1.pid);
    expect(spawnCalls).toHaveLength(1);

    // Changing model stops previous child and spawns new one
    probeReady = false;
    const st3 = await mgr.ensureStarted({
      baseUrl: DEFAULT_MLX_BASE_URL,
      model: "mlx-community/Qwen3-4B-4bit",
    });
    expect(children[0].kills).toContain("SIGTERM");
    expect(st3.state).toBe("running");
    expect(st3.model).toBe("mlx-community/Qwen3-4B-4bit");
    expect(spawnCalls).toHaveLength(2);

    const stopped = await mgr.stop();
    expect(stopped.state).toBe("stopped");
    expect(children[1].kills).toContain("SIGTERM");
  });

  it("adopts an already-running external server and refuses to kill it on stop", async () => {
    let spawned = false;
    const mgr = new MlxManager({
      dataDir: tempDir,
      findRuntime: () => ({
        command: "/fake/mlx_lm.server",
        prefixArgs: [],
        label: "/fake/mlx_lm.server",
      }),
      probeModels: async () => ["external-model"],
      spawnFn: () => {
        spawned = true;
        return new FakeChild(999) as unknown as ChildProcess;
      },
    });

    const st = await mgr.ensureStarted({
      baseUrl: DEFAULT_MLX_BASE_URL,
      model: "mlx-community/Qwen2.5-1.5B-Instruct-4bit",
    });
    expect(spawned).toBe(false);
    expect(st.state).toBe("running");
    expect(st.managed).toBe(false);
    expect(st.loadedModels).toEqual(["external-model"]);

    const afterStop = await mgr.stop();
    expect(afterStop.state).toBe("running");
    expect(afterStop.managed).toBe(false);
  });

  it("reports missing_runtime and captures stderr when child exits prematurely", async () => {
    const missing = new MlxManager({
      dataDir: tempDir,
      findRuntime: () => null,
      probeModels: async () => null,
    });
    const st = await missing.status(DEFAULT_MLX_BASE_URL);
    expect(st.state).toBe("missing_runtime");
    await expect(
      missing.ensureStarted({
        baseUrl: DEFAULT_MLX_BASE_URL,
        model: "mlx-community/Qwen2.5-1.5B-Instruct-4bit",
      }),
    ).rejects.toThrow(/mlx-lm is not installed/i);

    const crashing = new MlxManager({
      dataDir: tempDir,
      pollIntervalMs: 10,
      readyTimeoutMs: 500,
      findRuntime: () => ({
        command: "/fake/mlx_lm.server",
        prefixArgs: [],
        label: "/fake/mlx_lm.server",
      }),
      probeModels: async () => null,
      spawnFn: () => {
        const child = new FakeChild(2222);
        setTimeout(() => {
          child.stderr.emit("data", "ModuleNotFoundError: No module named mlx\n");
          child.exitCode = 1;
          child.emit("exit", 1, null);
        }, 10);
        return child as unknown as ChildProcess;
      },
    });
    await expect(
      crashing.ensureStarted({
        baseUrl: DEFAULT_MLX_BASE_URL,
        model: "mlx-community/Qwen2.5-1.5B-Instruct-4bit",
      }),
    ).rejects.toThrow(/No module named mlx/i);
    expect((await crashing.status()).state).toBe("error");
  });

  it("serves /api/mlx/status, /api/mlx/start, and /api/mlx/stop HTTP endpoints", async () => {
    let running = false;
    let model = "";
    const fakeMgr = {
      currentStatus: () => ({
        state: running ? "running" : "stopped",
        managed: running,
        baseUrl: DEFAULT_MLX_BASE_URL,
        port: 42425,
        model: running ? model : null,
        loadedModels: running ? [model] : [],
        pid: running ? 4321 : null,
        runtime: "/fake/mlx_lm.server",
        logFile: path.join(tempDir, "logs", "mlx.log"),
        error: null,
      }),
      status: async () => fakeMgr.currentStatus(),
      ensureStarted: async (opts: { baseUrl: string; model: string }) => {
        running = true;
        model = opts.model;
        return fakeMgr.currentStatus();
      },
      triggerBackgroundStart: () => {},
      stop: async () => {
        running = false;
        return fakeMgr.currentStatus();
      },
    } as unknown as MlxManager;

    const server = createAnvilServer({
      dataDir: tempDir,
      secrets: createMemorySecrets(),
      mlxManager: fakeMgr,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    try {
      const s1 = await fetch(`${base}/api/mlx/status`).then(
        (r) => r.json() as Promise<{ state: string }>,
      );
      expect(s1.state).toBe("stopped");

      const started = await fetch(`${base}/api/mlx/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mlx-community/Qwen3-4B-4bit" }),
      }).then((r) => r.json() as Promise<{ status: { state: string; model: string } }>);
      expect(started.status.state).toBe("running");
      expect(started.status.model).toBe("mlx-community/Qwen3-4B-4bit");

      const stopped = await fetch(`${base}/api/mlx/stop`, {
        method: "POST",
      }).then((r) => r.json() as Promise<{ status: { state: string } }>);
      expect(stopped.status.state).toBe("stopped");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
