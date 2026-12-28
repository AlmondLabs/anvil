import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MlxServerStatus } from "../shared/types.ts";

export const DEFAULT_MLX_PORT = 42425;
export const DEFAULT_MLX_BASE_URL = `http://127.0.0.1:${DEFAULT_MLX_PORT}/v1`;
export const MLX_INSTALL_HINT =
  "Install mlx-lm: uv tool install mlx-lm  (or: pip install mlx-lm)";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_STDERR_LINES = 20;

export interface MlxLaunchCommand {
  command: string;
  prefixArgs: string[];
  label: string;
}

export interface FindMlxOptions {
  dataDir?: string;
  cwd?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  existsFn?: (p: string) => boolean;
  probeFn?: (cmd: string, args: string[]) => boolean;
}

function defaultProbePythonMlx(cmd: string, args: string[]): boolean {
  try {
    const res = spawnSync(cmd, args, {
      stdio: "ignore",
      timeout: 2500,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

export function findMlxLaunchCommand(
  opts: FindMlxOptions = {},
): MlxLaunchCommand | null {
  const env = opts.env ?? process.env;
  const home = opts.home ?? env.HOME ?? os.homedir();
  const cwd = opts.cwd ?? process.cwd();
  const exists = opts.existsFn ?? fs.existsSync;
  const probe = opts.probeFn ?? defaultProbePythonMlx;

  // 1. Explicit override
  if (env.ANVIL_MLX_BIN?.trim() && exists(env.ANVIL_MLX_BIN.trim())) {
    const bin = env.ANVIL_MLX_BIN.trim();
    return { command: bin, prefixArgs: [], label: bin };
  }

  // 2. Managed or workspace virtualenvs
  const venvCandidates: string[] = [];
  if (opts.dataDir) {
    venvCandidates.push(path.join(opts.dataDir, "mlx-venv", "bin", "mlx_lm.server"));
  }
  venvCandidates.push(path.join(cwd, ".mlx-venv", "bin", "mlx_lm.server"));
  for (const candidate of venvCandidates) {
    if (exists(candidate)) {
      return { command: candidate, prefixArgs: [], label: candidate };
    }
  }

  // 3. Direct mlx_lm.server binary on standard paths or PATH
  const pathDirs = (env.PATH ?? "").split(":").filter(Boolean);
  const directCandidates = [
    ...(home ? [path.join(home, ".local", "bin", "mlx_lm.server")] : []),
    "/opt/homebrew/bin/mlx_lm.server",
    "/usr/local/bin/mlx_lm.server",
    ...pathDirs.map((dir) => path.join(dir, "mlx_lm.server")),
  ];
  for (const candidate of directCandidates) {
    if (exists(candidate)) {
      return { command: candidate, prefixArgs: [], label: candidate };
    }
  }

  // 4. python3 -m mlx_lm.server (only if mlx_lm is importable)
  const pyCandidates = [
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    ...pathDirs.map((dir) => path.join(dir, "python3")),
  ];
  const seenPy = new Set<string>();
  for (const py of pyCandidates) {
    if (seenPy.has(py)) continue;
    seenPy.add(py);
    if (exists(py) && probe(py, ["-c", "import mlx_lm"])) {
      return {
        command: py,
        prefixArgs: ["-m", "mlx_lm.server"],
        label: `${py} -m mlx_lm.server`,
      };
    }
  }

  // 5. uvx fallback
  const uvxCandidates = [
    ...(home ? [path.join(home, ".local", "bin", "uvx")] : []),
    "/opt/homebrew/bin/uvx",
    "/usr/local/bin/uvx",
    ...pathDirs.map((dir) => path.join(dir, "uvx")),
  ];
  for (const uvx of uvxCandidates) {
    if (exists(uvx)) {
      return {
        command: uvx,
        prefixArgs: ["--from", "mlx-lm", "mlx_lm.server"],
        label: "uvx --from mlx-lm mlx_lm.server",
      };
    }
  }

  return null;
}

export function parseLoopbackPort(baseUrl: string): {
  isLoopback: boolean;
  host: string;
  port: number;
} {
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = LOOPBACK_HOSTS.has(host);
    const port = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "https:"
        ? 443
        : DEFAULT_MLX_PORT;
    return {
      isLoopback,
      host: parsed.hostname,
      port: Number.isInteger(port) && port > 0 ? port : DEFAULT_MLX_PORT,
    };
  } catch {
    return { isLoopback: true, host: "127.0.0.1", port: DEFAULT_MLX_PORT };
  }
}

export async function defaultProbeMlxModels(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<string[] | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 500);
  timeout.unref?.();
  const onParent = () => controller.abort();
  signal?.addEventListener("abort", onParent, { once: true });
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      data?: Array<{ id?: string }>;
    };
    if (!Array.isArray(data.data)) return [];
    return data.data
      .map((m) => (typeof m?.id === "string" ? m.id.trim() : ""))
      .filter(Boolean);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onParent);
  }
}

