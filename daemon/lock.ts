import fs from "node:fs";
import path from "node:path";

export interface DaemonLock {
  file: string;
  release(): void;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another user.
    return (err as { code?: string })?.code === "EPERM";
  }
}

export function acquireDaemonLock(
  file: string,
): DaemonLock | { heldBy: number } {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(file, `${process.pid}\n`, { flag: "wx", encoding: "utf8" });
      let released = false;
      return {
        file,
        release() {
          if (released) return;
          released = true;
          try {
            const raw = fs.readFileSync(file, "utf8").trim();
            if (Number(raw) === process.pid) {
              fs.unlinkSync(file);
            }
          } catch {
            // Already removed.
          }
        },
      };
    } catch (err) {
      if ((err as { code?: string })?.code !== "EEXIST") throw err;
      let existingPid = Number.NaN;
      try {
        existingPid = Number(fs.readFileSync(file, "utf8").trim());
      } catch {
        // Race: lock vanished between wx and read; retry.
        continue;
      }
      if (isProcessAlive(existingPid)) {
        return { heldBy: existingPid };
      }
      try {
        fs.unlinkSync(file);
      } catch {
        // Another process cleaned it up first.
      }
    }
  }
  return { heldBy: -1 };
}
