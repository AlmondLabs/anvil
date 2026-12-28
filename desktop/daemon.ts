import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

export type DaemonState = "starting" | "ready" | "reused" | "error";

export interface DaemonStatus {
  state: DaemonState;
  port: number;
  bunPath: string | null;
  error: string | null;
  logFile: string;
}

export interface AnvilDaemonOptions {
  home: string;
  dataDir: string;
  port: number;
  entry: string;
  parentPid: number;
  authToken?: string;
  env: NodeJS.ProcessEnv;
  publish: (status: DaemonStatus) => void;
  log: (line: string) => void;
  healthCheck?: (url: string) => Promise<boolean>;
  existsFn?: (path: string) => boolean;
}

const CRASH_WINDOW_MS = 60_000;
const CRASH_LOOP_COUNT = 3;

export function findBunBinary(
  home: string,
  env: NodeJS.ProcessEnv,
  existsFn: (path: string) => boolean = existsSync,
): string | null {
  const candidates: string[] = [];
  if (env.ANVIL_BUN_BIN) candidates.push(env.ANVIL_BUN_BIN);
  if (home) candidates.push(join(home, ".bun", "bin", "bun"));
  candidates.push("/opt/homebrew/bin/bun", "/usr/local/bin/bun");

  if (env.PATH) {
    for (const dir of env.PATH.split(":")) {
      if (dir) candidates.push(join(dir, "bun"));
    }
  }

  for (const candidate of candidates) {
    if (existsFn(candidate)) return candidate;
  }
  return null;
}

export async function isDaemonHealthy(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean };
    return data.ok === true;
  } catch {
    return false;
  }
}

function cleanDaemonEnv(
  inherited: NodeJS.ProcessEnv,
  port: number,
  dataDir: string,
  bunPath: string,
  authToken?: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (value === undefined) continue;
    if (key.startsWith("ELECTRON_") || key === "NODE_OPTIONS") continue;
    env[key] = value;
  }
  env.ANVIL_PORT = String(port);
  env.ANVIL_DATA_DIR = dataDir;
  if (authToken) {
    env.ANVIL_DAEMON_TOKEN = authToken;
  } else {
    delete env.ANVIL_DAEMON_TOKEN;
  }
  const bunDir = join(bunPath, "..");
  env.PATH = env.PATH ? `${bunDir}:${env.PATH}` : bunDir;
  return env;
}

