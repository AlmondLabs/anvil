import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import type { SyncConflict } from "../shared/types.ts";

const DEFAULT_EXCLUDE_RULES = [
  "*",
  "!posts/",
  "!posts/*/",
  "!posts/*/draft.md",
  "!posts/*/context-pack.md",
  "!posts/*/snapshots/",
  "!posts/*/snapshots/*.md",
  "!projects/",
  "!projects/*/",
  "!projects/*/project.yaml",
  "!projects/*/context-pack.md",
  "!projects/*/research/",
  "!projects/*/research/*.md",
  "",
].join("\n");

const SYNC_AUTHOR_NAME = "Anvil";
const SYNC_AUTHOR_EMAIL = "sync@anvil.local";
const DEFAULT_COMMIT_DEBOUNCE_MS = 4_000;
const MAX_GIT_BUFFER = 64 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/i;

export interface DocSyncOptions {
  dataDir: string;
  localMacId?: string;
  gitBin?: string;
  commitDebounceMs?: number;
  onCommitted?: (head: string) => void;
}

export interface ApplyBundleResult {
  status: "cloned" | "merged" | "conflicted" | "unchanged";
  head: string | null;
  conflicts: SyncConflict[];
}

function safeRefSegment(macId: string): string {
  return macId.toLowerCase().replace(/[^a-z0-9._-]/g, "");
}

function conflictsFilePath(dataDir: string): string {
  return path.join(dataDir, "sync-conflicts.json");
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

function parseTitleFromMarkdown(raw: string): string | null {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) return null;
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  try {
    const parsed = YAML.parse(match[1]) as Record<string, unknown> | null;
    if (parsed && typeof parsed.title === "string" && parsed.title.trim()) {
      return parsed.title.trim();
    }
    if (parsed && typeof parsed.name === "string" && parsed.name.trim()) {
      return parsed.name.trim();
    }
  } catch {
    return null;
  }
  return null;
}

function describeConflictPath(
  relPath: string,
  localContent: string,
  remoteContent: string,
): Pick<SyncConflict, "entityKind" | "postId" | "projectId" | "noteId" | "title"> {
  const normalized = relPath.replace(/\\/g, "/");
  const titleFromContent =
    parseTitleFromMarkdown(localContent) ?? parseTitleFromMarkdown(remoteContent);

  const postMatch = normalized.match(/^posts\/([^/]+)\/(draft|context-pack)\.md$/);
  if (postMatch) {
    return {
      entityKind: "post",
      postId: postMatch[1],
      title: titleFromContent ?? postMatch[1],
    };
  }

  const researchMatch = normalized.match(/^projects\/([^/]+)\/research\/([^/]+)\.md$/);
  if (researchMatch) {
    return {
      entityKind: "research",
      projectId: researchMatch[1],
      noteId: researchMatch[2],
      title: titleFromContent ?? researchMatch[2],
    };
  }

  const projectMatch = normalized.match(/^projects\/([^/]+)\/(project\.yaml|context-pack\.md)$/);
  if (projectMatch) {
    return {
      entityKind: "project",
      projectId: projectMatch[1],
      title: titleFromContent ?? projectMatch[1],
    };
  }

  return {
    entityKind: "other",
    title: titleFromContent ?? path.basename(normalized),
  };
}

/**
 * Local Git repository + `git bundle` sync engine for Anvil's plain-text
 * Markdown/YAML workspace files. Tracks ONLY workspace text via a strict
 * default-deny `.git/info/exclude` allowlist so runtime state, secrets,
 * trajectories, SQLite chat DBs, and binary assets are never committed.
 */
export class DocSync {
  private readonly dataDir: string;
  private readonly localMacId: () => string;
  private readonly gitBin: string;
  private readonly commitDebounceMs: number;
  private readonly onCommitted?: (head: string) => void;
  private queue: Promise<unknown> = Promise.resolve();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingMessage = "Update workspace";
  private disposed = false;