export interface MlxManagerOptions {
  dataDir: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  findRuntime?: () => MlxLaunchCommand | null;
  probeModels?: (baseUrl: string, signal?: AbortSignal) => Promise<string[] | null>;
  spawnFn?: (
    cmd: string,
    args: string[],
    opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "pipe"] },
  ) => ChildProcess;
  readyTimeoutMs?: number;
  pollIntervalMs?: number;
}

export class MlxManager {
  private readonly dataDir: string;
  private readonly cwd?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly logFile: string;
  private readonly findRuntime: () => MlxLaunchCommand | null;
  private readonly probeModels: (
    baseUrl: string,
    signal?: AbortSignal,
  ) => Promise<string[] | null>;
  private readonly spawnFn: NonNullable<MlxManagerOptions["spawnFn"]>;
  private readonly readyTimeoutMs: number;
  private readonly pollIntervalMs: number;

  private child: ChildProcess | null = null;
  private stopping = false;
  private recentStderr: string[] = [];
  private startPromise: Promise<MlxServerStatus> | null = null;
  private startTargetKey: string | null = null;
  private current: MlxServerStatus;

  constructor(options: MlxManagerOptions) {
    this.dataDir = options.dataDir;
    this.cwd = options.cwd;
    this.env = options.env ?? process.env;
    this.logFile = path.join(options.dataDir, "logs", "mlx.log");
    this.findRuntime =
      options.findRuntime ??
      (() =>
        findMlxLaunchCommand({
          dataDir: this.dataDir,
          cwd: this.cwd,
          env: this.env,
        }));
    this.probeModels = options.probeModels ?? defaultProbeMlxModels;
    this.spawnFn =
      options.spawnFn ??
      ((cmd, args, spawnOpts) => spawn(cmd, args, spawnOpts));
    this.readyTimeoutMs = options.readyTimeoutMs ?? 180_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 300;
    this.current = {
      state: "stopped",
      managed: false,
      baseUrl: DEFAULT_MLX_BASE_URL,
      port: DEFAULT_MLX_PORT,
      model: null,
      loadedModels: [],
      pid: null,
      runtime: null,
      logFile: this.logFile,
      error: null,
    };
  }

  currentStatus(): MlxServerStatus {
    return { ...this.current, loadedModels: [...this.current.loadedModels] };
  }

