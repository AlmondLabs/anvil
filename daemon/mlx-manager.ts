import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  MlxDownloadProgress,
  MlxServerStatus,
} from "../shared/types.ts";
import {
  formatByteSize,
  inspectLocalHfModel,
  readXetDownloadedBytes,
  type LocalHfModelInfo,
} from "./hf-cache.ts";
import { getCuratedMlxApproxBytes } from "./pi-models.ts";

export const DEFAULT_MLX_PORT = 42425;
export const DEFAULT_MLX_BASE_URL = `http://127.0.0.1:${DEFAULT_MLX_PORT}/v1`;
export const DEFAULT_MLX_PREFILL_STEP_SIZE = 512;
export const MLX_INSTALL_HINT =
  "Install mlx-lm: uv tool install mlx-lm  (or: pip install mlx-lm)";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_STDERR_LINES = 20;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

function sanitizeStatusLine(text: string): string | null {
  const cleaned = text.replace(ANSI_ESCAPE_RE, "");
  const parts = cleaned
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1];
  return last.length > 140 ? `${last.slice(0, 137)}…` : last;
}

export interface MlxLaunchCommand {
  command: string;
  prefixArgs: string[];
  label: string;
  kind?: "sidecar" | "mlx-lm-server";
}

export interface FindMlxOptions {
  dataDir?: string;
  cwd?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  sidecarScript?: string | null;
  existsFn?: (p: string) => boolean;
  probeFn?: (cmd: string, args: string[]) => boolean;
}

export function resolveMlxSidecarScript(opts?: {
  cwd?: string;
  existsFn?: (p: string) => boolean;
}): string | null {
  const exists = opts?.existsFn ?? fs.existsSync;
  const cwd = opts?.cwd ?? process.cwd();
  const candidates: string[] = [];
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.join(here, "mlx_sidecar.py"));
  } catch {
    // Ignore import.meta.url errors in unusual environments.
  }
  candidates.push(path.join(cwd, "daemon", "mlx_sidecar.py"));
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

