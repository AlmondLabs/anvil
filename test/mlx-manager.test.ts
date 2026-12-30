import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  DEFAULT_MLX_BASE_URL,
  DEFAULT_MLX_PREFILL_STEP_SIZE,
  findMlxLaunchCommand,
  MlxManager,
  parseLoopbackPort,
} from "../daemon/mlx-manager.ts";
import { createMemorySecrets } from "../daemon/secrets.ts";
import { createAnvilServer } from "../daemon/server.ts";
import {
  createPost,
  createProject,
  saveContextPack,
  savePostDraft,
  saveProjectContextPack,
  saveSettings,
} from "../daemon/storage.ts";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";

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

  it("skips a broken-shebang venv mlx_lm.server and falls back to venv python -m mlx_lm.server", () => {
    const venvBinDir = path.join(tempDir, ".mlx-venv", "bin");
    fs.mkdirSync(venvBinDir, { recursive: true });
    const scriptPath = path.join(venvBinDir, "mlx_lm.server");
    const pyPath = path.join(venvBinDir, "python");
    fs.writeFileSync(
      scriptPath,
      "#!/nonexistent/old-project/.mlx-venv/bin/python\n# -*- coding: utf-8 -*-\n",
      "utf8",
    );
    fs.writeFileSync(pyPath, "", "utf8");

    const resolved = findMlxLaunchCommand({
      cwd: tempDir,
      env: { PATH: "" },
      probeFn: (cmd, args) => cmd === pyPath && args.includes("import mlx_lm"),
    });
    expect(resolved).toEqual({
      command: pyPath,
      prefixArgs: ["-m", "mlx_lm.server"],
      label: `${pyPath} -m mlx_lm.server`,
    });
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

  it("interrupts an in-flight starting model when switching and ignores the old exit event", async () => {
    const children: FakeChild[] = [];
    let probeReady = false;
    let activeModel = "";

    const mgr = new MlxManager({
      dataDir: tempDir,
      pollIntervalMs: 10,
      readyTimeoutMs: 1000,
      findRuntime: () => ({
        command: "/fake/mlx_lm.server",
        prefixArgs: [],
        label: "/fake/mlx_lm.server",
      }),
      probeModels: async () => (probeReady ? [activeModel] : null),
      spawnFn: (_cmd, args) => {
        const modelIdx = args.indexOf("--model");
        const model = modelIdx !== -1 ? args[modelIdx + 1] : "";
        const child = new FakeChild(3000 + children.length);
        children.push(child);
        if (model === "mlx-community/Qwen3-0.6B-4bit") {
          activeModel = model;
          setTimeout(() => {
            probeReady = true;
          }, 25);
        }
        return child as unknown as ChildProcess;
      },
    });

    // Kick off slow first model
    const firstPromise = mgr.ensureStarted({
      baseUrl: DEFAULT_MLX_BASE_URL,
      model: "mlx-community/Qwen2.5-1.5B-Instruct-4bit",
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(mgr.currentStatus().state).toBe("starting");
    expect(mgr.currentStatus().model).toBe("mlx-community/Qwen2.5-1.5B-Instruct-4bit");

    // Trigger background switch while first model is still starting
    mgr.triggerBackgroundStart({
      baseUrl: DEFAULT_MLX_BASE_URL,
      model: "mlx-community/Qwen3-0.6B-4bit",
    });
    await expect(firstPromise).rejects.toThrow(/superseded/i);

    // Wait for second model to finish starting
    const deadline = Date.now() + 500;
    while (Date.now() < deadline && mgr.currentStatus().state !== "running") {
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(children[0].kills).toContain("SIGTERM");
    expect(mgr.currentStatus().state).toBe("running");
    expect(mgr.currentStatus().model).toBe("mlx-community/Qwen3-0.6B-4bit");
    expect(mgr.currentStatus().statusMessage).toBeNull();

    // Simulate a delayed crash/exit from the superseded first child; must not clobber running state
    children[0].emit("exit", 1, "SIGKILL");
    expect(mgr.currentStatus().state).toBe("running");
    expect(mgr.currentStatus().model).toBe("mlx-community/Qwen3-0.6B-4bit");

    await mgr.stop();
  });

  it("cancels an in-flight starting model cleanly via stop() without error state", async () => {
    const children: FakeChild[] = [];
    const mgr = new MlxManager({
      dataDir: tempDir,
      pollIntervalMs: 10,
      readyTimeoutMs: 1000,
      findRuntime: () => ({
        command: "/fake/mlx_lm.server",
        prefixArgs: [],
        label: "/fake/mlx_lm.server",
      }),
      probeModels: async () => null,
      spawnFn: () => {
        const child = new FakeChild(4000 + children.length);
        children.push(child);
        return child as unknown as ChildProcess;
      },
    });

    const startPromise = mgr.ensureStarted({
      baseUrl: DEFAULT_MLX_BASE_URL,
      model: "mlx-community/Qwen3-0.6B-4bit",
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(mgr.currentStatus().state).toBe("starting");

    const stopped = await mgr.stop();
    await expect(startPromise).rejects.toThrow(/superseded|canceled/i);
    expect(stopped.state).toBe("stopped");
    expect(stopped.error).toBeNull();
    expect(children[0].kills).toContain("SIGTERM");
  });

  it("captures live statusMessage from child stderr during starting and clears it once running", async () => {
    let probeReady = false;
    const seen: { statusMessage: string | null | undefined } = {
      statusMessage: null,
    };

    const mgr = new MlxManager({
      dataDir: tempDir,
      pollIntervalMs: 10,
      readyTimeoutMs: 1000,
      findRuntime: () => ({
        command: "/fake/mlx_lm.server",
        prefixArgs: [],
        label: "/fake/mlx_lm.server",
      }),
      probeModels: async () => (probeReady ? ["mlx-community/Qwen3-0.6B-4bit"] : null),
      spawnFn: () => {
        const child = new FakeChild(5000);
        setTimeout(() => {
          child.stderr.emit("data", "\x1b[32mFetching 4 files: 50%|\x1b[0m\rFetching 4 files: 75%\n");
          seen.statusMessage = mgr.currentStatus().statusMessage;
        }, 15);
        setTimeout(() => {
          probeReady = true;
        }, 40);
        return child as unknown as ChildProcess;
      },
    });

    const st = await mgr.ensureStarted({
      baseUrl: DEFAULT_MLX_BASE_URL,
      model: "mlx-community/Qwen3-0.6B-4bit",
    });
    expect(seen.statusMessage).toBe("Fetching 4 files: 75%");
    expect(st.state).toBe("running");
    expect(st.statusMessage).toBeNull();
    await mgr.stop();
  });

  it("transitions to error immediately on async spawn error without an exit event", async () => {
    const mgr = new MlxManager({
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
        const child = new FakeChild(6000);
        setTimeout(() => {
          child.emit("error", new Error("spawn ENOENT"));
        }, 10);
        return child as unknown as ChildProcess;
      },
    });

    await expect(
      mgr.ensureStarted({
        baseUrl: DEFAULT_MLX_BASE_URL,
        model: "mlx-community/Qwen3-0.6B-4bit",
      }),
    ).rejects.toThrow(/ENOENT/i);
    expect(mgr.currentStatus().state).toBe("error");
    expect(mgr.currentStatus().error).toMatch(/ENOENT/i);
  });

  it("keeps the requested managed model first in loadedModels even when /v1/models lists other cached repos", async () => {
    let probeReady = false;
    const mgr = new MlxManager({
      dataDir: tempDir,
      pollIntervalMs: 10,
      readyTimeoutMs: 500,
      findRuntime: () => ({
        command: "/fake/mlx_lm.server",
        prefixArgs: [],
        label: "/fake/mlx_lm.server",
      }),
      probeModels: async () =>
        probeReady
          ? [
              "mlx-community/gemma-4-e2b-8bit",
              "mlx-community/Qwen3-1.7B-4bit",
              "mlx-community/Qwen3-0.6B-4bit",
            ]
          : null,
      spawnFn: () => {
        const child = new FakeChild(7000);
        setTimeout(() => {
          probeReady = true;
        }, 15);
        return child as unknown as ChildProcess;
      },
    });

    const st = await mgr.ensureStarted({
      baseUrl: DEFAULT_MLX_BASE_URL,
      model: "mlx-community/Qwen3-0.6B-4bit",
    });
    expect(st.loadedModels[0]).toBe("mlx-community/Qwen3-0.6B-4bit");
    expect(st.loadedModels).toEqual([
      "mlx-community/Qwen3-0.6B-4bit",
      "mlx-community/gemma-4-e2b-8bit",
      "mlx-community/Qwen3-1.7B-4bit",
    ]);

    const polled = await mgr.status(DEFAULT_MLX_BASE_URL);
    expect(polled.loadedModels[0]).toBe("mlx-community/Qwen3-0.6B-4bit");
    await mgr.stop();
  });

  it("stays in downloading phase while weights are incomplete, then loading until probeReady succeeds", async () => {
    let isComplete = false;
    let downloadedBytes = 250_000_000;
    let spawned = false;
    let ready = false;
    let probeReadyCalls = 0;

    const mgr = new MlxManager({
      dataDir: tempDir,
      pollIntervalMs: 10,
      readyTimeoutMs: 2000,
      findRuntime: () => ({
        command: "/fake/mlx_lm.server",
        prefixArgs: [],
        label: "/fake/mlx_lm.server",
      }),
      // /v1/models responds 200 immediately after spawn even while weights are still downloading.
      probeModels: async () =>
        spawned ? ["mlx-community/gemma-3-1b-it-4bit"] : null,
      inspectModel: () => ({
        status: isComplete ? "available" : "partial",
        isComplete,
        snapshotDir: isComplete ? "/fake/snap" : null,
        completedWeightBytes: isComplete ? 600_000_000 : 0,
        downloadedBytes: isComplete ? 600_000_000 : downloadedBytes,
        totalBytes: 600_000_000,
        completedWeightFiles: isComplete ? 1 : 0,
        expectedWeightFiles: 1,
      }),
      probeReady: async () => {
        probeReadyCalls += 1;
        return ready;
      },
      spawnFn: () => {
        spawned = true;
        return new FakeChild(8000) as unknown as ChildProcess;
      },
    });

    const startPromise = mgr.ensureStarted({
      baseUrl: "http://127.0.0.1:42499/v1",
      model: "mlx-community/gemma-3-1b-it-4bit",
    });

    await new Promise((r) => setTimeout(r, 35));
    const dlStatus = await mgr.status("http://127.0.0.1:42499/v1");
    expect(dlStatus.state).toBe("starting");
    expect(dlStatus.phase).toBe("downloading");
    expect(dlStatus.download?.downloadedBytes).toBe(250_000_000);
    expect(dlStatus.download?.totalBytes).toBe(600_000_000);
    expect(dlStatus.download?.percent).toBe(42);
    expect(probeReadyCalls).toBe(0);

    // Finish download but keep probeReady returning false (loading weights into memory).
    downloadedBytes = 600_000_000;
    isComplete = true;
    await new Promise((r) => setTimeout(r, 40));
    const loadStatus = mgr.currentStatus();
    expect(loadStatus.state).toBe("starting");
    expect(loadStatus.phase).toBe("loading");
    expect(loadStatus.download).toBeNull();
    expect(probeReadyCalls).toBeGreaterThan(0);

    // Now inference probe succeeds.
    ready = true;
    const finalStatus = await startPromise;
    expect(finalStatus.state).toBe("running");
    expect(finalStatus.phase).toBeNull();
    expect(finalStatus.download).toBeNull();
    await mgr.stop();
  });

  it("passes sinceMs to inspectModel so stale .incomplete files do not pin download progress", async () => {
    const seenSinceMs: Array<number | undefined> = [];
    let isComplete = false;
    let spawned = false;
    const beforeStart = Date.now();

    const mgr = new MlxManager({
      dataDir: tempDir,
      pollIntervalMs: 10,
      readyTimeoutMs: 1000,
      findRuntime: () => ({
        command: "/fake/mlx_lm.server",
        prefixArgs: [],
        label: "/fake/mlx_lm.server",
      }),
      probeModels: async () =>
        spawned ? ["mlx-community/gemma-4-e2b-8bit"] : null,
      inspectModel: (_modelId, opts) => {
        seenSinceMs.push(opts?.sinceMs);
        return {
          status: isComplete ? "available" : "partial",
          isComplete,
          snapshotDir: isComplete ? "/fake/snap" : null,
          completedWeightBytes: isComplete ? 5_500_000_000 : 508_000_000,
          downloadedBytes: isComplete ? 5_500_000_000 : 542_000_000,
          totalBytes: 5_500_000_000,
          completedWeightFiles: isComplete ? 2 : 1,
          expectedWeightFiles: 2,
        };
      },
      probeReady: async () => true,
      spawnFn: () => {
        spawned = true;
        return new FakeChild(8050) as unknown as ChildProcess;
      },
    });

    const startPromise = mgr.ensureStarted({
      baseUrl: "http://127.0.0.1:42498/v1",
      model: "mlx-community/gemma-4-e2b-8bit",
    });

    await new Promise((r) => setTimeout(r, 25));
    const st = mgr.currentStatus();
    expect(st.phase).toBe("downloading");
    expect(st.download?.downloadedBytes).toBe(542_000_000);
    expect(seenSinceMs.length).toBeGreaterThan(0);
    for (const ts of seenSinceMs) {
      expect(typeof ts).toBe("number");
      expect(ts!).toBeGreaterThanOrEqual(beforeStart);
    }

    isComplete = true;
    await startPromise;
    await mgr.stop();
  });

  it("fails fast into error state when stderr emits RepositoryNotFoundError before exit", async () => {
    const child = new FakeChild(8100);
    const mgr = new MlxManager({
      dataDir: tempDir,
      pollIntervalMs: 10,
      readyTimeoutMs: 2000,
      findRuntime: () => ({
        command: "/fake/mlx_lm.server",
        prefixArgs: [],
        label: "/fake/mlx_lm.server",
      }),
      probeModels: async () => null,
      spawnFn: () => {
        setTimeout(() => {
          child.stderr.emit(
            "data",
            "huggingface_hub.errors.RepositoryNotFoundError: 401 Client Error for repo\n",
          );
        }, 15);
        return child as unknown as ChildProcess;
      },
    });

    await expect(
      mgr.ensureStarted({
        baseUrl: DEFAULT_MLX_BASE_URL,
        model: "mlx-community/nonexistent-model",
      }),
    ).rejects.toThrow(/RepositoryNotFoundError/i);
    expect(mgr.currentStatus().state).toBe("error");
    expect(mgr.currentStatus().phase).toBeNull();
    expect(child.kills).toContain("SIGTERM");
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

  it("resolves sidecar runtime, passes prefill-step-size/cache-dir, and serves /api/mlx/warm", async () => {
    const sidecarPath = path.join(tempDir, "mlx_sidecar.py");
    fs.writeFileSync(sidecarPath, "# sidecar\n", "utf8");

    const venvPy = path.join(tempDir, "mlx-venv", "bin", "python");
    const cmd1 = findMlxLaunchCommand({
      dataDir: tempDir,
      env: { PATH: "" },
      sidecarScript: sidecarPath,
      existsFn: (p) => p === sidecarPath || p === venvPy,
      probeFn: (cmd, args) => cmd === venvPy && args.includes("import mlx_lm"),
    });
    expect(cmd1?.kind).toBe("sidecar");
    expect(cmd1?.command).toBe(venvPy);
    expect(cmd1?.prefixArgs).toEqual([sidecarPath]);

    const uvxBin = "/opt/homebrew/bin/uvx";
    const cmdUvx = findMlxLaunchCommand({
      env: { PATH: "" },
      home: "/empty",
      sidecarScript: sidecarPath,
      existsFn: (p) => p === sidecarPath || p === uvxBin,
      probeFn: () => false,
    });
    expect(cmdUvx?.kind).toBe("sidecar");
    expect(cmdUvx?.prefixArgs).toEqual(["--from", "mlx-lm", "python", sidecarPath]);

    const overrideBin = "/custom/mlx_lm.server";
    const cmdOverride = findMlxLaunchCommand({
      env: { ANVIL_MLX_BIN: overrideBin, PATH: "" },
      sidecarScript: sidecarPath,
      existsFn: (p) => p === sidecarPath || p === overrideBin,
      probeFn: () => false,
    });
    expect(cmdOverride?.kind).not.toBe("sidecar");
    expect(cmdOverride?.command).toBe(overrideBin);

    const seenArgs: string[][] = [];
    let spawned = false;
    const manager = new MlxManager({
      dataDir: tempDir,
      env: { ANVIL_MLX_PREFILL_STEP_SIZE: "1024" },
      findRuntime: () => ({
        command: venvPy,
        prefixArgs: [sidecarPath],
        label: "fake sidecar",
        kind: "sidecar",
      }),
      probeModels: async () =>
        spawned ? ["mlx-community/gemma-4-e2b-8bit"] : null,
      spawnFn: (_cmd, args) => {
        spawned = true;
        seenArgs.push(args);
        return new FakeChild(9999) as unknown as ChildProcess;
      },
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
    });
    await manager.ensureStarted({
      baseUrl: DEFAULT_MLX_BASE_URL,
      model: "mlx-community/gemma-4-e2b-8bit",
    });
    expect(DEFAULT_MLX_PREFILL_STEP_SIZE).toBe(512);
    expect(seenArgs[0]).toContain("--prefill-step-size");
    expect(seenArgs[0]).toContain("1024");
    expect(seenArgs[0]).toContain("--cache-dir");
    expect(seenArgs[0]).toContain(path.join(tempDir, "mlx-cache"));
    await manager.stop();

    // Verify /api/mlx/warm endpoint returns { ok: false, error: "not_running" } when stopped.
    const server = createAnvilServer({
      dataDir: tempDir,
      secrets: createMemorySecrets(),
      mlxManager: manager,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const warm = await fetch(`http://127.0.0.1:${port}/api/mlx/warm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "hello" }),
      }).then((r) => r.json() as Promise<{ ok: boolean; error?: string }>);
      expect(warm.ok).toBe(false);
      expect(warm.error).toBe("not_running");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("supports post-aware POST /api/mlx/warm and skips non-mlx-local inline models", async () => {
    const seenWarm: Array<{ prompt?: string; messages?: Array<{ role: string; content: string }> }> = [];
    const fakeMgr = {
      currentStatus: () => ({
        state: "running" as const,
        managed: true,
        baseUrl: DEFAULT_MLX_BASE_URL,
        port: 42425,
        model: "Qwen/Qwen3.5-0.8B-Base",
        loadedModels: ["Qwen/Qwen3.5-0.8B-Base"],
        pid: 1234,
        runtime: "fake",
        logFile: path.join(tempDir, "logs", "mlx.log"),
        error: null,
      }),
      warmPrefix: async (opts: {
        prompt?: string;
        messages?: Array<{ role: string; content: string }>;
      }) => {
        seenWarm.push(opts);
        return { ok: true, tokens: 2048, source: "prefilled", prefillMs: 12.5 };
      },
      stop: async () => fakeMgr.currentStatus(),
    } as unknown as MlxManager;

    const project = createProject(tempDir, { name: "Perf" });
    saveProjectContextPack(tempDir, project.meta.id, "Project fact from disk.");
    const post = createPost(tempDir, {
      title: "Warm test",
      postType: "long-form",
      projectId: project.meta.id,
    });
    savePostDraft(tempDir, post.meta.id, {
      markdown: "## Intro\n\nStable paragraph.\n\nActive typing",
    });
    saveContextPack(tempDir, post.meta.id, "Draft fact from disk.");

    const server = createAnvilServer({
      dataDir: tempDir,
      secrets: createMemorySecrets(),
      mlxManager: fakeMgr,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Non-mlx-local inline slot skips warming cleanly
      const skipped = await fetch(`${base}/api/mlx/warm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ postId: post.meta.id }),
      }).then((r) => r.json() as Promise<{ ok: boolean; skipped?: string }>);
      expect(skipped.ok).toBe(false);
      expect(skipped.skipped).toBe("not_mlx_local");
      expect(seenWarm).toHaveLength(0);

      // Switch inline slot to mlx-local Base and pass unsaved contextPack overrides
      saveSettings(tempDir, {
        ...DEFAULT_SETTINGS,
        inlineModel: {
          provider: "mlx-local",
          model: "Qwen/Qwen3.5-0.8B-Base",
          thinkingLevel: "off",
        },
      });
      const warmed = await fetch(`${base}/api/mlx/warm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          postId: post.meta.id,
          contextPack: "Unsaved draft fact.",
          projectContextPack: "Unsaved project fact.",
        }),
      }).then(
        (r) =>
          r.json() as Promise<{
            ok: boolean;
            tokens?: number;
            source?: string;
            prefillMs?: number;
          }>,
      );
      expect(warmed).toEqual({
        ok: true,
        tokens: 2048,
        source: "prefilled",
        prefillMs: 12.5,
      });
      expect(seenWarm).toHaveLength(1);
      expect(seenWarm[0]?.prompt).toContain("Unsaved draft fact.");
      expect(seenWarm[0]?.prompt).toContain("Unsaved project fact.");
      expect(seenWarm[0]?.prompt).toContain("Stable paragraph.");
      expect(seenWarm[0]?.prompt).not.toContain("Active typing");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
