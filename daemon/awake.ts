import { spawn, type ChildProcess } from "node:child_process";

export type AwakeSpawnFn = (
  command: string,
  args: readonly string[],
) => Pick<ChildProcess, "kill" | "once">;

export interface AwakeGuardOptions {
  platform?: NodeJS.Platform;
  spawnFn?: AwakeSpawnFn;
  pid?: number;
}

/**
 * Holds `caffeinate -s -w <pid>` on macOS while paired with another Mac so
 * plugged-in Macs avoid idle sleep and keep their tailnet link reachable.
 */
export class AwakeGuard {
  private readonly platform: NodeJS.Platform;
  private readonly spawnFn: AwakeSpawnFn;
  private readonly pid: number;
  private child: Pick<ChildProcess, "kill" | "once"> | null = null;
  private held = false;

  constructor(options: AwakeGuardOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.pid = options.pid ?? process.pid;
    this.spawnFn =
      options.spawnFn ??
      ((command, args) =>
        spawn(command, [...args], {
          stdio: "ignore",
          detached: false,
        }));
  }

  isHeld(): boolean {
    return this.held;
  }

  setHeld(next: boolean): void {
    if (this.platform !== "darwin") {
      this.held = false;
      return;
    }
    if (next === this.held && (!next || this.child !== null)) {
      return;
    }
    this.held = next;
    if (next) {
      this.start();
    } else {
      this.stop();
    }
  }

  dispose(): void {
    this.held = false;
    this.stop();
  }

  private start(): void {
    if (this.child) return;
    try {
      const proc = this.spawnFn("/usr/bin/caffeinate", [
        "-s",
        "-w",
        String(this.pid),
      ]);
      this.child = proc;
      proc.once("exit", () => {
        if (this.child === proc) {
          this.child = null;
        }
      });
      proc.once("error", () => {
        if (this.child === proc) {
          this.child = null;
        }
      });
    } catch {
      this.child = null;
    }
  }

  private stop(): void {
    const proc = this.child;
    this.child = null;
    if (!proc) return;
    try {
      proc.kill("SIGTERM");
    } catch {
      // Already exited.
    }
  }
}