function resolvePrefillStepSize(env: NodeJS.ProcessEnv): number {
  const raw = env.ANVIL_MLX_PREFILL_STEP_SIZE?.trim();
  if (!raw) return DEFAULT_MLX_PREFILL_STEP_SIZE;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 64 && parsed <= 8192
    ? parsed
    : DEFAULT_MLX_PREFILL_STEP_SIZE;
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

function readShebangInterpreter(filePath: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(256);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead < 2) return null;
    const head = buf.subarray(0, bytesRead).toString("utf8");
    if (!head.startsWith("#!")) return null;
    const firstLine = head.slice(2).split(/\r?\n/, 1)[0]?.trim();
    if (!firstLine) return null;
    const token = firstLine.split(/\s+/, 1)[0];
    return token && token.startsWith("/") ? token : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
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

  const isUsableBinary = (candidate: string): boolean => {
    if (!exists(candidate)) return false;
    const interp = readShebangInterpreter(candidate);
    if (interp && !exists(interp)) return false;
    return true;
  };

  // 1. Explicit override
  if (env.ANVIL_MLX_BIN?.trim() && isUsableBinary(env.ANVIL_MLX_BIN.trim())) {
    const bin = env.ANVIL_MLX_BIN.trim();
    return { command: bin, prefixArgs: [], label: bin };
  }

  const sidecar =
    opts.sidecarScript && exists(opts.sidecarScript)
      ? opts.sidecarScript
      : null;

  const sidecarCmd = (py: string, label?: string): MlxLaunchCommand => ({
    command: py,
    prefixArgs: [sidecar!],
    label: label ?? `${py} ${path.basename(sidecar!)}`,
    kind: "sidecar",
  });

  // 2. Managed or workspace virtualenvs (fall back to venv python if script shebang broke after rename/move)
  const venvDirs: string[] = [];
  if (opts.dataDir) {
    venvDirs.push(path.join(opts.dataDir, "mlx-venv"));
  }
  venvDirs.push(path.join(cwd, ".mlx-venv"));
  for (const venvDir of venvDirs) {
    const binDir = path.join(venvDir, "bin");
    const script = path.join(binDir, "mlx_lm.server");
    if (sidecar) {
      for (const pyName of ["python3", "python"]) {
        const py = path.join(binDir, pyName);
        if (exists(py) && probe(py, ["-c", "import mlx_lm"])) {
          return sidecarCmd(py);
        }
      }
      if (isUsableBinary(script)) {
        const interp = readShebangInterpreter(script);
        if (interp && exists(interp)) {
          return sidecarCmd(interp);
        }
      }
    } else {
      if (isUsableBinary(script)) {
        return { command: script, prefixArgs: [], label: script };
      }
      for (const pyName of ["python3", "python"]) {
        const py = path.join(binDir, pyName);
        if (exists(py) && probe(py, ["-c", "import mlx_lm"])) {
          return {
            command: py,
            prefixArgs: ["-m", "mlx_lm.server"],
            label: `${py} -m mlx_lm.server`,
          };
        }
      }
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
    if (isUsableBinary(candidate)) {
      if (sidecar) {
        const interp = readShebangInterpreter(candidate);
        if (interp && exists(interp)) {
          return sidecarCmd(interp);
        }
      }
      return { command: candidate, prefixArgs: [], label: candidate };
    }
  }

  // 4. python3 -m mlx_lm.server (or sidecar) only if mlx_lm is importable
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
      if (sidecar) {
        return sidecarCmd(py);
      }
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
      if (sidecar) {
        return {
          command: uvx,
          prefixArgs: ["--from", "mlx-lm", "python", sidecar],
          label: `uvx --from mlx-lm python ${path.basename(sidecar)}`,
          kind: "sidecar",
        };
      }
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
  const timeout = setTimeout(() => controller.abort(), 2000);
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

export async function defaultProbeMlxReady(
  baseUrl: string,
  model: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  timeout.unref?.();
  const onParent = () => controller.abort();
  signal?.addEventListener("abort", onParent, { once: true });
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        prompt: " ",
        max_tokens: 1,
        temperature: 0,
        stream: false,
      }),
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onParent);
  }
}

export interface MlxManagerOptions {
  dataDir: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  hfHome?: string;
  findRuntime?: () => MlxLaunchCommand | null;
  probeModels?: (baseUrl: string, signal?: AbortSignal) => Promise<string[] | null>;
  probeReady?: (
    baseUrl: string,
    model: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  inspectModel?: (
    modelId: string,
    opts?: { sinceMs?: number },
  ) => LocalHfModelInfo;
  spawnFn?: (
    cmd: string,
    args: string[],
    opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "pipe"] },
  ) => ChildProcess;
  readyTimeoutMs?: number;
  pollIntervalMs?: number;
}

const TQDM_FETCH_FILES_RE = /Fetching\s+(\d+)\s+files:\s*(\d+)%\|[^|]*\|\s*(\d+)\/(\d+)/;
const TQDM_FETCH_PCT_RE = /Fetching\s+(\d+)\s+files:\s*(\d+)%/;
const FATAL_STDERR_RE =
  /(?:huggingface_hub\.errors\.)?(RepositoryNotFoundError|GatedRepoError|LocalEntryNotFoundError|EntryNotFoundError):\s*(.+)/i;
const NO_SPACE_RE = /No space left on device/i;

