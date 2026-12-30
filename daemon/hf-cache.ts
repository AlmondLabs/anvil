import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface LocalHfModelInfo {
  status: "available" | "partial" | "remote";
  isComplete: boolean;
  snapshotDir: string | null;
  completedWeightBytes: number;
  downloadedBytes: number;
  totalBytes: number | null;
  completedWeightFiles: number;
  expectedWeightFiles: number;
}

const WEIGHT_FILE_RE = /\.(safetensors|npz)$/i;
const XET_OBSERVED_BYTES_RE = /observed bytes sent so far\s*=\s*(\d+)/g;
const XET_TAIL_BYTES = 16_384;

export function resolveHfHome(hfHome?: string): string {
  return (
    hfHome?.trim() ||
    process.env.HF_HOME?.trim() ||
    path.join(os.homedir(), ".cache", "huggingface")
  );
}

export function resolveHfHubDir(hfHome?: string): string {
  if (hfHome?.trim()) {
    return path.join(hfHome.trim(), "hub");
  }
  return (
    process.env.HF_HUB_CACHE?.trim() || path.join(resolveHfHome(), "hub")
  );
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return "< 1 MB";
  if (mb < 1000) return `${Math.round(mb)} MB`;
  const gb = bytes / (1024 * 1024 * 1024);
  return `${gb.toFixed(1)} GB`;
}

function safeStatSize(filePath: string): number | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