  private appendLog(chunk: string): void {
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      fs.appendFileSync(this.logFile, chunk, "utf8");
    } catch {
      // Logging is best-effort.
    }
  }

  private recordStderr(text: string): void {
    const lines = text
      .replace(/\r/g, "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) {
      this.recentStderr.push(line);
      if (this.recentStderr.length > MAX_STDERR_LINES) {
        this.recentStderr.shift();
      }
    }
  }

  async status(baseUrl?: string): Promise<MlxServerStatus> {
    const targetUrl = (baseUrl || this.current.baseUrl || DEFAULT_MLX_BASE_URL)
      .trim()
      .replace(/\/+$/, "");
    const { port } = parseLoopbackPort(targetUrl);

    if (this.current.state === "starting") {
      return this.currentStatus();
    }

    if (this.current.managed && this.child && this.child.exitCode === null) {
      const loaded = await this.probeModels(this.current.baseUrl);
      if (loaded !== null) {
        this.current = {
          ...this.current,
          state: "running",
          loadedModels: loaded,
          error: null,
        };
        return this.currentStatus();
      }
    }

    const externalModels = await this.probeModels(targetUrl);
    if (externalModels !== null) {
      this.current = {
        ...this.current,
        state: "running",
        managed: Boolean(this.child && this.child.exitCode === null),
        baseUrl: targetUrl,
        port,
        loadedModels: externalModels,
        error: null,
      };
      return this.currentStatus();
    }

    const runtime = this.findRuntime();
    if (!runtime) {
      this.current = {
        ...this.current,
        state: "missing_runtime",
        managed: false,
        baseUrl: targetUrl,
        port,
        loadedModels: [],
        pid: null,
        runtime: null,
        error: MLX_INSTALL_HINT,
      };
      return this.currentStatus();
    }

    if (this.current.state === "error") {
      this.current = {
        ...this.current,
        baseUrl: targetUrl,
        port,
        runtime: runtime.label,
      };
      return this.currentStatus();
    }

    this.current = {
      ...this.current,
      state: "stopped",
      managed: false,
      baseUrl: targetUrl,
      port,
      loadedModels: [],
      pid: null,
      runtime: runtime.label,
      error: null,
    };
    return this.currentStatus();
  }

  async ensureStarted(opts: {
    baseUrl: string;
    model: string;
    signal?: AbortSignal;
  }): Promise<MlxServerStatus> {
    const baseUrl = (opts.baseUrl || DEFAULT_MLX_BASE_URL).trim().replace(/\/+$/, "");
    const model = opts.model.trim();
    const { isLoopback, port } = parseLoopbackPort(baseUrl);

    if (!isLoopback) {
      return this.status(baseUrl);
    }

    const targetKey = `${port}:${model}`;
    if (this.startPromise && this.startTargetKey === targetKey) {
      return this.startPromise;
    }

    if (
      this.current.state === "running" &&
      this.current.managed &&
      this.child &&
      this.child.exitCode === null &&
      this.current.port === port &&
      this.current.model === model
    ) {
      return this.currentStatus();
    }

    const run = async (): Promise<MlxServerStatus> => {
      if (this.current.managed && this.child && this.child.exitCode === null) {
        if (this.current.port !== port || this.current.model !== model) {
          await this.stop();
        }
      }

      // Adopt any external server already listening on this port without spawning a duplicate.
      const existingModels = await this.probeModels(baseUrl);
      if (existingModels !== null) {
        this.current = {
          state: "running",
          managed: false,
          baseUrl,
          port,
          model: existingModels[0] ?? model,
          loadedModels: existingModels,
          pid: null,
          runtime: this.findRuntime()?.label ?? null,
          logFile: this.logFile,
          error: null,
        };
        return this.currentStatus();
      }

      const runtime = this.findRuntime();
      if (!runtime) {
        this.current = {
          state: "missing_runtime",
          managed: false,
          baseUrl,
          port,
          model,
          loadedModels: [],
          pid: null,
          runtime: null,
          logFile: this.logFile,
          error: MLX_INSTALL_HINT,
        };
        throw new Error(
          `mlx-lm is not installed. Run \`uv tool install mlx-lm\` or \`pip install mlx-lm\`.`,
        );
      }

      this.stopping = false;
      this.recentStderr = [];
      const args = [
        ...runtime.prefixArgs,
        "--model",
        model,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ];

      this.appendLog(
        `\n[${new Date().toISOString()}] Starting: ${runtime.command} ${args.join(" ")}\n`,
      );

      let child: ChildProcess;
      try {
        child = this.spawnFn(runtime.command, args, {
          cwd: this.cwd,
          env: this.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.current = {
          state: "error",
          managed: false,
          baseUrl,
          port,
          model,
          loadedModels: [],
          pid: null,
          runtime: runtime.label,
          logFile: this.logFile,
          error: `Failed to spawn MLX server: ${msg}`,
        };
        throw new Error(this.current.error!);
      }

      this.child = child;
      this.current = {
        state: "starting",
        managed: true,
        baseUrl,
        port,
        model,
        loadedModels: [],
        pid: child.pid ?? null,
        runtime: runtime.label,
        logFile: this.logFile,
        error: null,
      };

      let exited = false;
      let exitError: string | null = null;

      child.stdout?.on("data", (chunk: Buffer | string) => {
        this.appendLog(String(chunk));
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = String(chunk);
        this.appendLog(text);
        this.recordStderr(text);
      });
      child.once("error", (err) => {
        exited = true;
        exitError = err.message;
      });
      child.once("exit", (code, sig) => {
        exited = true;
        if (this.child === child) {
          this.child = null;
        }
        if (this.stopping) {
          this.current = {
            ...this.current,
            state: "stopped",
            managed: false,
            loadedModels: [],
            pid: null,
            error: null,
          };
          return;
        }
        const tail = this.recentStderr.slice(-3).join(" | ");
        exitError =
          exitError ??
          `MLX server exited unexpectedly (code=${code ?? "null"}, signal=${sig ?? "null"})${tail ? `: ${tail}` : ""}`;
        this.current = {
          ...this.current,
          state: "error",
          managed: false,
          loadedModels: [],
          pid: null,
          error: exitError,
        };
      });

      const deadline = Date.now() + this.readyTimeoutMs;
      while (Date.now() < deadline) {
        if (this.stopping) {
          throw new Error("MLX server start canceled.");
        }
        if (opts.signal?.aborted) {
          throw new Error("MLX server start aborted.");
        }
        if (exited) {
          throw new Error(exitError ?? "MLX server exited before becoming ready.");
        }
        const loaded = await this.probeModels(baseUrl, opts.signal);
        if (loaded !== null) {
          this.current = {
            state: "running",
            managed: true,
            baseUrl,
            port,
            model,
            loadedModels: loaded.length > 0 ? loaded : [model],
            pid: child.pid ?? null,
            runtime: runtime.label,
            logFile: this.logFile,
            error: null,
          };
          return this.currentStatus();
        }
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      }

      await this.stop();
      const timeoutMsg = `MLX server did not become ready within ${Math.round(this.readyTimeoutMs / 1000)}s. See ${this.logFile}`;
      this.current = {
        ...this.current,
        state: "error",
        managed: false,
        pid: null,
        error: timeoutMsg,
      };
      throw new Error(timeoutMsg);
    };

    const promise = run().finally(() => {
      if (this.startPromise === promise) {
        this.startPromise = null;
        this.startTargetKey = null;
      }
    });
    this.startPromise = promise;
    this.startTargetKey = targetKey;
    return promise;
  }

  triggerBackgroundStart(opts: { baseUrl: string; model: string }): void {
    if (this.current.state === "starting") return;
    if (
      this.current.state === "running" &&
      this.current.model === opts.model.trim() &&
      this.current.baseUrl === opts.baseUrl.trim().replace(/\/+$/, "")
    ) {
      return;
    }
    void this.ensureStarted(opts).catch(() => {});
  }

  async stop(): Promise<MlxServerStatus> {
    this.stopping = true;
    const child = this.child;
    if (!child || !this.current.managed) {
      this.child = null;
      if (!this.current.managed && this.current.state === "running") {
        // Never kill an external shared server.
        return this.currentStatus();
      }
      this.current = {
        ...this.current,
        state: "stopped",
        managed: false,
        loadedModels: [],
        pid: null,
        error: null,
      };
      return this.currentStatus();
    }

    await new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
        done();
      }, 3000);
      killTimer.unref?.();

      child.once("exit", () => {
        clearTimeout(killTimer);
        done();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        done();
      }
    });

    this.child = null;
    this.current = {
      ...this.current,
      state: "stopped",
      managed: false,
      loadedModels: [],
      pid: null,
      error: null,
    };
    return this.currentStatus();
  }
}