export class MlxManager {
  private readonly dataDir: string;
  private readonly cwd?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly hfHome?: string;
  private readonly logFile: string;
  private readonly findRuntime: () => MlxLaunchCommand | null;
  private readonly probeModels: (
    baseUrl: string,
    signal?: AbortSignal,
  ) => Promise<string[] | null>;
  private readonly probeReady: (
    baseUrl: string,
    model: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  private readonly inspectModel: (
    modelId: string,
    opts?: { sinceMs?: number },
  ) => LocalHfModelInfo;
  private readonly hasCustomProbeModels: boolean;
  private readonly hasExplicitTimeout: boolean;
  private readonly spawnFn: NonNullable<MlxManagerOptions["spawnFn"]>;
  private readonly readyTimeoutMs: number;
  private readonly pollIntervalMs: number;

  private child: ChildProcess | null = null;
  private stopping = false;
  private startSeq = 0;
  private startedAtMs = 0;
  private activeAbort: AbortController | null = null;
  private recentStderr: string[] = [];
  private stderrProgress: {
    filesDone?: number;
    filesTotal?: number;
    percent?: number;
  } = {};
  private fatalErrorLine: string | null = null;
  private startPromise: Promise<MlxServerStatus> | null = null;
  private startTargetKey: string | null = null;
  private current: MlxServerStatus;

  constructor(options: MlxManagerOptions) {
    this.dataDir = options.dataDir;
    this.cwd = options.cwd;
    this.env = options.env ?? process.env;
    this.hfHome = options.hfHome;
    this.logFile = path.join(options.dataDir, "logs", "mlx.log");
    this.findRuntime =
      options.findRuntime ??
      (() =>
        findMlxLaunchCommand({
          dataDir: this.dataDir,
          cwd: this.cwd,
          env: this.env,
          sidecarScript:
            this.env.ANVIL_MLX_LEGACY_SERVER === "1"
              ? null
              : resolveMlxSidecarScript({ cwd: this.cwd }),
        }));
    this.hasCustomProbeModels = Boolean(options.probeModels);
    this.hasExplicitTimeout = options.readyTimeoutMs !== undefined;
    this.probeModels = options.probeModels ?? defaultProbeMlxModels;
    this.probeReady =
      options.probeReady ??
      (this.hasCustomProbeModels ? async () => true : defaultProbeMlxReady);
    this.inspectModel =
      options.inspectModel ??
      (this.hasCustomProbeModels
        ? () => ({
            status: "available",
            isComplete: true,
            snapshotDir: null,
            completedWeightBytes: 0,
            downloadedBytes: 0,
            totalBytes: null,
            completedWeightFiles: 1,
            expectedWeightFiles: 1,
          })
        : (modelId, opts) =>
            inspectLocalHfModel(modelId, {
              hfHome: this.hfHome,
              fallbackTotalBytes: getCuratedMlxApproxBytes(modelId),
              sinceMs: opts?.sinceMs,
            }));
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
      phase: null,
      download: null,
      statusMessage: null,
      error: null,
    };
  }

  currentStatus(): MlxServerStatus {
    return {
      ...this.current,
      loadedModels: [...this.current.loadedModels],
      ...(this.current.download ? { download: { ...this.current.download } } : {}),
    };
  }

  private parseStderrProgress(text: string): void {
    const cleaned = text.replace(ANSI_ESCAPE_RE, "");
    const lines = cleaned.split(/[\r\n]+/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const fullMatch = line.match(TQDM_FETCH_FILES_RE);
      if (fullMatch) {
        this.stderrProgress = {
          filesTotal: Number(fullMatch[4]),
          filesDone: Number(fullMatch[3]),
          percent: Number(fullMatch[2]),
        };
      } else {
        const pctMatch = line.match(TQDM_FETCH_PCT_RE);
        if (pctMatch) {
          this.stderrProgress = {
            ...this.stderrProgress,
            filesTotal: Number(pctMatch[1]),
            percent: Number(pctMatch[2]),
          };
        }
      }
      if (!this.fatalErrorLine) {
        const fatalMatch = line.match(FATAL_STDERR_RE);
        if (fatalMatch) {
          const msg = `${fatalMatch[1]}: ${fatalMatch[2].trim()}`;
          this.fatalErrorLine =
            msg.length > 240 ? `${msg.slice(0, 237)}…` : msg;
        } else if (NO_SPACE_RE.test(line)) {
          this.fatalErrorLine = line.length > 240 ? `${line.slice(0, 237)}…` : line;
        }
      }
    }
  }