  constructor(options: DocSyncOptions) {
    this.dataDir = path.resolve(options.dataDir);
    const fixedId = options.localMacId;
    this.localMacId = () => (fixedId ?? "").toLowerCase();
    this.gitBin = options.gitBin ?? "git";
    this.commitDebounceMs = options.commitDebounceMs ?? DEFAULT_COMMIT_DEBOUNCE_MS;
    this.onCommitted = options.onCommitted;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private execGit(args: string[]): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      execFile(
        this.gitBin,
        args,
        {
          cwd: this.dataDir,
          maxBuffer: MAX_GIT_BUFFER,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
          },
        },
        (err, stdout, stderr) => {
          if (err) {
            const detail = `${stderr}\n${stdout}`.trim();
            reject(new Error(detail || err.message));
            return;
          }
          resolve({ stdout, stderr });
        },
      );
    });
  }

  private ensureRepoUnlocked(): Promise<void> {
    return (async () => {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const gitDir = path.join(this.dataDir, ".git");
      if (!fs.existsSync(gitDir)) {
        try {
          await this.execGit(["init", "--quiet", "-b", "main"]);
        } catch {
          await this.execGit(["init", "--quiet"]);
          await this.execGit(["symbolic-ref", "HEAD", "refs/heads/main"]).catch(
            () => undefined,
          );
        }
      }
      const infoDir = path.join(gitDir, "info");
      fs.mkdirSync(infoDir, { recursive: true });
      const excludePath = path.join(infoDir, "exclude");
      const currentExclude = fs.existsSync(excludePath)
        ? fs.readFileSync(excludePath, "utf8")
        : "";
      if (currentExclude !== DEFAULT_EXCLUDE_RULES) {
        fs.writeFileSync(excludePath, DEFAULT_EXCLUDE_RULES, "utf8");
      }
      await this.execGit(["config", "core.autocrlf", "false"]).catch(() => {});
      await this.execGit(["config", "user.name", SYNC_AUTHOR_NAME]).catch(() => {});
      await this.execGit(["config", "user.email", SYNC_AUTHOR_EMAIL]).catch(() => {});
    })();
  }

  ensureRepo(): Promise<void> {
    return this.serial(() => this.ensureRepoUnlocked());
  }

  private async headUnlocked(): Promise<string | null> {
    if (!fs.existsSync(path.join(this.dataDir, ".git"))) return null;
    try {
      const { stdout } = await this.execGit(["rev-parse", "HEAD"]);
      const sha = stdout.trim();
      return SHA_RE.test(sha) ? sha : null;
    } catch {
      return null;
    }
  }

  head(): Promise<string | null> {
    return this.serial(() => this.headUnlocked());
  }

  knownRefs(): Promise<string[]> {
    return this.serial(async () => {
      if (!fs.existsSync(path.join(this.dataDir, ".git"))) return [];
      const shas = new Set<string>();
      const head = await this.headUnlocked();
      if (head) shas.add(head);
      try {
        const { stdout } = await this.execGit([
          "for-each-ref",
          "--format=%(objectname)",
          "refs/peers/",
        ]);
        for (const line of stdout.split(/\r?\n/)) {
          const sha = line.trim();
          if (SHA_RE.test(sha)) shas.add(sha);
        }
      } catch {
        // Ignore if no peer refs exist yet.
      }
      return Array.from(shas);
    });
  }

  markDirty(message = "Update workspace"): void {
    if (this.disposed) return;
    this.pendingMessage = message;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const msg = this.pendingMessage;
      this.pendingMessage = "Update workspace";
      void this.flushCommit(msg).catch(() => {});
    }, this.commitDebounceMs);
    this.debounceTimer.unref?.();
  }

  private async commitUnlocked(message: string): Promise<{
    head: string | null;
    committed: boolean;
  }> {
    await this.ensureRepoUnlocked();
    await this.execGit(["add", "-A"]);
    const { stdout: statusOut } = await this.execGit(["status", "--porcelain"]);
    if (!statusOut.trim()) {
      return { head: await this.headUnlocked(), committed: false };
    }
    await this.execGit([
      "-c",
      `user.name=${SYNC_AUTHOR_NAME}`,
      "-c",
      `user.email=${SYNC_AUTHOR_EMAIL}`,
      "commit",
      "--quiet",
      "-m",
      message,
    ]);
    const head = await this.headUnlocked();
    return { head, committed: Boolean(head) };
  }

  async flushCommit(message = "Update workspace"): Promise<string | null> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const result = await this.serial(() => this.commitUnlocked(message));
    if (result.committed && result.head) {
      this.onCommitted?.(result.head);
    }
    return result.head;
  }

  createBundle(
    haveShas: string[],
  ): Promise<{ head: string | null; bundle: string | null }> {
    return this.serial(async () => {
      const { head } = await this.commitUnlocked("Local edits before sync");
      if (!head) return { head: null, bundle: null };

      const known: string[] = [];
      for (const raw of haveShas) {
        if (!SHA_RE.test(raw)) continue;
        try {
          await this.execGit(["cat-file", "-e", `${raw}^{commit}`]);
          known.push(raw);
        } catch {
          // Peer knows a commit we don't have; skip.
        }
      }
      if (known.includes(head)) {
        return { head, bundle: null };
      }

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-bundle-"));
      try {
        const bundleFile = path.join(tmpDir, "docs.bundle");
        await this.execGit([
          "bundle",
          "create",
          "--quiet",
          bundleFile,
          "HEAD",
          ...known.map((sha) => `^${sha}`),
        ]);
        const data = fs.readFileSync(bundleFile);
        return { head, bundle: data.toString("base64") };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  }

  applyBundle(
    bundleBase64: string,
    opts: { fromMacId: string; fromMacName: string; localMacId?: string },
  ): Promise<ApplyBundleResult> {
    return this.serial(async () => {
      await this.commitUnlocked("Local edits before sync");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-bundle-"));
      const bundleFile = path.join(tmpDir, "docs.bundle");
      const peerRef = `refs/peers/${safeRefSegment(opts.fromMacId) || "peer"}`;
      try {
        fs.writeFileSync(bundleFile, Buffer.from(bundleBase64, "base64"));
        await this.execGit([
          "fetch",
          "--quiet",
          bundleFile,
          `HEAD:${peerRef}`,
          "--force",
        ]);
        const before = await this.headUnlocked();
        if (!before) {
          await this.execGit(["checkout", "--quiet", "-B", "main", peerRef]);
          const head = await this.headUnlocked();
          return { status: "cloned", head, conflicts: [] };
        }
        try {
          await this.execGit([
            "-c",
            `user.name=${SYNC_AUTHOR_NAME}`,
            "-c",
            `user.email=${SYNC_AUTHOR_EMAIL}`,
            "merge",
            "--quiet",
            "--no-edit",
            "--allow-unrelated-histories",
            peerRef,
          ]);
          const after = await this.headUnlocked();
          return {
            status: after === before ? "unchanged" : "merged",
            head: after,
            conflicts: [],
          };
        } catch (err) {
          const merging = await this.execGit([
            "rev-parse",
            "-q",
            "--verify",
            "MERGE_HEAD",
          ]).then(
            () => true,
            () => false,
          );
          if (!merging) throw err;
          const conflicts = await this.settleConflicts(opts);
          const after = await this.headUnlocked();
          return { status: "conflicted", head: after, conflicts };
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  }

  private async settleConflicts(opts: {
    fromMacId: string;
    fromMacName: string;
    localMacId?: string;
  }): Promise<SyncConflict[]> {
    const { stdout } = await this.execGit([
      "diff",
      "--name-only",
      "--diff-filter=U",
    ]);
    const unmerged = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const readStage = async (stage: 2 | 3, relPath: string): Promise<string | null> => {
      try {
        return (await this.execGit(["show", `:${stage}:${relPath}`])).stdout;
      } catch {
        return null;
      }
    };

    // Deterministic tie-breaker prevents criss-cross merge ping-pong when two
    // Macs resolve the same conflict simultaneously: the smaller macId wins
    // the canonical Git tree on both Macs while the UI conflict lets either
    // side switch cleanly.
    const selfId = (opts.localMacId ?? this.localMacId()).toLowerCase();
    const peerId = opts.fromMacId.toLowerCase();
    const keepOursAsCanonical =
      !selfId || selfId.localeCompare(peerId) <= 0;

    const recorded: SyncConflict[] = [];
    const existing = this.listConflicts();
    const createdAt = new Date().toISOString();

    for (const relPath of unmerged) {
      const ours = await readStage(2, relPath);
      const theirs = await readStage(3, relPath);
      const targetPath = path.resolve(this.dataDir, relPath);
      if (!targetPath.startsWith(`${this.dataDir}${path.sep}`)) continue;

      if (ours === null && theirs === null) {
        await this.execGit(["rm", "--quiet", "--force", "--", relPath]).catch(
          () => {},
        );
        continue;
      }

      const canonical = keepOursAsCanonical
        ? (ours ?? theirs)
        : (theirs ?? ours);
      if (canonical === null) {
        await this.execGit(["rm", "--quiet", "--force", "--", relPath]).catch(
          () => {},
        );
      } else {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, canonical, "utf8");
        await this.execGit(["add", "--", relPath]);
      }

      if (ours !== null && theirs !== null && ours !== theirs) {
        const meta = describeConflictPath(relPath, ours, theirs);
        recorded.push({
          id: randomUUID(),
          path: relPath,
          ...meta,
          fromMacId: opts.fromMacId,
          fromMacName: opts.fromMacName,
          createdAt,
          localContent: ours,
          remoteContent: theirs,
        });
      }
    }

    if (recorded.length > 0) {
      writeJsonAtomic(conflictsFilePath(this.dataDir), [...recorded, ...existing]);
    }

    await this.execGit([
      "-c",
      `user.name=${SYNC_AUTHOR_NAME}`,
      "-c",
      `user.email=${SYNC_AUTHOR_EMAIL}`,
      "commit",
      "--quiet",
      "--no-edit",
    ]);

    return recorded;
  }

  listConflicts(): SyncConflict[] {
    const filePath = conflictsFilePath(this.dataDir);
    if (!fs.existsSync(filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      return Array.isArray(parsed) ? (parsed as SyncConflict[]) : [];
    } catch {
      return [];
    }
  }

  resolveConflict(
    id: string,
    resolution: "keep_local" | "use_remote",
  ): SyncConflict | null {
    const current = this.listConflicts();
    const target = current.find((c) => c.id === id);
    if (!target) return null;

    const absPath = path.resolve(this.dataDir, target.path);
    if (!absPath.startsWith(`${this.dataDir}${path.sep}`)) {
      throw new Error(`Invalid conflict path: ${target.path}`);
    }
    const desiredContent =
      resolution === "use_remote" ? target.remoteContent : target.localContent;
    const currentContent = fs.existsSync(absPath)
      ? fs.readFileSync(absPath, "utf8")
      : null;
    if (currentContent !== desiredContent) {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, desiredContent, "utf8");
      this.markDirty(`Resolve sync conflict: ${target.path}`);
    }

    const next = current.filter((c) => c.id !== id);
    writeJsonAtomic(conflictsFilePath(this.dataDir), next);
    return target;
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }
}