export class AnvilDaemonSupervisor {
  private readonly options: AnvilDaemonOptions;
  private readonly logFile: string;
  private readonly healthUrl: string;
  private readonly healthCheck: (url: string) => Promise<boolean>;
  private readonly existsFn: (path: string) => boolean;
  private current: DaemonStatus;
  private child: ChildProcess | null = null;
  private owned = false;
  private quitting = false;
  private starting = false;
  private recentExits: number[] = [];
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: AnvilDaemonOptions) {
    this.options = options;
    this.logFile = join(options.dataDir, "logs", "daemon.log");
    this.healthUrl = `http://127.0.0.1:${options.port}/api/health`;
    this.healthCheck = options.healthCheck ?? isDaemonHealthy;
    this.existsFn = options.existsFn ?? existsSync;
    this.current = {
      state: "starting",
      port: options.port,
      bunPath: null,
      error: null,
      logFile: this.logFile,
    };
  }

  status(): DaemonStatus {
    return { ...this.current };
  }

  activeAuthToken(): string | null {
    return this.owned ? (this.options.authToken ?? null) : null;
  }

  private publish(next: Partial<DaemonStatus>): void {
    this.current = { ...this.current, ...next };
    this.options.publish(this.status());
  }

  async start(): Promise<void> {
    if (this.starting || this.quitting) return;
    this.starting = true;
    try {
      this.publish({ state: "starting", error: null });

      if (await this.healthCheck(this.healthUrl)) {
        this.owned = false;
        this.options.log(`reusing healthy Anvil daemon at http://127.0.0.1:${this.options.port}`);
        this.publish({ state: "reused", error: null });
        return;
      }

      const bunPath = findBunBinary(
        this.options.home,
        this.options.env,
        this.existsFn,
      );
      if (!bunPath) {
        const msg =
          "Bun runtime not found. Install Bun (https://bun.sh) or set ANVIL_BUN_BIN, then click Retry.";
        this.options.log(msg);
        this.publish({ state: "error", bunPath: null, error: msg });
        return;
      }

      this.publish({ bunPath });
      await this.spawnChild(bunPath);
    } finally {
      this.starting = false;
    }
  }

  async retry(): Promise<DaemonStatus> {
    this.quitting = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.recentExits = [];
    await this.start();
    return this.status();
  }

  private async spawnChild(bunPath: string): Promise<void> {
    if (this.quitting) return;
    mkdirSync(join(this.options.dataDir, "logs"), { recursive: true });
    const fd = openSync(this.logFile, "a");
    let fdClosed = false;
    const closeFd = () => {
      if (fdClosed) return;
      fdClosed = true;
      closeSync(fd);
    };

    try {
      const child = spawn(
        bunPath,
        [this.options.entry, "--parent-pid", String(this.options.parentPid)],
        {
          stdio: ["ignore", fd, fd, "ipc"],
          env: cleanDaemonEnv(
            this.options.env,
            this.options.port,
            this.options.dataDir,
            bunPath,
            this.options.authToken,
          ),
          windowsHide: true,
        },
      );
      this.child = child;
      this.owned = true;

      let markedReady = false;
      const markReady = () => {
        if (markedReady || this.quitting || this.child !== child) return;
        markedReady = true;
        this.recentExits = [];
        this.options.log(`daemon ready on http://127.0.0.1:${this.options.port} (${bunPath})`);
        this.publish({ state: "ready", error: null });
      };

      child.on("message", (msg) => {
        if (msg === "ready") markReady();
      });

      child.once("spawn", () => {
        closeFd();
      });

      child.once("error", (err) => {
        closeFd();
        if (this.child !== child) return;
        this.child = null;
        this.owned = false;
        const msg = `Failed to start Bun daemon: ${err.message}`;
        this.options.log(msg);
        this.publish({ state: "error", error: msg });
      });

      child.once("exit", (code) => {
        closeFd();
        if (this.child !== child) return;
        this.child = null;
        this.owned = false;
        if (this.quitting) return;
        this.handleUnexpectedExit(bunPath, code);
      });

      // Fallback readiness poll in case IPC ready fired before listener or wasn't emitted
      const deadline = Date.now() + 10_000;
      while (!markedReady && !this.quitting && this.child === child && Date.now() < deadline) {
        if (await this.healthCheck(this.healthUrl)) {
          markReady();
          return;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!markedReady && !this.quitting && this.child === child) {
        const msg = `Daemon did not become healthy within 10s. Check log: ${this.logFile}`;
        this.options.log(msg);
        this.publish({ state: "error", error: msg });
      }
    } catch (err) {
      closeFd();
      const msg = `Could not spawn Bun daemon: ${err instanceof Error ? err.message : String(err)}`;
      this.options.log(msg);
      this.publish({ state: "error", error: msg });
    }
  }

  private handleUnexpectedExit(bunPath: string, code: number | null): void {
    const now = Date.now();
    this.recentExits = this.recentExits.filter((t) => now - t < CRASH_WINDOW_MS);
    this.recentExits.push(now);

    if (this.recentExits.length >= CRASH_LOOP_COUNT) {
      const msg = `Anvil daemon stopped ${this.recentExits.length} times in the last minute. Log: ${this.logFile}`;
      this.options.log(msg);
      this.publish({ state: "error", error: msg });
      return;
    }

    const delayMs = Math.min(1000 * 2 ** (this.recentExits.length - 1), 15_000);
    this.options.log(`daemon exited (${code ?? "signal"}); restarting in ${delayMs / 1000}s`);
    this.publish({ state: "starting", error: null });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.quitting) {
        void this.spawnChild(bunPath);
      }
    }, delayMs);
  }

  async quit(): Promise<void> {
    this.quitting = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    if (!child || !this.owned) return;
    this.owned = false;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        finish();
      }, 2500);
      child.once("exit", () => {
        clearTimeout(killTimer);
        finish();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        finish();
      }
    });
  }
}