  private computeDownloadSnapshot(model: string): {
    isComplete: boolean;
    download: MlxDownloadProgress;
    statusMessage: string;
  } {
    const info = this.inspectModel(model, { sinceMs: this.startedAtMs });
    const xetBytes =
      !info.isComplete && !this.hasCustomProbeModels
        ? readXetDownloadedBytes({
            hfHome: this.hfHome,
            sinceMs: this.startedAtMs,
          })
        : 0;
    const totalBytes = info.totalBytes ?? getCuratedMlxApproxBytes(model) ?? null;
    const completedWeightBytes = info.completedWeightBytes ?? 0;
    const activeDiskBytes = Math.max(0, info.downloadedBytes - completedWeightBytes);
    const rawDownloaded = completedWeightBytes + Math.max(activeDiskBytes, xetBytes);
    const downloadedBytes =
      totalBytes && !info.isComplete
        ? Math.min(rawDownloaded, Math.max(0, totalBytes - 1))
        : rawDownloaded;

    let percent: number | null = null;
    if (totalBytes && totalBytes > 0 && downloadedBytes > 0) {
      percent = info.isComplete
        ? 100
        : Math.min(99, Math.round((downloadedBytes / totalBytes) * 100));
    } else if (typeof this.stderrProgress.percent === "number") {
      percent = Math.min(95, this.stderrProgress.percent);
    }

    const filesDone = this.stderrProgress.filesDone;
    const filesTotal = this.stderrProgress.filesTotal;
    const download: MlxDownloadProgress = {
      downloadedBytes,
      totalBytes,
      percent,
      ...(filesDone !== undefined ? { filesDone } : {}),
      ...(filesTotal !== undefined ? { filesTotal } : {}),
    };

    let statusMessage: string;
    if (downloadedBytes > 0 && totalBytes) {
      statusMessage = `Downloading weights… ${formatByteSize(downloadedBytes)} / ${formatByteSize(totalBytes)} (${percent ?? 0}%)`;
    } else if (downloadedBytes > 0) {
      statusMessage = `Downloading weights… ${formatByteSize(downloadedBytes)}`;
    } else if (filesDone !== undefined && filesTotal) {
      statusMessage = `Downloading files (${filesDone}/${filesTotal})…`;
    } else {
      statusMessage = "Preparing model download…";
    }

    return {
      isComplete: info.isComplete,
      download,
      statusMessage,
    };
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
      if (this.current.phase === "downloading" && this.current.model) {
        const snap = this.computeDownloadSnapshot(this.current.model);
        if (!snap.isComplete) {
          this.current = {
            ...this.current,
            download: snap.download,
            statusMessage: snap.statusMessage,
          };
        }
      }
      return this.currentStatus();
    }