function resolveSnapshotDir(repoDir: string): string | null {
  const snapshotsDir = path.join(repoDir, "snapshots");
  const refMain = path.join(repoDir, "refs", "main");
  try {
    const rev = fs.readFileSync(refMain, "utf8").trim();
    if (rev) {
      const candidate = path.join(snapshotsDir, rev);
      if (fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
    }
  } catch {
    // Fall back to most recently modified snapshot directory.
  }

  try {
    let bestDir: string | null = null;
    let bestMtime = -1;
    for (const entry of fs.readdirSync(snapshotsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(snapshotsDir, entry.name);
      const stat = fs.statSync(full);
      if (stat.mtimeMs > bestMtime) {
        bestMtime = stat.mtimeMs;
        bestDir = full;
      }
    }
    return bestDir;
  } catch {
    return null;
  }
}

function inspectIncompleteBlobs(
  repoDir: string,
  sinceMs?: number,
): {
  hasIncompleteBlobs: boolean;
  incompleteDiskBytes: number;
} {
  const blobsDir = path.join(repoDir, "blobs");
  const minMtime = sinceMs !== undefined ? sinceMs - 2000 : undefined;
  const bestByHash = new Map<string, { size: number; mtimeMs: number }>();
  let hasAnyIncomplete = false;
  try {
    for (const name of fs.readdirSync(blobsDir)) {
      if (!name.endsWith(".incomplete")) continue;
      const fullPath = path.join(blobsDir, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      hasAnyIncomplete = true;
      if (minMtime !== undefined && stat.mtimeMs < minMtime) continue;
      const dotIdx = name.indexOf(".");
      const key = dotIdx > 0 ? name.slice(0, dotIdx) : name;
      const prev = bestByHash.get(key);
      if (
        !prev ||
        stat.mtimeMs > prev.mtimeMs ||
        (stat.mtimeMs === prev.mtimeMs && stat.size > prev.size)
      ) {
        bestByHash.set(key, { size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  } catch {
    return { hasIncompleteBlobs: false, incompleteDiskBytes: 0 };
  }

  let incompleteDiskBytes = 0;
  for (const entry of bestByHash.values()) {
    incompleteDiskBytes += entry.size;
  }
  return {
    hasIncompleteBlobs: hasAnyIncomplete,
    incompleteDiskBytes,
  };
}

export function readXetDownloadedBytes(opts?: {
  hfHome?: string;
  sinceMs?: number;
}): number {
  const logsDir = path.join(resolveHfHome(opts?.hfHome), "xet", "logs");
  const minMtime = (opts?.sinceMs ?? 0) - 2000;
  let newestFile: string | null = null;
  let newestMtime = -1;

  try {
    for (const name of fs.readdirSync(logsDir)) {
      if (!name.startsWith("xet_") || !name.endsWith(".log")) continue;
      const full = path.join(logsDir, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (opts?.sinceMs !== undefined && stat.mtimeMs < minMtime) continue;
      if (stat.mtimeMs > newestMtime) {
        newestMtime = stat.mtimeMs;
        newestFile = full;
      }
    }
  } catch {
    return 0;
  }

  if (!newestFile) return 0;

  let fd: number | null = null;
  try {
    const stat = fs.statSync(newestFile);
    const readLen = Math.min(stat.size, XET_TAIL_BYTES);
    if (readLen <= 0) return 0;
    const offset = Math.max(0, stat.size - readLen);
    const buf = Buffer.alloc(readLen);
    fd = fs.openSync(newestFile, "r");
    fs.readSync(fd, buf, 0, readLen, offset);
    const tail = buf.toString("utf8");
    let lastValue = 0;
    XET_OBSERVED_BYTES_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = XET_OBSERVED_BYTES_RE.exec(tail)) !== null) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        lastValue = parsed;
      }
    }
    return lastValue;
  } catch {
    return 0;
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

export function inspectLocalHfModel(
  modelId: string,
  opts?: {
    hfHome?: string;
    fallbackTotalBytes?: number | null;
    sinceMs?: number;
  },
): LocalHfModelInfo {
  const trimmed = modelId.trim();
  const fallbackTotalBytes = opts?.fallbackTotalBytes ?? null;

  if (!trimmed) {
    return {
      status: "remote",
      isComplete: false,
      snapshotDir: null,
      completedWeightBytes: 0,
      downloadedBytes: 0,
      totalBytes: fallbackTotalBytes,
      completedWeightFiles: 0,
      expectedWeightFiles: 0,
    };
  }

  // Handle local directory model paths.
  try {
    if (fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory()) {
      const hasConfig = safeStatSize(path.join(trimmed, "config.json")) !== null;
      const weightFiles = fs
        .readdirSync(trimmed)
        .filter((f) => WEIGHT_FILE_RE.test(f))
        .map((f) => safeStatSize(path.join(trimmed, f)))
        .filter((s): s is number => s !== null && s > 0);
      if (hasConfig && weightFiles.length > 0) {
        const total = weightFiles.reduce((a, b) => a + b, 0);
        return {
          status: "available",
          isComplete: true,
          snapshotDir: trimmed,
          completedWeightBytes: total,
          downloadedBytes: total,
          totalBytes: total,
          completedWeightFiles: weightFiles.length,
          expectedWeightFiles: weightFiles.length,
        };
      }
    }
  } catch {
    // Not a readable local directory; continue as HF repo ID.
  }

  const hubDir = resolveHfHubDir(opts?.hfHome);
  const repoDir = path.join(hubDir, `models--${trimmed.replace(/\//g, "--")}`);
  if (!fs.existsSync(repoDir)) {
    return {
      status: "remote",
      isComplete: false,
      snapshotDir: null,
      completedWeightBytes: 0,
      downloadedBytes: 0,
      totalBytes: fallbackTotalBytes,
      completedWeightFiles: 0,
      expectedWeightFiles: 0,
    };
  }

  const snapshotDir = resolveSnapshotDir(repoDir);
  const { hasIncompleteBlobs, incompleteDiskBytes } = inspectIncompleteBlobs(
    repoDir,
    opts?.sinceMs,
  );

  if (!snapshotDir) {
    if (hasIncompleteBlobs || incompleteDiskBytes > 0) {
      return {
        status: "partial",
        isComplete: false,
        snapshotDir: null,
        completedWeightBytes: 0,
        downloadedBytes: incompleteDiskBytes,
        totalBytes: fallbackTotalBytes,
        completedWeightFiles: 0,
        expectedWeightFiles: 0,
      };
    }
    return {
      status: "remote",
      isComplete: false,
      snapshotDir: null,
      completedWeightBytes: 0,
      downloadedBytes: 0,
      totalBytes: fallbackTotalBytes,
      completedWeightFiles: 0,
      expectedWeightFiles: 0,
    };
  }

  const hasConfig = safeStatSize(path.join(snapshotDir, "config.json")) !== null;
  const indexPath = path.join(snapshotDir, "model.safetensors.index.json");
  let indexData: {
    metadata?: { total_size?: unknown };
    weight_map?: Record<string, unknown>;
  } | null = null;
  if (safeStatSize(indexPath) !== null) {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8")) as {
        metadata?: { total_size?: unknown };
        weight_map?: Record<string, unknown>;
      };
      if (parsed && parsed.weight_map && typeof parsed.weight_map === "object") {
        indexData = parsed;
      }
    } catch {
      indexData = null;
    }
  }

  if (indexData && indexData.weight_map) {
    const uniqueWeightFiles = Array.from(
      new Set(
        Object.values(indexData.weight_map).filter(
          (v): v is string => typeof v === "string" && v.length > 0,
        ),
      ),
    );
    const totalSizeMeta = indexData.metadata?.total_size;
    const totalBytes =
      typeof totalSizeMeta === "number" && totalSizeMeta > 0
        ? totalSizeMeta
        : fallbackTotalBytes;

    let completedWeightFiles = 0;
    let completedWeightBytes = 0;
    for (const file of uniqueWeightFiles) {
      const size = safeStatSize(path.join(snapshotDir, file));
      if (size !== null && size > 0) {
        completedWeightFiles += 1;
        completedWeightBytes += size;
      }
    }

    const isComplete =
      hasConfig &&
      uniqueWeightFiles.length > 0 &&
      completedWeightFiles === uniqueWeightFiles.length;
    const downloadedBytes = isComplete
      ? (totalBytes ?? completedWeightBytes)
      : completedWeightBytes + incompleteDiskBytes;

    return {
      status: isComplete ? "available" : "partial",
      isComplete,
      snapshotDir,
      completedWeightBytes,
      downloadedBytes,
      totalBytes,
      completedWeightFiles,
      expectedWeightFiles: uniqueWeightFiles.length,
    };
  }

  // Case B: no valid model.safetensors.index.json
  let weightSizes: number[] = [];
  try {
    weightSizes = fs
      .readdirSync(snapshotDir)
      .filter((f) => WEIGHT_FILE_RE.test(f))
      .map((f) => safeStatSize(path.join(snapshotDir, f)))
      .filter((s): s is number => s !== null && s > 0);
  } catch {
    weightSizes = [];
  }

  const completedWeightBytes = weightSizes.reduce((a, b) => a + b, 0);
  const isComplete = hasConfig && weightSizes.length > 0 && !hasIncompleteBlobs;
  const totalBytes = isComplete ? completedWeightBytes : fallbackTotalBytes;
  const downloadedBytes = completedWeightBytes + incompleteDiskBytes;

  return {
    status: isComplete ? "available" : "partial",
    isComplete,
    snapshotDir,
    completedWeightBytes,
    downloadedBytes,
    totalBytes,
    completedWeightFiles: weightSizes.length,
    expectedWeightFiles: weightSizes.length,
  };
}

export function discoverLocalCachedMlxModels(opts?: {
  hfHome?: string;
  extraRepoIds?: readonly string[];
}): string[] {
  const hubDir = resolveHfHubDir(opts?.hfHome);
  const extraSet = new Set(opts?.extraRepoIds ?? []);
  try {
    return fs
      .readdirSync(hubDir)
      .filter((name) => name.startsWith("models--"))
      .map((name) => ({
        name,
        id: name.slice("models--".length).replace("--", "/"),
      }))
      .filter(
        ({ name, id }) =>
          Boolean(id) &&
          (name.startsWith("models--mlx-community--") || extraSet.has(id)) &&
          inspectLocalHfModel(id, opts).isComplete,
      )
      .map(({ id }) => id)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}