    if (this.current.managed && this.child && this.child.exitCode === null) {
      const loaded = await this.probeModels(this.current.baseUrl);
      if (loaded !== null) {
        const ordered = this.current.model
          ? [this.current.model, ...loaded.filter((m) => m !== this.current.model)]
          : loaded;
        this.current = {
          ...this.current,
          state: "running",
          loadedModels: ordered,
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

    const seq = ++this.startSeq;
    this.activeAbort?.abort();
    const runAbort = new AbortController();
    this.activeAbort = runAbort;
    const onCallerAbort = () => runAbort.abort();
    if (opts.signal) {
      if (opts.signal.aborted) runAbort.abort();
      else opts.signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    this.stopping = false;
    this.startedAtMs = Date.now();
    this.stderrProgress = {};
    this.fatalErrorLine = null;
    const initialLocal = this.inspectModel(model, { sinceMs: this.startedAtMs });
    const initialSnap = initialLocal.isComplete
      ? null
      : this.computeDownloadSnapshot(model);
    this.current = {
      state: "starting",
      managed: true,
      baseUrl,
      port,
      model,
      loadedModels: [],
      pid: null,
      runtime: this.current.runtime,
      logFile: this.logFile,
      phase: initialLocal.isComplete ? "starting" : "downloading",
      download: initialSnap?.download ?? null,
      statusMessage: initialSnap?.statusMessage ?? "Starting MLX server…",
      error: null,
    };

    const run = async (): Promise<MlxServerStatus> => {
      const prevChild = this.child;
      if (prevChild && prevChild.exitCode === null) {
        this.appendLog(
          `\n[${new Date().toISOString()}] Switching MLX server to ${model} on port ${port}\n`,
        );
        await this.stopChild(prevChild);
        if (this.child === prevChild) {
          this.child = null;
        }
      }

      if (this.startSeq !== seq) {
        throw new Error("MLX server start superseded.");
      }

      // Adopt any external server already listening on this port without spawning a duplicate.
      const existingModels = await this.probeModels(baseUrl, runAbort.signal);
      if (this.startSeq !== seq) {
        throw new Error("MLX server start superseded.");
      }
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
          phase: null,
          download: null,
          statusMessage: null,
          error: null,
        };
        return this.currentStatus();
      }

      const runtime = this.findRuntime();
      if (this.startSeq !== seq) {
        throw new Error("MLX server start superseded.");
      }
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
          phase: null,
          download: null,
          statusMessage: null,
          error: MLX_INSTALL_HINT,
        };
        throw new Error(
          `mlx-lm is not installed. Run \`uv tool install mlx-lm\` or \`pip install mlx-lm\`.`,
        );
      }

      this.stopping = false;
      this.recentStderr = [];
      const prefillStepSize = resolvePrefillStepSize(this.env);
      const args = [
        ...runtime.prefixArgs,
        "--model",
        model,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--prefill-step-size",
        String(prefillStepSize),
        ...(runtime.kind === "sidecar"
          ? ["--cache-dir", path.join(this.dataDir, "mlx-cache")]
          : []),
      ];

      this.appendLog(
        `\n[${new Date().toISOString()}] Starting: ${runtime.command} ${args.join(" ")}\n`,
      );

      let child: ChildProcess;
      try {
        child = this.spawnFn(runtime.command, args, {
          cwd: this.cwd,
          env: { ...this.env, PYTHONUNBUFFERED: "1" },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        if (this.startSeq !== seq) {
          throw new Error("MLX server start superseded.");
        }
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
          phase: null,
          download: null,
          statusMessage: null,
          error: `Failed to spawn MLX server: ${msg}`,
        };
        throw new Error(this.current.error!);
      }

      if (this.startSeq !== seq) {
        await this.stopChild(child);
        throw new Error("MLX server start superseded.");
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
        phase: initialLocal.isComplete ? "starting" : "downloading",
        download: initialSnap?.download ?? null,
        statusMessage:
          initialSnap?.statusMessage ?? "Loading model weights…",
        error: null,
      };

      let exited = false;
      let exitError: string | null = null;

      child.stdout?.on("data", (chunk: Buffer | string) => {
        const text = String(chunk);
        this.appendLog(text);
        if (this.startSeq !== seq) return;
        this.parseStderrProgress(text);
        const line = sanitizeStatusLine(text);
        if (
          line &&
          this.current.state === "starting" &&
          (this.current.phase === "starting" ||
            (!this.current.download?.downloadedBytes &&
              !this.current.download?.filesDone))
        ) {
          this.current = { ...this.current, statusMessage: line };
        }
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = String(chunk);
        this.appendLog(text);
        this.recordStderr(text);
        if (this.startSeq !== seq) return;
        this.parseStderrProgress(text);
        const line = sanitizeStatusLine(text);
        if (
          line &&
          this.current.state === "starting" &&
          (this.current.phase === "starting" ||
            (!this.current.download?.downloadedBytes &&
              !this.current.download?.filesDone))
        ) {
          this.current = { ...this.current, statusMessage: line };
        }
      });
      child.once("error", (err) => {
        exited = true;
        exitError = `Failed to start MLX server: ${err.message}`;
        if (this.child === child) {
          this.child = null;
        }
        if (this.startSeq !== seq) {
          return;
        }
        this.current = {
          ...this.current,
          state: "error",
          managed: false,
          loadedModels: [],
          pid: null,
          phase: null,
          download: null,
          statusMessage: null,
          error: exitError,
        };
      });
      child.once("exit", (code, sig) => {
        exited = true;
        if (this.child === child) {
          this.child = null;
        }
        // Ignore exits from canceled/superseded generations so they can't clobber the active start.
        if (this.startSeq !== seq) {
          return;
        }
        if (this.stopping) {
          this.current = {
            ...this.current,
            state: "stopped",
            managed: false,
            loadedModels: [],
            pid: null,
            phase: null,
            download: null,
            statusMessage: null,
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
          phase: null,
          download: null,
          statusMessage: null,
          error: exitError,
        };
      });

      const explicitDeadline = Date.now() + this.readyTimeoutMs;
      const hardCeiling = Date.now() + 3_600_000;
      let lastProgressAt = Date.now();
      let lastProgressBytes = 0;
      let lastFilesDone = -1;
      let loadedModels: string[] | null = null;

      while (
        this.hasExplicitTimeout
          ? Date.now() < explicitDeadline
          : Date.now() - lastProgressAt < this.readyTimeoutMs &&
            Date.now() < hardCeiling
      ) {
        if (this.startSeq !== seq) {
          throw new Error("MLX server start superseded.");
        }
        if (this.stopping) {
          throw new Error("MLX server start canceled.");
        }
        if (opts.signal?.aborted) {
          throw new Error("MLX server start aborted.");
        }
        if (exited) {
          throw new Error(exitError ?? "MLX server exited before becoming ready.");
        }
        if (this.fatalErrorLine) {
          const fatalMsg = this.fatalErrorLine;
          await this.stopChild(child);
          if (this.child === child) {
            this.child = null;
          }
          if (this.startSeq !== seq) {
            throw new Error("MLX server start superseded.");
          }
          this.current = {
            ...this.current,
            state: "error",
            managed: false,
            loadedModels: [],
            pid: null,
            phase: null,
            download: null,
            statusMessage: null,
            error: fatalMsg,
          };
          throw new Error(fatalMsg);
        }

        if (loadedModels === null) {
          const probed = await this.probeModels(baseUrl, runAbort.signal);
          if (this.startSeq !== seq) {
            throw new Error("MLX server start superseded.");
          }
          if (probed !== null) {
            loadedModels = probed;
          }
        }

        const snap = this.computeDownloadSnapshot(model);
        if (!snap.isComplete) {
          this.current = {
            ...this.current,
            phase: "downloading",
            download: snap.download,
            statusMessage: snap.statusMessage,
          };
          const filesDone = snap.download.filesDone ?? -1;
          if (
            snap.download.downloadedBytes > lastProgressBytes ||
            filesDone > lastFilesDone
          ) {
            lastProgressBytes = snap.download.downloadedBytes;
            lastFilesDone = filesDone;
            lastProgressAt = Date.now();
          }
          await new Promise((r) => setTimeout(r, this.pollIntervalMs));
          continue;
        }

        if (loadedModels !== null) {
          this.current = {
            ...this.current,
            phase: "loading",
            download: null,
            statusMessage: "Loading weights into memory…",
          };
          const ready = await this.probeReady(baseUrl, model, runAbort.signal);
          if (this.startSeq !== seq) {
            throw new Error("MLX server start superseded.");
          }
          if (this.stopping) {
            throw new Error("MLX server start canceled.");
          }
          if (opts.signal?.aborted) {
            throw new Error("MLX server start aborted.");
          }
          if (exited) {
            throw new Error(exitError ?? "MLX server exited before becoming ready.");
          }
          if (this.fatalErrorLine) {
            const fatalMsg = this.fatalErrorLine;
            await this.stopChild(child);
            if (this.child === child) {
              this.child = null;
            }
            if (this.startSeq !== seq) {
              throw new Error("MLX server start superseded.");
            }
            this.current = {
              ...this.current,
              state: "error",
              managed: false,
              loadedModels: [],
              pid: null,
              phase: null,
              download: null,
              statusMessage: null,
              error: fatalMsg,
            };
            throw new Error(fatalMsg);
          }
          if (ready) {
            const ordered =
              loadedModels.length > 0
                ? [model, ...loadedModels.filter((m) => m !== model)]
                : [model];
            this.current = {
              state: "running",
              managed: true,
              baseUrl,
              port,
              model,
              loadedModels: ordered,
              pid: child.pid ?? null,
              runtime: runtime.label,
              logFile: this.logFile,
              phase: null,
              download: null,
              statusMessage: null,
              error: null,
            };
            return this.currentStatus();
          }
        }
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      }

      if (this.startSeq !== seq) {
        throw new Error("MLX server start superseded.");
      }

      await this.stopChild(child);
      if (this.child === child) {
        this.child = null;
      }
      const timeoutMsg = `MLX server did not become ready within ${Math.round(this.readyTimeoutMs / 1000)}s. See ${this.logFile}`;
      this.current = {
        ...this.current,
        state: "error",
        managed: false,
        pid: null,
        phase: null,
        download: null,
        statusMessage: null,
        error: timeoutMsg,
      };
      throw new Error(timeoutMsg);
    };

    const promise = run().finally(() => {
      opts.signal?.removeEventListener("abort", onCallerAbort);
      if (this.activeAbort === runAbort) {
        this.activeAbort = null;
      }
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
    const baseUrl = (opts.baseUrl || DEFAULT_MLX_BASE_URL).trim().replace(/\/+$/, "");
    const model = opts.model.trim();
    const { port } = parseLoopbackPort(baseUrl);
    const targetKey = `${port}:${model}`;
    if (this.current.state === "starting" && this.startTargetKey === targetKey) {
      return;
    }
    if (
      this.current.state === "running" &&
      this.current.model === model &&
      this.current.baseUrl === baseUrl
    ) {
      return;
    }
    void this.ensureStarted({ baseUrl, model }).catch(() => {});
  }

  private async stopChild(child: ChildProcess | null): Promise<void> {
    if (!child || child.exitCode !== null) return;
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
  }

  async warmPrefix(opts: {
    baseUrl?: string;
    prompt?: string;
    messages?: Array<{ role: string; content: string }>;
    chatTemplateKwargs?: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<{
    ok: boolean;
    tokens?: number;
    source?: string;
    prefillMs?: number;
    error?: string;
  }> {
    if (this.current.state !== "running") {
      return { ok: false, error: "not_running" };
    }
    const baseUrl = (opts.baseUrl || this.current.baseUrl || DEFAULT_MLX_BASE_URL)
      .trim()
      .replace(/\/+$/, "");
    let origin = "";
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      return { ok: false, error: "invalid_base_url" };
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 180_000);
    timeout.unref?.();
    const onParent = () => controller.abort();
    opts.signal?.addEventListener("abort", onParent, { once: true });
    try {
      const res = await fetch(`${origin}/anvil/warm-prefix`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
          ...(opts.messages !== undefined ? { messages: opts.messages } : {}),
          ...(opts.chatTemplateKwargs !== undefined
            ? { chat_template_kwargs: opts.chatTemplateKwargs }
            : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        return { ok: false, error: `http_${res.status}` };
      }
      const data = (await res.json()) as {
        ok?: boolean;
        tokens?: number;
        source?: string;
        prefill_ms?: number;
        error?: string;
      };
      return {
        ok: Boolean(data.ok),
        ...(typeof data.tokens === "number" ? { tokens: data.tokens } : {}),
        ...(typeof data.source === "string" ? { source: data.source } : {}),
        ...(typeof data.prefill_ms === "number" ? { prefillMs: data.prefill_ms } : {}),
        ...(typeof data.error === "string" ? { error: data.error } : {}),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timeout);
      opts.signal?.removeEventListener("abort", onParent);
    }
  }

  async stop(): Promise<MlxServerStatus> {
    this.startSeq += 1;
    this.stopping = true;
    this.activeAbort?.abort();
    this.activeAbort = null;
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
        phase: null,
        download: null,
        statusMessage: null,
        error: null,
      };
      return this.currentStatus();
    }

    await this.stopChild(child);

    if (this.child === child) {
      this.child = null;
    }
    this.current = {
      ...this.current,
      state: "stopped",
      managed: false,
      loadedModels: [],
      pid: null,
      phase: null,
      download: null,
      statusMessage: null,
      error: null,
    };
    return this.currentStatus();
  }
}
