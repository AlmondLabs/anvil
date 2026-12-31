import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";
import {
  buildCombinedResearchText,
  deterministicDistill,
  extractManualContextPackText,
  upsertProjectResearchDigest,
} from "./context-pack.ts";
import {
  INBOX_PROJECT_ID,
  type AppliedResearchWrite,
  type ChatAttachment,
  type ChatAttachmentInput,
  type ChatMessage,
  type ChatThreadBundle,
  type ChatThreadMeta,
  type ChatToolTrace,
  type PinnedSource,
  type PostBundle,
  type PostMeta,
  type ProjectBundle,
  type ProjectMeta,
  type ProposedEdit,
  type ProposedPostCreation,
  type ProposedResearchUpdate,
  type ProposedToolCall,
  type ResearchNote,
  type ResearchNoteMeta,
  type ResearchUpdateAction,
  type SnapshotMeta,
  type TabTelemetryStats,
  type TrajectoryEventInput,
  type TrajectoryLogEntry,
  type TrajectorySettleEntry,
  type TrajectorySettleInput,
  type VoiceProfile,
  type WorkspaceSettings,
} from "../shared/types.ts";

export function defaultDataDir(): string {
  return process.env.ANVIL_DATA_DIR || path.join(os.homedir(), ".anvil");
}

function postsRoot(dataDir: string): string {
  return path.join(dataDir, "posts");
}

function projectsRoot(dataDir: string): string {
  return path.join(dataDir, "projects");
}

function trajectoriesRoot(dataDir: string): string {
  return path.join(dataDir, "trajectories");
}

function settingsPath(dataDir: string): string {
  return path.join(dataDir, "settings.json");
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base || "untitled";
}

function safeId(input: string): string {
  return path.basename(input).replace(/[^a-zA-Z0-9._-]/g, "");
}

function resolvePostDir(dataDir: string, postId: string): string {
  const root = path.resolve(postsRoot(dataDir));
  const dir = path.resolve(root, safeId(postId));
  if (!dir.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Invalid post id: ${postId}`);
  }
  return dir;
}

function resolveProjectDir(dataDir: string, projectId: string): string {
  const root = path.resolve(projectsRoot(dataDir));
  const dir = path.resolve(root, safeId(projectId));
  if (!dir.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Invalid project id: ${projectId}`);
  }
  return dir;
}

function resolveResearchPath(
  dataDir: string,
  projectId: string,
  noteId: string,
): string {
  const researchDir = path.resolve(resolveProjectDir(dataDir, projectId), "research");
  const filePath = path.resolve(researchDir, `${safeId(noteId)}.md`);
  if (!filePath.startsWith(`${researchDir}${path.sep}`)) {
    throw new Error(`Invalid research note id: ${noteId}`);
  }
  return filePath;
}

function resolveProjectChatsRoot(dataDir: string, projectId: string): string {
  return path.resolve(resolveProjectDir(dataDir, projectId), "chats");
}

export function resolveProjectChatDir(
  dataDir: string,
  projectId: string,
  threadId: string,
): string {
  const chatsRoot = resolveProjectChatsRoot(dataDir, projectId);
  const cleaned = safeId(threadId);
  if (!cleaned) {
    throw new Error(`Invalid chat thread id: ${threadId}`);
  }
  const dir = path.resolve(chatsRoot, cleaned);
  if (!dir.startsWith(`${chatsRoot}${path.sep}`)) {
    throw new Error(`Invalid chat thread id: ${threadId}`);
  }
  return dir;
}

function resolveChatAttachmentPath(
  dataDir: string,
  projectId: string,
  threadId: string,
  storedFilename: string,
): string {
  const attachmentsRoot = path.resolve(
    resolveProjectChatDir(dataDir, projectId, threadId),
    "attachments",
  );
  const cleaned = safeId(storedFilename);
  if (!cleaned) {
    throw new Error(`Invalid attachment filename: ${storedFilename}`);
  }
  const filePath = path.resolve(attachmentsRoot, cleaned);
  if (!filePath.startsWith(`${attachmentsRoot}${path.sep}`)) {
    throw new Error(`Invalid attachment filename: ${storedFilename}`);
  }
  return filePath;
}

export function projectChatSqlitePath(
  dataDir: string,
  projectId: string,
  threadId: string,
): string {
  return path.join(
    resolveProjectChatDir(dataDir, projectId, threadId),
    "pi-durable.sqlite",
  );
}

function parseNoteFrontmatter(raw: string): { meta: Partial<ResearchNoteMeta>; body: string } {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) {
    return { meta: {}, body: raw };
  }
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n){0,2}([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw };
  try {
    const parsed = YAML.parse(match[1]) as Partial<ResearchNoteMeta> | null;
    return {
      meta: parsed && typeof parsed === "object" ? parsed : {},
      body: match[2] ?? "",
    };
  } catch {
    return { meta: {}, body: raw };
  }
}

function serializeResearchNote(meta: ResearchNoteMeta, markdown: string): string {
  const cleanMeta: Record<string, unknown> = {
    id: meta.id,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
  if (meta.source) cleanMeta.source = meta.source;
  const frontmatter = YAML.stringify(cleanMeta).trimEnd();
  return `---\n${frontmatter}\n---\n\n${markdown}`;
}

function readProjectMetaFile(projectDir: string): ProjectMeta | null {
  const metaPath = path.join(projectDir, "project.yaml");
  if (!fs.existsSync(metaPath)) return null;
  try {
    const parsed = YAML.parse(fs.readFileSync(metaPath, "utf8")) as Partial<ProjectMeta> | null;
    const now = new Date().toISOString();
    const id = parsed?.id || path.basename(projectDir);
    const isDefault = Boolean(parsed?.isDefault) || id === INBOX_PROJECT_ID;
    return {
      id,
      slug: parsed?.slug || path.basename(projectDir),
      name: parsed?.name || (id === INBOX_PROJECT_ID ? "Inbox" : path.basename(projectDir)),
      ...(parsed?.description ? { description: parsed.description } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      createdAt: parsed?.createdAt || now,
      updatedAt: parsed?.updatedAt || now,
      pinnedSources: Array.isArray(parsed?.pinnedSources) ? parsed.pinnedSources : [],
    };
  } catch {
    return null;
  }
}

function writeProjectMetaFile(projectDir: string, meta: ProjectMeta): void {
  ensureDir(projectDir);
  fs.writeFileSync(
    path.join(projectDir, "project.yaml"),
    `${YAML.stringify(meta).trimEnd()}\n`,
    "utf8",
  );
}

function parseFrontmatter(raw: string): { meta: Partial<PostMeta>; body: string } {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) {
    return { meta: {}, body: raw };
  }
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n){0,2}([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw };
  try {
    const parsed = YAML.parse(match[1]) as Partial<PostMeta> | null;
    return {
      meta: parsed && typeof parsed === "object" ? parsed : {},
      body: match[2] ?? "",
    };
  } catch {
    return { meta: {}, body: raw };
  }
}

function serializeDraft(
  meta: PostMeta,
  markdown: string,
  extraFrontmatter?: Record<string, unknown>,
): string {
  const cleanMeta: Record<string, unknown> = {
    id: meta.id,
    slug: meta.slug,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    pinnedSources: meta.pinnedSources,
    ...extraFrontmatter,
  };
  if (meta.projectId) cleanMeta.projectId = meta.projectId;
  const frontmatter = YAML.stringify(cleanMeta).trimEnd();
  return `---\n${frontmatter}\n---\n\n${markdown}`;
}

export function readChatMessages(chatPath: string): ChatMessage[] {
  if (!fs.existsSync(chatPath)) return [];
  const raw = fs.readFileSync(chatPath, "utf8");
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const messages: ChatMessage[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as ChatMessage;
      if (parsed && typeof parsed.content === "string") {
        messages.push(parsed);
      }
    } catch {
      // Skip malformed trailing line
    }
  }
  return messages;
}

function parseSnapshotFrontmatter(raw: string): {
  meta: Partial<PostMeta> & {
    snapshotName?: string;
    snapshotCreatedAt?: string;
  };
  body: string;
} {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) {
    return { meta: {}, body: raw };
  }
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n){0,2}([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw };
  try {
    const parsed = YAML.parse(match[1]) as Record<string, unknown> | null;
    return {
      meta: parsed && typeof parsed === "object" ? parsed : {},
      body: match[2] ?? "",
    };
  } catch {
    return { meta: {}, body: raw };
  }
}

function readSnapshotsIndex(snapshotsDir: string): SnapshotMeta[] {
  const byId = new Map<string, SnapshotMeta>();
  const indexPath = path.join(snapshotsDir, "index.json");
  if (fs.existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8")) as SnapshotMeta[];
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.id === "string" && item.id) {
            byId.set(item.id, item);
          }
        }
      }
    } catch {
      // Ignore corrupt index.json and rely on snapshot files on disk.
    }
  }

  if (fs.existsSync(snapshotsDir)) {
    try {
      for (const entry of fs.readdirSync(snapshotsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const id = path.basename(entry.name, ".md");
        const fullPath = path.join(snapshotsDir, entry.name);
        const { meta } = parseSnapshotFrontmatter(fs.readFileSync(fullPath, "utf8"));
        const existing = byId.get(id);
        const stampMatch = id.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-(.+)$/);
        const fallbackIso = stampMatch
          ? `${stampMatch[1]}T${stampMatch[2]}:${stampMatch[3]}:${stampMatch[4]}.${stampMatch[5]}Z`
          : undefined;
        const fallbackName = stampMatch
          ? stampMatch[6].replace(/-/g, " ")
          : meta.title || id;
        const createdAt =
          (typeof meta.snapshotCreatedAt === "string" && meta.snapshotCreatedAt) ||
          existing?.createdAt ||
          fallbackIso ||
          (typeof meta.updatedAt === "string" && meta.updatedAt) ||
          new Date(0).toISOString();
        const name =
          (typeof meta.snapshotName === "string" && meta.snapshotName.trim()) ||
          existing?.name ||
          fallbackName ||
          "Checkpoint";
        byId.set(id, { id, name, createdAt });
      }
    } catch {
      // Keep whatever was read from index.json.
    }
  }

  return Array.from(byId.values()).sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
}

function writeSnapshotsIndex(snapshotsDir: string, list: SnapshotMeta[]): void {
  ensureDir(snapshotsDir);
  fs.writeFileSync(
    path.join(snapshotsDir, "index.json"),
    `${JSON.stringify(list, null, 2)}\n`,
    "utf8",
  );
}

export function listPosts(dataDir: string): PostMeta[] {
  const root = postsRoot(dataDir);
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const posts: PostMeta[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const draftPath = path.join(root, entry.name, "draft.md");
    if (!fs.existsSync(draftPath)) continue;
    const { meta } = parseFrontmatter(fs.readFileSync(draftPath, "utf8"));
    const now = new Date().toISOString();
    posts.push({
      id: meta.id || entry.name,
      slug: meta.slug || entry.name,
      title: meta.title || entry.name,
      ...(typeof meta.projectId === "string" && meta.projectId.trim()
        ? { projectId: meta.projectId.trim() }
        : {}),
      createdAt: meta.createdAt || now,
      updatedAt: meta.updatedAt || now,
      pinnedSources: Array.isArray(meta.pinnedSources) ? meta.pinnedSources : [],
    });
  }
  posts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return posts;
}

export function listPostsWithBodies(
  dataDir: string,
): Array<{ meta: PostMeta; markdown: string }> {
  const root = postsRoot(dataDir);
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const posts: Array<{ meta: PostMeta; markdown: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const draftPath = path.join(root, entry.name, "draft.md");
    if (!fs.existsSync(draftPath)) continue;
    const { meta, body } = parseFrontmatter(fs.readFileSync(draftPath, "utf8"));
    const now = new Date().toISOString();
    posts.push({
      meta: {
        id: meta.id || entry.name,
        slug: meta.slug || entry.name,
        title: meta.title || entry.name,
        ...(typeof meta.projectId === "string" && meta.projectId.trim()
          ? { projectId: meta.projectId.trim() }
          : {}),
        createdAt: meta.createdAt || now,
        updatedAt: meta.updatedAt || now,
        pinnedSources: Array.isArray(meta.pinnedSources) ? meta.pinnedSources : [],
      },
      markdown: body,
    });
  }
  posts.sort((a, b) => b.meta.updatedAt.localeCompare(a.meta.updatedAt));
  return posts;
}

export function createPost(
  dataDir: string,
  input: {
    title: string;
    projectId?: string;
    markdown?: string;
    contextPack?: string;
  },
): PostBundle {
  const root = postsRoot(dataDir);
  ensureDir(root);
  const baseSlug = slugify(input.title);
  let slug = baseSlug;
  let counter = 2;
  while (fs.existsSync(path.join(root, slug))) {
    slug = `${baseSlug}-${counter}`;
    counter += 1;
  }
  const now = new Date().toISOString();
  const projectId = input.projectId?.trim() || INBOX_PROJECT_ID;
  if (projectId === INBOX_PROJECT_ID) {
    ensureInboxProject(dataDir);
  }
  const meta: PostMeta = {
    id: slug,
    slug,
    title: input.title.trim() || "Untitled post",
    projectId,
    createdAt: now,
    updatedAt: now,
    pinnedSources: [],
  };
  const postDir = path.join(root, slug);
  ensureDir(postDir);
  ensureDir(path.join(postDir, "assets"));
  ensureDir(path.join(postDir, "snapshots"));
  const markdown = input.markdown ?? "";
  const contextPack = input.contextPack ?? "";
  fs.writeFileSync(path.join(postDir, "draft.md"), serializeDraft(meta, markdown), "utf8");
  fs.writeFileSync(path.join(postDir, "context-pack.md"), contextPack, "utf8");
  return {
    meta,
    markdown,
    contextPack,
    chatMessages: [],
    snapshots: [],
  };
}

export function getPost(dataDir: string, postId: string): PostBundle | null {
  const postDir = resolvePostDir(dataDir, postId);
  const draftPath = path.join(postDir, "draft.md");
  if (!fs.existsSync(draftPath)) return null;
  const { meta, body } = parseFrontmatter(fs.readFileSync(draftPath, "utf8"));
  const now = new Date().toISOString();
  const normalizedMeta: PostMeta = {
    id: meta.id || path.basename(postDir),
    slug: meta.slug || path.basename(postDir),
    title: meta.title || path.basename(postDir),
    ...(typeof meta.projectId === "string" && meta.projectId.trim()
      ? { projectId: meta.projectId.trim() }
      : {}),
    createdAt: meta.createdAt || now,
    updatedAt: meta.updatedAt || now,
    pinnedSources: Array.isArray(meta.pinnedSources) ? meta.pinnedSources : [],
  };
  const contextPackPath = path.join(postDir, "context-pack.md");
  const contextPack = fs.existsSync(contextPackPath)
    ? fs.readFileSync(contextPackPath, "utf8")
    : "";
  const chatMessages = readChatMessages(path.join(postDir, "chat.jsonl"));
  const snapshots = readSnapshotsIndex(path.join(postDir, "snapshots"));
  return {
    meta: normalizedMeta,
    markdown: body,
    contextPack,
    chatMessages,
    snapshots,
  };
}

export function savePostDraft(
  dataDir: string,
  postId: string,
  update: {
    title?: string;
    projectId?: string | null;
    markdown?: string;
    pinnedSources?: PostMeta["pinnedSources"];
  },
): PostBundle {
  const existing = getPost(dataDir, postId);
  if (!existing) throw new Error(`Post not found: ${postId}`);
  const nextProjectId =
    update.projectId === null
      ? INBOX_PROJECT_ID
      : update.projectId !== undefined
        ? update.projectId.trim() || INBOX_PROJECT_ID
        : existing.meta.projectId;
  if (nextProjectId === INBOX_PROJECT_ID) {
    ensureInboxProject(dataDir);
  }
  const nextMeta: PostMeta = {
    ...existing.meta,
    title: update.title !== undefined ? update.title : existing.meta.title,
    ...(nextProjectId ? { projectId: nextProjectId } : {}),
    pinnedSources:
      update.pinnedSources !== undefined
        ? update.pinnedSources
        : existing.meta.pinnedSources,
    updatedAt: new Date().toISOString(),
  };
  if (!nextProjectId) {
    delete nextMeta.projectId;
  }
  const nextMarkdown = update.markdown !== undefined ? update.markdown : existing.markdown;
  const postDir = resolvePostDir(dataDir, postId);
  fs.writeFileSync(
    path.join(postDir, "draft.md"),
    serializeDraft(nextMeta, nextMarkdown),
    "utf8",
  );
  return {
    ...existing,
    meta: nextMeta,
    markdown: nextMarkdown,
  };
}

export function saveContextPack(
  dataDir: string,
  postId: string,
  contextPack: string,
): PostBundle {
  const existing = getPost(dataDir, postId);
  if (!existing) throw new Error(`Post not found: ${postId}`);
  const postDir = resolvePostDir(dataDir, postId);
  fs.writeFileSync(path.join(postDir, "context-pack.md"), contextPack, "utf8");
  const updated = savePostDraft(dataDir, postId, {});
  return { ...updated, contextPack };
}

export function deletePost(dataDir: string, postId: string): boolean {
  const postDir = resolvePostDir(dataDir, postId);
  if (!fs.existsSync(postDir)) return false;
  fs.rmSync(postDir, { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------------------
// Projects (1-level folders) & Research Notes
// ---------------------------------------------------------------------------

export function listProjects(dataDir: string): ProjectMeta[] {
  const root = projectsRoot(dataDir);
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const projects: ProjectMeta[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const meta = readProjectMetaFile(path.join(root, entry.name));
    if (meta) projects.push(meta);
  }
  projects.sort((a, b) => {
    const aDef = a.isDefault || a.id === INBOX_PROJECT_ID;
    const bDef = b.isDefault || b.id === INBOX_PROJECT_ID;
    if (aDef !== bDef) return aDef ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  return projects;
}

export function ensureInboxProject(dataDir: string): ProjectBundle {
  const existing = getProject(dataDir, INBOX_PROJECT_ID);
  if (existing) {
    const projectDir = resolveProjectDir(dataDir, INBOX_PROJECT_ID);
    ensureDir(path.join(projectDir, "research"));
    ensureDir(path.join(projectDir, "assets"));
    if (!existing.meta.isDefault) {
      const nextMeta: ProjectMeta = { ...existing.meta, isDefault: true };
      writeProjectMetaFile(projectDir, nextMeta);
      return { ...existing, meta: nextMeta };
    }
    return existing;
  }
  const projectDir = path.join(projectsRoot(dataDir), INBOX_PROJECT_ID);
  ensureDir(projectDir);
  ensureDir(path.join(projectDir, "research"));
  ensureDir(path.join(projectDir, "assets"));
  const epoch = "1970-01-01T00:00:00.000Z";
  const meta: ProjectMeta = {
    id: INBOX_PROJECT_ID,
    slug: INBOX_PROJECT_ID,
    name: "Inbox",
    isDefault: true,
    createdAt: epoch,
    updatedAt: epoch,
    pinnedSources: [],
  };
  writeProjectMetaFile(projectDir, meta);
  fs.writeFileSync(path.join(projectDir, "context-pack.md"), "", "utf8");
  return { meta, contextPack: "", researchNotes: [], chatThreads: [] };
}

export function createProject(
  dataDir: string,
  input: { name: string; description?: string; contextPack?: string },
): ProjectBundle {
  const root = projectsRoot(dataDir);
  ensureDir(root);
  const baseSlug = slugify(input.name);
  let slug = baseSlug;
  let counter = 2;
  while (fs.existsSync(path.join(root, slug))) {
    slug = `${baseSlug}-${counter}`;
    counter += 1;
  }
  const now = new Date().toISOString();
  const meta: ProjectMeta = {
    id: slug,
    slug,
    name: input.name.trim() || "Untitled project",
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    createdAt: now,
    updatedAt: now,
    pinnedSources: [],
  };
  const projectDir = path.join(root, slug);
  ensureDir(projectDir);
  ensureDir(path.join(projectDir, "research"));
  ensureDir(path.join(projectDir, "assets"));
  writeProjectMetaFile(projectDir, meta);
  const contextPack = input.contextPack ?? "";
  fs.writeFileSync(path.join(projectDir, "context-pack.md"), contextPack, "utf8");
  return { meta, contextPack, researchNotes: [], chatThreads: [] };
}

export function listResearchNotes(
  dataDir: string,
  projectId: string,
): ResearchNoteMeta[] {
  const researchDir = path.join(resolveProjectDir(dataDir, projectId), "research");
  if (!fs.existsSync(researchDir)) return [];
  const entries = fs.readdirSync(researchDir, { withFileTypes: true });
  const notes: ResearchNoteMeta[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const fullPath = path.join(researchDir, entry.name);
    const { meta } = parseNoteFrontmatter(fs.readFileSync(fullPath, "utf8"));
    const now = new Date().toISOString();
    const id = meta.id || path.basename(entry.name, ".md");
    notes.push({
      id,
      title: meta.title || id,
      createdAt: meta.createdAt || now,
      updatedAt: meta.updatedAt || now,
      ...(meta.source ? { source: meta.source } : {}),
    });
  }
  notes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return notes;
}

export function listResearchNotesFull(
  dataDir: string,
  projectId: string,
): ResearchNote[] {
  const metas = listResearchNotes(dataDir, projectId);
  const notes: ResearchNote[] = [];
  for (const m of metas) {
    const full = getResearchNote(dataDir, projectId, m.id);
    if (full) notes.push(full);
  }
  return notes;
}

export function getProject(
  dataDir: string,
  projectId: string,
): ProjectBundle | null {
  const projectDir = resolveProjectDir(dataDir, projectId);
  const meta = readProjectMetaFile(projectDir);
  if (!meta) return null;
  const contextPackPath = path.join(projectDir, "context-pack.md");
  const contextPack = fs.existsSync(contextPackPath)
    ? fs.readFileSync(contextPackPath, "utf8")
    : "";
  const researchNotes = listResearchNotes(dataDir, projectId);
  const chatThreads = listProjectChatThreads(dataDir, projectId);
  return { meta, contextPack, researchNotes, chatThreads };
}

export function updateProject(
  dataDir: string,
  projectId: string,
  update: { name?: string; description?: string; pinnedSources?: PinnedSource[] },
): ProjectBundle {
  const existing = getProject(dataDir, projectId);
  if (!existing) throw new Error(`Project not found: ${projectId}`);
  const nextMeta: ProjectMeta = {
    ...existing.meta,
    name: update.name !== undefined ? update.name.trim() || existing.meta.name : existing.meta.name,
    description:
      update.description !== undefined
        ? update.description.trim() || undefined
        : existing.meta.description,
    pinnedSources:
      update.pinnedSources !== undefined
        ? update.pinnedSources
        : existing.meta.pinnedSources,
    updatedAt: new Date().toISOString(),
  };
  if (!nextMeta.description) delete nextMeta.description;
  const projectDir = resolveProjectDir(dataDir, projectId);
  writeProjectMetaFile(projectDir, nextMeta);
  return { ...existing, meta: nextMeta };
}

export function saveProjectContextPack(
  dataDir: string,
  projectId: string,
  contextPack: string,
  options?: { touchUpdatedAt?: boolean },
): ProjectBundle {
  const existing = getProject(dataDir, projectId);
  if (!existing) throw new Error(`Project not found: ${projectId}`);
  const projectDir = resolveProjectDir(dataDir, projectId);
  fs.writeFileSync(path.join(projectDir, "context-pack.md"), contextPack, "utf8");
  if (options?.touchUpdatedAt === false) {
    return { ...existing, contextPack };
  }
  const updated = updateProject(dataDir, projectId, {});
  return { ...updated, contextPack };
}

export function deleteProject(dataDir: string, projectId: string): boolean {
  if (safeId(projectId) === INBOX_PROJECT_ID) {
    throw new Error("Cannot delete the default Inbox project");
  }
  const projectDir = resolveProjectDir(dataDir, projectId);
  if (!fs.existsSync(projectDir)) return false;
  ensureInboxProject(dataDir);
  // Move posts to Inbox rather than deleting the writer's drafts.
  for (const post of listPosts(dataDir)) {
    if (post.projectId === projectId) {
      savePostDraft(dataDir, post.id, { projectId: INBOX_PROJECT_ID });
    }
  }
  fs.rmSync(projectDir, { recursive: true, force: true });
  return true;
}

export function migrateProjectWorkspace(dataDir: string): void {
  ensureInboxProject(dataDir);

  // Move any legacy ungrouped posts into Inbox without changing updatedAt order.
  for (const post of listPosts(dataDir)) {
    if (post.projectId) continue;
    const bundle = getPost(dataDir, post.id);
    if (!bundle) continue;
    const nextMeta: PostMeta = { ...bundle.meta, projectId: INBOX_PROJECT_ID };
    const postDir = resolvePostDir(dataDir, post.id);
    fs.writeFileSync(
      path.join(postDir, "draft.md"),
      serializeDraft(nextMeta, bundle.markdown),
      "utf8",
    );
  }

  // Preserve any hand-written legacy Context Pack text as an imported Research note.
  for (const projMeta of listProjects(dataDir)) {
    const bundle = getProject(dataDir, projMeta.id);
    if (!bundle) continue;
    const manualText = extractManualContextPackText(bundle.contextPack);
    if (!manualText) continue;
    createResearchNote(dataDir, projMeta.id, {
      title: "Imported Context",
      markdown: manualText,
      source: "legacy-context-pack",
    });
    const notes = listResearchNotesFull(dataDir, projMeta.id);
    const digest = deterministicDistill(
      bundle.meta.name,
      "project research",
      buildCombinedResearchText(notes),
    );
    saveProjectContextPack(
      dataDir,
      projMeta.id,
      upsertProjectResearchDigest("", digest),
      { touchUpdatedAt: false },
    );
  }

  // Migrate legacy per-post chat.jsonl files into their parent project's Chats list.
  for (const post of listPosts(dataDir)) {
    const postDir = resolvePostDir(dataDir, post.id);
    const legacyChatPath = path.join(postDir, "chat.jsonl");
    if (!fs.existsSync(legacyChatPath)) continue;
    const legacyMessages = readChatMessages(legacyChatPath);
    const targetProjectId =
      post.projectId && getProject(dataDir, post.projectId)
        ? post.projectId
        : INBOX_PROJECT_ID;
    if (legacyMessages.length > 0) {
      const firstUser = legacyMessages.find(
        (m) => m.role === "user" && m.content.trim().length > 0,
      );
      const derivedTitle =
        post.title.trim() ||
        (firstUser ? deriveChatTitleFromMessage(firstUser.content) : "") ||
        "Previous chat";
      const createdAt = legacyMessages[0]?.createdAt || post.createdAt || new Date().toISOString();
      const updatedAt =
        legacyMessages[legacyMessages.length - 1]?.createdAt ||
        post.updatedAt ||
        createdAt;
      const threadBundle = createProjectChatThread(dataDir, targetProjectId, {
        title: derivedTitle,
        originPostId: post.id,
      });
      const threadDir = resolveProjectChatDir(
        dataDir,
        targetProjectId,
        threadBundle.meta.id,
      );
      const serialized = legacyMessages.map((m) => JSON.stringify(m)).join("\n");
      fs.writeFileSync(
        path.join(threadDir, "messages.jsonl"),
        serialized ? `${serialized}\n` : "",
        "utf8",
      );
      const nextMeta: ChatThreadMeta = {
        ...threadBundle.meta,
        title: derivedTitle,
        createdAt,
        updatedAt,
        messageCount: legacyMessages.length,
        originPostId: post.id,
      };
      writeChatThreadMeta(threadDir, nextMeta);

      const legacySqlite = path.join(postDir, "pi-durable.sqlite");
      if (fs.existsSync(legacySqlite)) {
        fs.copyFileSync(legacySqlite, path.join(threadDir, "pi-durable.sqlite"));
      }
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${legacySqlite}${suffix}`;
        if (fs.existsSync(sidecar)) {
          fs.copyFileSync(sidecar, path.join(threadDir, `pi-durable.sqlite${suffix}`));
        }
      }
    }
    fs.renameSync(legacyChatPath, path.join(postDir, "chat.jsonl.migrated"));
  }
}

export function saveProjectAsset(
  dataDir: string,
  projectId: string,
  filename: string,
  data: Buffer,
): { filename: string; url: string } {
  const existing = getProject(dataDir, projectId);
  if (!existing) throw new Error(`Project not found: ${projectId}`);
  const projectDir = resolveProjectDir(dataDir, projectId);
  const assetsDir = path.join(projectDir, "assets");
  ensureDir(assetsDir);
  const ext = path.extname(filename).toLowerCase().replace(/[^a-z0-9.]/g, "") || ".png";
  const base = slugify(path.basename(filename, path.extname(filename))) || "image";
  const safeName = `${Date.now()}-${base}${ext}`;
  fs.writeFileSync(path.join(assetsDir, safeName), data);
  return {
    filename: safeName,
    url: `/api/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(safeName)}`,
  };
}

export function readProjectAssetPath(
  dataDir: string,
  projectId: string,
  filename: string,
): string | null {
  const projectDir = resolveProjectDir(dataDir, projectId);
  const assetsRoot = path.resolve(projectDir, "assets");
  const candidate = path.resolve(assetsRoot, safeId(filename));
  if (!candidate.startsWith(`${assetsRoot}${path.sep}`)) return null;
  if (!fs.existsSync(candidate)) return null;
  return candidate;
}

function dirHasNonHiddenFile(dir: string): boolean {
  if (!fs.existsSync(dir)) return false;
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .some((entry) => entry.isFile() && !entry.name.startsWith("."));
  } catch {
    return false;
  }
}

export function hasProjectOrPostAssets(
  dataDir: string,
  projectId: string,
  postId?: string,
): boolean {
  if (dirHasNonHiddenFile(path.join(resolveProjectDir(dataDir, projectId), "assets"))) {
    return true;
  }
  if (postId && dirHasNonHiddenFile(path.join(resolvePostDir(dataDir, postId), "assets"))) {
    return true;
  }
  return false;
}

export function getResearchNote(
  dataDir: string,
  projectId: string,
  noteId: string,
): ResearchNote | null {
  const filePath = resolveResearchPath(dataDir, projectId, noteId);
  if (!fs.existsSync(filePath)) return null;
  const { meta, body } = parseNoteFrontmatter(fs.readFileSync(filePath, "utf8"));
  const now = new Date().toISOString();
  const id = meta.id || path.basename(filePath, ".md");
  return {
    id,
    title: meta.title || id,
    createdAt: meta.createdAt || now,
    updatedAt: meta.updatedAt || now,
    ...(meta.source ? { source: meta.source } : {}),
    markdown: body,
  };
}

export function createResearchNote(
  dataDir: string,
  projectId: string,
  input: { title: string; markdown?: string; source?: string },
): ResearchNote {
  const project = getProject(dataDir, projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  const researchDir = path.join(resolveProjectDir(dataDir, projectId), "research");
  ensureDir(researchDir);
  const baseSlug = slugify(input.title);
  let id = baseSlug;
  let counter = 2;
  while (fs.existsSync(path.join(researchDir, `${id}.md`))) {
    id = `${baseSlug}-${counter}`;
    counter += 1;
  }
  const now = new Date().toISOString();
  const note: ResearchNote = {
    id,
    title: input.title.trim() || "Untitled note",
    createdAt: now,
    updatedAt: now,
    ...(input.source?.trim() ? { source: input.source.trim() } : {}),
    markdown: input.markdown ?? "",
  };
  fs.writeFileSync(
    path.join(researchDir, `${id}.md`),
    serializeResearchNote(note, note.markdown),
    "utf8",
  );
  updateProject(dataDir, projectId, {});
  return note;
}

export function saveResearchNote(
  dataDir: string,
  projectId: string,
  noteId: string,
  update: { title?: string; markdown?: string },
): ResearchNote {
  const existing = getResearchNote(dataDir, projectId, noteId);
  if (!existing) throw new Error(`Research note not found: ${noteId}`);
  const next: ResearchNote = {
    ...existing,
    title: update.title !== undefined ? update.title.trim() || existing.title : existing.title,
    markdown: update.markdown !== undefined ? update.markdown : existing.markdown,
    updatedAt: new Date().toISOString(),
  };
  const filePath = resolveResearchPath(dataDir, projectId, noteId);
  fs.writeFileSync(filePath, serializeResearchNote(next, next.markdown), "utf8");
  updateProject(dataDir, projectId, {});
  return next;
}

export function deleteResearchNote(
  dataDir: string,
  projectId: string,
  noteId: string,
): boolean {
  const filePath = resolveResearchPath(dataDir, projectId, noteId);
  if (!fs.existsSync(filePath)) return false;
  fs.rmSync(filePath, { force: true });
  updateProject(dataDir, projectId, {});
  return true;
}

export function applyResearchUpdate(
  dataDir: string,
  projectId: string,
  input: {
    action: ResearchUpdateAction;
    noteId?: string;
    title: string;
    content: string;
    source?: string;
  },
): { project: ProjectBundle; note?: ResearchNote } {
  const project = getProject(dataDir, projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);

  if (input.action === "update_context_pack") {
    const incoming = input.content.trim();
    const nextPack =
      input.noteId === "__replace__"
        ? incoming
        : project.contextPack.trim()
          ? `${project.contextPack.trimEnd()}\n\n### ${input.title.trim() || "Updated notes"}\n${incoming}\n`
          : `### ${input.title.trim() || "Updated notes"}\n${incoming}\n`;
    return { project: saveProjectContextPack(dataDir, projectId, nextPack) };
  }

  // Locate target note by explicit noteId or case-insensitive title match.
  const findTarget = (): ResearchNote | null => {
    if (input.noteId) {
      const byId = getResearchNote(dataDir, projectId, input.noteId);
      if (byId) return byId;
    }
    const lowerTitle = input.title.trim().toLowerCase();
    const match = project.researchNotes.find(
      (n) => n.title.trim().toLowerCase() === lowerTitle,
    );
    return match ? getResearchNote(dataDir, projectId, match.id) : null;
  };

  if (input.action === "append_note") {
    const target = findTarget();
    if (target) {
      const nextMd = target.markdown.trim()
        ? `${target.markdown.trimEnd()}\n\n${input.content.trim()}\n`
        : `${input.content.trim()}\n`;
      const saved = saveResearchNote(dataDir, projectId, target.id, {
        markdown: nextMd,
      });
      return { project: getProject(dataDir, projectId)!, note: saved };
    }
    const created = createResearchNote(dataDir, projectId, {
      title: input.title,
      markdown: input.content.trim(),
      source: input.source ?? "chat",
    });
    return { project: getProject(dataDir, projectId)!, note: created };
  }

  if (input.action === "replace_note") {
    const target = findTarget();
    if (target) {
      const saved = saveResearchNote(dataDir, projectId, target.id, {
        title: input.title.trim() || target.title,
        markdown: input.content.trim(),
      });
      return { project: getProject(dataDir, projectId)!, note: saved };
    }
    const created = createResearchNote(dataDir, projectId, {
      title: input.title,
      markdown: input.content.trim(),
      source: input.source ?? "chat",
    });
    return { project: getProject(dataDir, projectId)!, note: created };
  }

  // Default: create_note
  const created = createResearchNote(dataDir, projectId, {
    title: input.title,
    markdown: input.content.trim(),
    source: input.source ?? "chat",
  });
  return { project: getProject(dataDir, projectId)!, note: created };
}

export function listSnapshots(dataDir: string, postId: string): SnapshotMeta[] {
  const postDir = resolvePostDir(dataDir, postId);
  return readSnapshotsIndex(path.join(postDir, "snapshots"));
}

export function createSnapshot(
  dataDir: string,
  postId: string,
  name: string,
): SnapshotMeta {
  const existing = getPost(dataDir, postId);
  if (!existing) throw new Error(`Post not found: ${postId}`);
  const postDir = resolvePostDir(dataDir, postId);
  const snapshotsDir = path.join(postDir, "snapshots");
  ensureDir(snapshotsDir);
  const now = new Date();
  const createdAt = now.toISOString();
  const cleanName = name.trim() || "Checkpoint";
  const stamp = createdAt.replace(/[:.]/g, "-");
  const id = `${stamp}-${slugify(cleanName)}`;
  const filePath = path.join(snapshotsDir, `${id}.md`);
  fs.writeFileSync(
    filePath,
    serializeDraft(existing.meta, existing.markdown, {
      snapshotName: cleanName,
      snapshotCreatedAt: createdAt,
    }),
    "utf8",
  );
  const snapshot: SnapshotMeta = {
    id,
    name: cleanName,
    createdAt,
  };
  const current = readSnapshotsIndex(snapshotsDir);
  writeSnapshotsIndex(snapshotsDir, [snapshot, ...current]);
  return snapshot;
}

export function restoreSnapshot(
  dataDir: string,
  postId: string,
  snapshotId: string,
): PostBundle {
  const postDir = resolvePostDir(dataDir, postId);
  const snapshotsDir = path.join(postDir, "snapshots");
  const filePath = path.join(snapshotsDir, `${safeId(snapshotId)}.md`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Snapshot not found: ${snapshotId}`);
  }
  const { body, meta } = parseFrontmatter(fs.readFileSync(filePath, "utf8"));
  return savePostDraft(dataDir, postId, {
    markdown: body,
    title: meta.title,
  });
}

export function appendChatMessage(
  dataDir: string,
  postId: string,
  message: {
    role: "user" | "assistant";
    content: string;
    proposedEdits?: ProposedEdit[];
    proposedResearchUpdates?: ProposedResearchUpdate[];
    proposedToolCalls?: ProposedToolCall[];
    toolTraces?: ChatToolTrace[];
  },
): ChatMessage {
  const existing = getPost(dataDir, postId);
  if (!existing) throw new Error(`Post not found: ${postId}`);
  const postDir = resolvePostDir(dataDir, postId);
  const entry: ChatMessage = {
    id: randomUUID(),
    role: message.role,
    content: message.content,
    createdAt: new Date().toISOString(),
    ...(message.proposedEdits && message.proposedEdits.length > 0
      ? { proposedEdits: message.proposedEdits }
      : {}),
    ...(message.proposedResearchUpdates && message.proposedResearchUpdates.length > 0
      ? { proposedResearchUpdates: message.proposedResearchUpdates }
      : {}),
    ...(message.proposedToolCalls && message.proposedToolCalls.length > 0
      ? { proposedToolCalls: message.proposedToolCalls }
      : {}),
    ...(message.toolTraces && message.toolTraces.length > 0
      ? { toolTraces: message.toolTraces }
      : {}),
  };
  fs.appendFileSync(path.join(postDir, "chat.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");
  return entry;
}

export function findChatToolCall(
  dataDir: string,
  postId: string,
  callId: string,
): ProposedToolCall | null {
  const postDir = resolvePostDir(dataDir, postId);
  const messages = readChatMessages(path.join(postDir, "chat.jsonl"));
  for (const msg of messages) {
    const match = msg.proposedToolCalls?.find((c) => c.id === callId);
    if (match) return match;
  }
  return null;
}

export function updateChatProposalStatus(
  dataDir: string,
  postId: string,
  proposalId: string,
  update: {
    status: "pending" | "accepted" | "rejected" | "applied" | "dismissed" | "approved";
    appliedTarget?: { projectId: string; noteId?: string };
    resultPreview?: string;
    isError?: boolean;
  },
): ChatMessage[] | null {
  const postDir = resolvePostDir(dataDir, postId);
  const chatPath = path.join(postDir, "chat.jsonl");
  const messages = readChatMessages(chatPath);
  let found = false;

  const nextMessages = messages.map((msg) => {
    let changed = false;
    let proposedEdits = msg.proposedEdits;
    if (proposedEdits?.some((e) => e.id === proposalId)) {
      found = true;
      changed = true;
      const editStatus =
        update.status === "accepted" || update.status === "rejected"
          ? update.status
          : update.status === "dismissed"
            ? "rejected"
            : "pending";
      proposedEdits = proposedEdits.map((e) =>
        e.id === proposalId ? { ...e, status: editStatus } : e,
      );
    }

    let proposedResearchUpdates = msg.proposedResearchUpdates;
    if (proposedResearchUpdates?.some((r) => r.id === proposalId)) {
      found = true;
      changed = true;
      const researchStatus =
        update.status === "applied" || update.status === "dismissed"
          ? update.status
          : update.status === "accepted"
            ? "applied"
            : update.status === "rejected"
              ? "dismissed"
              : "pending";
      proposedResearchUpdates = proposedResearchUpdates.map((r) =>
        r.id === proposalId
          ? {
              ...r,
              status: researchStatus,
              ...(update.appliedTarget ? { appliedTarget: update.appliedTarget } : {}),
            }
          : r,
      );
    }

    let proposedToolCalls = msg.proposedToolCalls;
    if (proposedToolCalls?.some((c) => c.id === proposalId)) {
      found = true;
      changed = true;
      const toolStatus =
        update.status === "approved" || update.status === "rejected"
          ? update.status
          : update.status === "accepted"
            ? "approved"
            : update.status === "dismissed"
              ? "rejected"
              : "pending";
      proposedToolCalls = proposedToolCalls.map((c) =>
        c.id === proposalId
          ? {
              ...c,
              status: toolStatus,
              ...(update.resultPreview !== undefined
                ? { resultPreview: update.resultPreview }
                : {}),
              ...(update.isError !== undefined ? { isError: update.isError } : {}),
            }
          : c,
      );
    }

    if (!changed) return msg;
    return {
      ...msg,
      ...(proposedEdits ? { proposedEdits } : {}),
      ...(proposedResearchUpdates ? { proposedResearchUpdates } : {}),
      ...(proposedToolCalls ? { proposedToolCalls } : {}),
    };
  });

  if (!found) return null;
  const serialized = nextMessages.map((m) => JSON.stringify(m)).join("\n");
  fs.writeFileSync(chatPath, serialized ? `${serialized}\n` : "", "utf8");
  return nextMessages;
}

// ---------------------------------------------------------------------------
// Project-scoped Multi-thread Chats & Ephemeral Attachments
// ---------------------------------------------------------------------------

export const MAX_CHAT_ATTACHMENTS_PER_MESSAGE = 6;
export const MAX_CHAT_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_CHAT_TEXT_BYTES = 512 * 1024;

const IMAGE_MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const SUPPORTED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const SUPPORTED_TEXT_EXTS = new Set([".md", ".txt", ".csv", ".json"]);

export function deriveChatTitleFromMessage(content: string): string {
  const collapsed = content.replace(/\s+/g, " ").trim();
  if (!collapsed) return "New chat";
  if (collapsed.length <= 48) return collapsed;
  return `${collapsed.slice(0, 47).trimEnd()}…`;
}

export function readChatThreadMeta(threadDir: string): ChatThreadMeta | null {
  const metaPath = path.join(threadDir, "meta.json");
  if (!fs.existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as ChatThreadMeta;
    if (!parsed || typeof parsed.id !== "string" || typeof parsed.projectId !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeChatThreadMeta(threadDir: string, meta: ChatThreadMeta): void {
  ensureDir(threadDir);
  fs.writeFileSync(
    path.join(threadDir, "meta.json"),
    `${JSON.stringify(meta, null, 2)}\n`,
    "utf8",
  );
}

export function listProjectChatThreads(
  dataDir: string,
  projectId: string,
): ChatThreadMeta[] {
  const root = resolveProjectChatsRoot(dataDir, projectId);
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const threads: ChatThreadMeta[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const meta = readChatThreadMeta(path.join(root, entry.name));
    if (meta && !meta.hidden) threads.push(meta);
  }
  threads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return threads;
}

export function createProjectChatThread(
  dataDir: string,
  projectId: string,
  input?: { title?: string; originPostId?: string },
): ChatThreadBundle {
  const project = getProject(dataDir, projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  const id = `chat-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const threadDir = resolveProjectChatDir(dataDir, projectId, id);
  ensureDir(threadDir);
  ensureDir(path.join(threadDir, "attachments"));
  const now = new Date().toISOString();
  const meta: ChatThreadMeta = {
    id,
    projectId,
    title: input?.title?.trim() || "New chat",
    createdAt: now,
    updatedAt: now,
    messageCount: 0,
    ...(input?.originPostId ? { originPostId: input.originPostId } : {}),
  };
  writeChatThreadMeta(threadDir, meta);
  return { meta, messages: [] };
}

export function getProjectChatThread(
  dataDir: string,
  projectId: string,
  threadId: string,
): ChatThreadBundle | null {
  const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
  const meta = readChatThreadMeta(threadDir);
  if (!meta) return null;
  const messages = readChatMessages(path.join(threadDir, "messages.jsonl"));
  return { meta, messages };
}

export function updateProjectChatThread(
  dataDir: string,
  projectId: string,
  threadId: string,
  update: { title?: string },
): ChatThreadMeta {
  const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
  const existing = readChatThreadMeta(threadDir);
  if (!existing) throw new Error(`Chat thread not found: ${threadId}`);
  const next: ChatThreadMeta = {
    ...existing,
    title: update.title !== undefined ? update.title.trim() || existing.title : existing.title,
    updatedAt: new Date().toISOString(),
  };
  writeChatThreadMeta(threadDir, next);
  return next;
}

export function deleteProjectChatThread(
  dataDir: string,
  projectId: string,
  threadId: string,
): boolean {
  const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
  if (!fs.existsSync(threadDir)) return false;
  fs.rmSync(threadDir, { recursive: true, force: true });
  return true;
}

export function appendProjectChatMessage(
  dataDir: string,
  projectId: string,
  threadId: string,
  message: {
    role: "user" | "assistant";
    content: string;
    kind?: "compaction";
    attachments?: ChatAttachment[];
    thinking?: string;
    model?: string;
    usage?: ChatMessage["usage"];
    proposedEdits?: ProposedEdit[];
    proposedPostCreations?: ProposedPostCreation[];
    proposedResearchUpdates?: ProposedResearchUpdate[];
    appliedResearchWrites?: AppliedResearchWrite[];
    proposedToolCalls?: ProposedToolCall[];
    toolTraces?: ChatToolTrace[];
  },
): { message: ChatMessage; threadMeta: ChatThreadMeta } {
  const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
  const existingMeta = readChatThreadMeta(threadDir);
  if (!existingMeta) throw new Error(`Chat thread not found: ${threadId}`);
  const now = new Date().toISOString();
  const entry: ChatMessage = {
    id: randomUUID(),
    role: message.role,
    content: message.content,
    createdAt: now,
    ...(message.kind ? { kind: message.kind } : {}),
    ...(message.attachments && message.attachments.length > 0
      ? { attachments: message.attachments }
      : {}),
    ...(message.thinking ? { thinking: message.thinking } : {}),
    ...(message.model ? { model: message.model } : {}),
    ...(message.usage ? { usage: message.usage } : {}),
    ...(message.proposedEdits && message.proposedEdits.length > 0
      ? { proposedEdits: message.proposedEdits }
      : {}),
    ...(message.proposedPostCreations && message.proposedPostCreations.length > 0
      ? { proposedPostCreations: message.proposedPostCreations }
      : {}),
    ...(message.proposedResearchUpdates && message.proposedResearchUpdates.length > 0
      ? { proposedResearchUpdates: message.proposedResearchUpdates }
      : {}),
    ...(message.appliedResearchWrites && message.appliedResearchWrites.length > 0
      ? { appliedResearchWrites: message.appliedResearchWrites }
      : {}),
    ...(message.proposedToolCalls && message.proposedToolCalls.length > 0
      ? { proposedToolCalls: message.proposedToolCalls }
      : {}),
    ...(message.toolTraces && message.toolTraces.length > 0
      ? { toolTraces: message.toolTraces }
      : {}),
  };
  fs.appendFileSync(
    path.join(threadDir, "messages.jsonl"),
    `${JSON.stringify(entry)}\n`,
    "utf8",
  );
  const shouldAutoTitle =
    message.role === "user" &&
    message.kind !== "compaction" &&
    (existingMeta.title === "New chat" || existingMeta.title === "Untitled chat") &&
    message.content.trim().length > 0;
  const nextMeta: ChatThreadMeta = {
    ...existingMeta,
    title: shouldAutoTitle
      ? deriveChatTitleFromMessage(message.content)
      : existingMeta.title,
    updatedAt: now,
    messageCount: existingMeta.messageCount + 1,
  };
  writeChatThreadMeta(threadDir, nextMeta);
  return { message: entry, threadMeta: nextMeta };
}

export function truncateProjectChatForRetry(
  dataDir: string,
  projectId: string,
  threadId: string,
  assistantMessageId: string,
): {
  keptMessages: ChatMessage[];
  priorTurnsBeforeUser: ChatMessage[];
  retryUserMessage: ChatMessage;
  threadMeta: ChatThreadMeta;
} | null {
  const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
  const existingMeta = readChatThreadMeta(threadDir);
  if (!existingMeta) return null;
  const messagesPath = path.join(threadDir, "messages.jsonl");
  const messages = readChatMessages(messagesPath);
  const targetIdx = messages.findIndex(
    (m) => m.id === assistantMessageId && m.role === "assistant" && m.kind !== "compaction",
  );
  if (targetIdx === -1) return null;

  let userIdx = -1;
  for (let i = targetIdx - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user" && messages[i].kind !== "compaction") {
      userIdx = i;
      break;
    }
  }
  if (userIdx === -1) return null;

  const keptMessages = messages.slice(0, targetIdx);
  const priorTurnsBeforeUser = messages.slice(0, userIdx);
  const retryUserMessage = messages[userIdx];
  const serialized = keptMessages.map((m) => JSON.stringify(m)).join("\n");
  fs.writeFileSync(messagesPath, serialized ? `${serialized}\n` : "", "utf8");
  const nextMeta: ChatThreadMeta = {
    ...existingMeta,
    updatedAt: new Date().toISOString(),
    messageCount: keptMessages.length,
  };
  writeChatThreadMeta(threadDir, nextMeta);
  return { keptMessages, priorTurnsBeforeUser, retryUserMessage, threadMeta: nextMeta };
}

export function saveChatAttachment(
  dataDir: string,
  projectId: string,
  threadId: string,
  input: ChatAttachmentInput,
): ChatAttachment {
  const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
  if (!readChatThreadMeta(threadDir)) {
    throw new Error(`Chat thread not found: ${threadId}`);
  }
  const attachmentsDir = path.join(threadDir, "attachments");
  ensureDir(attachmentsDir);

  const originalName = path.basename(input.filename || "file");
  const rawExt = path.extname(originalName).toLowerCase();
  const baseName = slugify(path.basename(originalName, rawExt)) || "file";
  const id = randomUUID();

  if (input.kind === "image") {
    const mime = (input.mimeType || "").toLowerCase().trim();
    const ext = IMAGE_MIME_TO_EXT[mime] || (SUPPORTED_IMAGE_EXTS.has(rawExt) ? rawExt : "");
    if (!ext) {
      throw new Error(`Unsupported image type: ${input.filename || mime}`);
    }
    if (!input.base64) {
      throw new Error(`Missing image data for ${originalName}`);
    }
    const buf = Buffer.from(input.base64, "base64");
    if (buf.byteLength === 0) {
      throw new Error(`Empty image file: ${originalName}`);
    }
    if (buf.byteLength > MAX_CHAT_IMAGE_BYTES) {
      throw new Error(`Image exceeds 10 MB limit: ${originalName}`);
    }
    const storedFilename = `${Date.now()}-${id.slice(0, 8)}-${baseName}${ext}`;
    fs.writeFileSync(path.join(attachmentsDir, storedFilename), buf);
    const normalizedMime =
      mime in IMAGE_MIME_TO_EXT
        ? mime === "image/jpg"
          ? "image/jpeg"
          : mime
        : ext === ".png"
          ? "image/png"
          : ext === ".webp"
            ? "image/webp"
            : ext === ".gif"
              ? "image/gif"
              : "image/jpeg";
    return {
      id,
      kind: "image",
      filename: originalName,
      mimeType: normalizedMime,
      sizeBytes: buf.byteLength,
      storedFilename,
      url: `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/attachments/${encodeURIComponent(storedFilename)}`,
    };
  }

  // Plain-text attachment (.md, .txt, .csv, .json)
  if (!SUPPORTED_TEXT_EXTS.has(rawExt)) {
    throw new Error(`Unsupported file type: ${originalName}. Supported: .png, .jpg, .webp, .gif, .md, .txt, .csv, .json`);
  }
  const textContent = input.textContent ?? "";
  const buf = Buffer.from(textContent, "utf8");
  if (buf.byteLength > MAX_CHAT_TEXT_BYTES) {
    throw new Error(`Text file exceeds 512 KB limit: ${originalName}`);
  }
  const storedFilename = `${Date.now()}-${id.slice(0, 8)}-${baseName}${rawExt}`;
  fs.writeFileSync(path.join(attachmentsDir, storedFilename), buf);
  return {
    id,
    kind: "text",
    filename: originalName,
    mimeType: input.mimeType || "text/plain",
    sizeBytes: buf.byteLength,
    storedFilename,
    url: `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/attachments/${encodeURIComponent(storedFilename)}`,
    textPreview: textContent.slice(0, 240),
  };
}

export function readChatAttachmentPath(
  dataDir: string,
  projectId: string,
  threadId: string,
  storedFilename: string,
): string | null {
  try {
    const filePath = resolveChatAttachmentPath(
      dataDir,
      projectId,
      threadId,
      storedFilename,
    );
    return fs.existsSync(filePath) ? filePath : null;
  } catch {
    return null;
  }
}

export function readChatAttachmentText(
  dataDir: string,
  projectId: string,
  threadId: string,
  storedFilename: string,
): string | null {
  const filePath = readChatAttachmentPath(dataDir, projectId, threadId, storedFilename);
  if (!filePath) return null;
  return fs.readFileSync(filePath, "utf8");
}

export function findProjectChatToolCall(
  dataDir: string,
  projectId: string,
  threadId: string,
  callId: string,
): ProposedToolCall | null {
  const thread = getProjectChatThread(dataDir, projectId, threadId);
  if (!thread) return null;
  for (const msg of thread.messages) {
    const match = msg.proposedToolCalls?.find((c) => c.id === callId);
    if (match) return match;
  }
  return null;
}

export function findProjectChatPostCreation(
  dataDir: string,
  projectId: string,
  threadId: string,
  proposalId: string,
): ProposedPostCreation | null {
  const thread = getProjectChatThread(dataDir, projectId, threadId);
  if (!thread) return null;
  for (const msg of thread.messages) {
    const match = msg.proposedPostCreations?.find((p) => p.id === proposalId);
    if (match) return match;
  }
  return null;
}

export function updateProjectChatProposalStatus(
  dataDir: string,
  projectId: string,
  threadId: string,
  proposalId: string,
  update: {
    status:
      | "pending"
      | "accepted"
      | "rejected"
      | "applied"
      | "dismissed"
      | "approved"
      | "created"
      | "undone";
    appliedTarget?: { projectId: string; noteId?: string };
    createdPostId?: string;
    resultPreview?: string;
    isError?: boolean;
  },
): ChatMessage[] | null {
  const threadDir = resolveProjectChatDir(dataDir, projectId, threadId);
  const messagesPath = path.join(threadDir, "messages.jsonl");
  if (!fs.existsSync(messagesPath)) return null;
  const messages = readChatMessages(messagesPath);
  let found = false;

  const nextMessages = messages.map((msg) => {
    let changed = false;
    let proposedEdits = msg.proposedEdits;
    if (proposedEdits?.some((e) => e.id === proposalId)) {
      found = true;
      changed = true;
      const editStatus =
        update.status === "accepted" || update.status === "rejected"
          ? update.status
          : update.status === "dismissed"
            ? "rejected"
            : "pending";
      proposedEdits = proposedEdits.map((e) =>
        e.id === proposalId ? { ...e, status: editStatus } : e,
      );
    }

    let proposedPostCreations = msg.proposedPostCreations;
    if (proposedPostCreations?.some((p) => p.id === proposalId)) {
      found = true;
      changed = true;
      const postStatus =
        update.status === "created" || update.status === "dismissed"
          ? update.status
          : update.status === "accepted"
            ? "created"
            : update.status === "rejected"
              ? "dismissed"
              : "pending";
      proposedPostCreations = proposedPostCreations.map((p) =>
        p.id === proposalId
          ? {
              ...p,
              status: postStatus,
              ...(update.createdPostId ? { createdPostId: update.createdPostId } : {}),
            }
          : p,
      );
    }

    let proposedResearchUpdates = msg.proposedResearchUpdates;
    if (proposedResearchUpdates?.some((r) => r.id === proposalId)) {
      found = true;
      changed = true;
      const researchStatus =
        update.status === "applied" || update.status === "dismissed"
          ? update.status
          : update.status === "accepted"
            ? "applied"
            : update.status === "rejected"
              ? "dismissed"
              : "pending";
      proposedResearchUpdates = proposedResearchUpdates.map((r) =>
        r.id === proposalId
          ? {
              ...r,
              status: researchStatus,
              ...(update.appliedTarget ? { appliedTarget: update.appliedTarget } : {}),
            }
          : r,
      );
    }

    let appliedResearchWrites = msg.appliedResearchWrites;
    if (appliedResearchWrites?.some((w) => w.id === proposalId)) {
      found = true;
      changed = true;
      const writeStatus = update.status === "undone" ? "undone" : "applied";
      appliedResearchWrites = appliedResearchWrites.map((w) =>
        w.id === proposalId ? { ...w, status: writeStatus } : w,
      );
    }

    let proposedToolCalls = msg.proposedToolCalls;
    if (proposedToolCalls?.some((c) => c.id === proposalId)) {
      found = true;
      changed = true;
      const toolStatus =
        update.status === "approved" || update.status === "rejected"
          ? update.status
          : update.status === "accepted"
            ? "approved"
            : update.status === "dismissed"
              ? "rejected"
              : "pending";
      proposedToolCalls = proposedToolCalls.map((c) =>
        c.id === proposalId
          ? {
              ...c,
              status: toolStatus,
              ...(update.resultPreview !== undefined
                ? { resultPreview: update.resultPreview }
                : {}),
              ...(update.isError !== undefined ? { isError: update.isError } : {}),
            }
          : c,
      );
    }

    if (!changed) return msg;
    return {
      ...msg,
      ...(proposedEdits ? { proposedEdits } : {}),
      ...(proposedPostCreations ? { proposedPostCreations } : {}),
      ...(proposedResearchUpdates ? { proposedResearchUpdates } : {}),
      ...(appliedResearchWrites ? { appliedResearchWrites } : {}),
      ...(proposedToolCalls ? { proposedToolCalls } : {}),
    };
  });

  if (!found) return null;
  const serialized = nextMessages.map((m) => JSON.stringify(m)).join("\n");
  fs.writeFileSync(messagesPath, serialized ? `${serialized}\n` : "", "utf8");
  return nextMessages;
}

export function undoProjectChatResearchWrite(
  dataDir: string,
  projectId: string,
  threadId: string,
  writeId: string,
):
  | {
      ok: true;
      messages: ChatMessage[];
      project: ProjectBundle;
      note?: ResearchNote | null;
    }
  | {
      ok: false;
      status: number;
      manuallyEdited?: boolean;
      error: string;
    } {
  const thread = getProjectChatThread(dataDir, projectId, threadId);
  if (!thread) {
    return { ok: false, status: 404, error: "Chat thread not found" };
  }
  let targetWrite: AppliedResearchWrite | null = null;
  for (const msg of thread.messages) {
    const match = msg.appliedResearchWrites?.find((w) => w.id === writeId);
    if (match) {
      targetWrite = match;
      break;
    }
  }
  if (!targetWrite) {
    return { ok: false, status: 404, error: "Research write record not found" };
  }
  if (targetWrite.status === "undone") {
    return {
      ok: true,
      messages: thread.messages,
      project: getProject(dataDir, projectId)!,
      note: getResearchNote(dataDir, projectId, targetWrite.noteId),
    };
  }

  const currentNote = getResearchNote(dataDir, projectId, targetWrite.noteId);
  if (!currentNote || currentNote.updatedAt !== targetWrite.writtenUpdatedAt) {
    return {
      ok: false,
      status: 409,
      manuallyEdited: true,
      error: "This research note was edited manually after chat wrote to it.",
    };
  }

  let restoredNote: ResearchNote | null = null;
  if (targetWrite.previousState === null) {
    deleteResearchNote(dataDir, projectId, targetWrite.noteId);
  } else {
    restoredNote = saveResearchNote(dataDir, projectId, targetWrite.noteId, {
      title: targetWrite.previousState.title,
      markdown: targetWrite.previousState.markdown,
    });
  }

  const messages = updateProjectChatProposalStatus(
    dataDir,
    projectId,
    threadId,
    writeId,
    { status: "undone" },
  );
  return {
    ok: true,
    messages: messages ?? thread.messages,
    project: getProject(dataDir, projectId)!,
    note: restoredNote,
  };
}

export function saveAsset(
  dataDir: string,
  postId: string,
  filename: string,
  data: Buffer,
): { filename: string; url: string } {
  const existing = getPost(dataDir, postId);
  if (!existing) throw new Error(`Post not found: ${postId}`);
  const postDir = resolvePostDir(dataDir, postId);
  const assetsDir = path.join(postDir, "assets");
  ensureDir(assetsDir);
  const ext = path.extname(filename).toLowerCase().replace(/[^a-z0-9.]/g, "") || ".png";
  const base = slugify(path.basename(filename, path.extname(filename))) || "image";
  const safeName = `${Date.now()}-${base}${ext}`;
  fs.writeFileSync(path.join(assetsDir, safeName), data);
  return {
    filename: safeName,
    url: `/api/posts/${encodeURIComponent(postId)}/assets/${encodeURIComponent(safeName)}`,
  };
}

export function readAssetPath(
  dataDir: string,
  postId: string,
  filename: string,
): string | null {
  const postDir = resolvePostDir(dataDir, postId);
  const assetsRoot = path.resolve(postDir, "assets");
  const candidate = path.resolve(assetsRoot, safeId(filename));
  if (!candidate.startsWith(`${assetsRoot}${path.sep}`)) return null;
  if (!fs.existsSync(candidate)) return null;
  return candidate;
}

function mergeSettings(raw: Partial<WorkspaceSettings>): WorkspaceSettings {
  const providerConfigs: WorkspaceSettings["providerConfigs"] = {};
  for (const [key, defCfg] of Object.entries(DEFAULT_SETTINGS.providerConfigs)) {
    providerConfigs[key] = {
      ...defCfg,
      ...raw.providerConfigs?.[key],
    };
  }
  if (raw.providerConfigs) {
    for (const [key, cfg] of Object.entries(raw.providerConfigs)) {
      if (!cfg) continue;
      providerConfigs[key] = {
        baseUrl: cfg.baseUrl ?? providerConfigs[key]?.baseUrl ?? "",
        model: cfg.model ?? providerConfigs[key]?.model ?? "",
        apiKey: cfg.apiKey ?? providerConfigs[key]?.apiKey ?? "",
      };
    }
  }

  const legacyProvider = raw.activeProvider ?? DEFAULT_SETTINGS.activeProvider;
  const inlineProvider = raw.inlineModel?.provider ?? legacyProvider;
  const inlineModel = {
    provider: inlineProvider,
    model:
      raw.inlineModel?.model?.trim() ||
      providerConfigs[inlineProvider]?.model ||
      DEFAULT_SETTINGS.inlineModel.model,
    ...(raw.inlineModel?.thinkingLevel
      ? { thinkingLevel: raw.inlineModel.thinkingLevel }
      : DEFAULT_SETTINGS.inlineModel.thinkingLevel
        ? { thinkingLevel: DEFAULT_SETTINGS.inlineModel.thinkingLevel }
        : {}),
  };

  const editorialProvider = raw.editorialModel?.provider
    ? raw.editorialModel.provider
    : raw.activeProvider
      ? legacyProvider
      : DEFAULT_SETTINGS.editorialModel.provider;
  const editorialModel = {
    provider: editorialProvider,
    model:
      raw.editorialModel?.model?.trim() ||
      (raw.activeProvider && !raw.editorialModel
        ? providerConfigs[editorialProvider]?.model ||
          DEFAULT_SETTINGS.editorialModel.model
        : DEFAULT_SETTINGS.editorialModel.model),
    ...(raw.editorialModel?.thinkingLevel
      ? { thinkingLevel: raw.editorialModel.thinkingLevel }
      : DEFAULT_SETTINGS.editorialModel.thinkingLevel
        ? { thinkingLevel: DEFAULT_SETTINGS.editorialModel.thinkingLevel }
        : {}),
  };

  return {
    activeProvider: inlineModel.provider,
    inlineModel,
    editorialModel,
    providerConfigs,
    ...(raw.customEndpoints ? { customEndpoints: raw.customEndpoints } : {}),
    coreTabPrompt:
      typeof raw.coreTabPrompt === "string"
        ? raw.coreTabPrompt
        : DEFAULT_SETTINGS.coreTabPrompt,
    voiceProfile: (() => {
      const legacyProfiles = (
        raw as { voiceProfiles?: Record<string, Partial<VoiceProfile>> }
      ).voiceProfiles;
      const rawVoice =
        raw.voiceProfile ??
        legacyProfiles?.["long-form"] ??
        legacyProfiles?.["short-form"];
      return {
        styleRules:
          typeof rawVoice?.styleRules === "string"
            ? rawVoice.styleRules
            : DEFAULT_SETTINGS.voiceProfile.styleRules,
        excerpts:
          typeof rawVoice?.excerpts === "string"
            ? rawVoice.excerpts
            : DEFAULT_SETTINGS.voiceProfile.excerpts,
        maxCompletionWords:
          typeof rawVoice?.maxCompletionWords === "number" &&
          Number.isFinite(rawVoice.maxCompletionWords)
            ? rawVoice.maxCompletionWords
            : DEFAULT_SETTINGS.voiceProfile.maxCompletionWords,
      };
    })(),
    mcpServers: Array.isArray(raw.mcpServers)
      ? raw.mcpServers.filter(
          (s): s is WorkspaceSettings["mcpServers"][number] =>
            Boolean(s && typeof s.id === "string" && typeof s.name === "string"),
        )
      : structuredClone(DEFAULT_SETTINGS.mcpServers),
  };
}

export function getSettings(dataDir: string): WorkspaceSettings {
  const filePath = settingsPath(dataDir);
  if (!fs.existsSync(filePath)) return structuredClone(DEFAULT_SETTINGS);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<WorkspaceSettings>;
    return mergeSettings(parsed);
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function saveSettings(
  dataDir: string,
  next: Partial<WorkspaceSettings>,
): WorkspaceSettings {
  ensureDir(dataDir);
  const current = getSettings(dataDir);
  const providerConfigs: WorkspaceSettings["providerConfigs"] = {};
  const allKeys = new Set([
    ...Object.keys(current.providerConfigs),
    ...Object.keys(next.providerConfigs ?? {}),
  ]);
  for (const key of allKeys) {
    const prev = current.providerConfigs[key] ?? { baseUrl: "", model: "", apiKey: "" };
    const inc = next.providerConfigs?.[key];
    providerConfigs[key] = inc ? { ...prev, ...inc } : { ...prev };
  }

  // Preserve compatibility when legacy callers only patch `activeProvider`.
  const inlineModel = next.inlineModel
    ? {
        provider: next.inlineModel.provider,
        model:
          next.inlineModel.model?.trim() ||
          providerConfigs[next.inlineModel.provider]?.model ||
          current.inlineModel.model,
        ...(next.inlineModel.thinkingLevel
          ? { thinkingLevel: next.inlineModel.thinkingLevel }
          : current.inlineModel.thinkingLevel
            ? { thinkingLevel: current.inlineModel.thinkingLevel }
            : {}),
      }
    : next.activeProvider && next.activeProvider !== current.inlineModel.provider
      ? {
          provider: next.activeProvider,
          model:
            providerConfigs[next.activeProvider]?.model ||
            current.inlineModel.model,
          ...(current.inlineModel.thinkingLevel
            ? { thinkingLevel: current.inlineModel.thinkingLevel }
            : {}),
        }
      : current.inlineModel;

  const editorialModel = next.editorialModel
    ? {
        provider: next.editorialModel.provider,
        model:
          next.editorialModel.model?.trim() ||
          providerConfigs[next.editorialModel.provider]?.model ||
          current.editorialModel.model,
        ...(next.editorialModel.thinkingLevel
          ? { thinkingLevel: next.editorialModel.thinkingLevel }
          : current.editorialModel.thinkingLevel
            ? { thinkingLevel: current.editorialModel.thinkingLevel }
            : {}),
      }
    : current.editorialModel;

  const customEndpoints = next.customEndpoints
    ? { ...current.customEndpoints, ...next.customEndpoints }
    : current.customEndpoints;

  const merged = mergeSettings({
    ...current,
    ...next,
    activeProvider: inlineModel.provider,
    inlineModel,
    editorialModel,
    providerConfigs,
    ...(customEndpoints ? { customEndpoints } : {}),
    voiceProfile: {
      ...current.voiceProfile,
      ...next.voiceProfile,
    },
  });
  const filePath = settingsPath(dataDir);
  fs.writeFileSync(filePath, `${JSON.stringify(merged, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return merged;
}

export function appendTrajectoryEvent(
  dataDir: string,
  input: TrajectoryEventInput,
): TrajectoryLogEntry {
  const root = trajectoriesRoot(dataDir);
  const snapshotsDir = path.join(root, "snapshots");
  ensureDir(snapshotsDir);

  const snapshotPayload = JSON.stringify({
    docMarkdown: input.docSnapshot,
    contextPack: input.contextPack,
  });
  const contextRef = createHash("sha256").update(snapshotPayload).digest("hex");
  const snapshotPath = path.join(snapshotsDir, `${contextRef}.json`);
  if (!fs.existsSync(snapshotPath)) {
    fs.writeFileSync(snapshotPath, snapshotPayload, "utf8");
  }

  const entry: TrajectoryLogEntry = {
    type: "event",
    id: input.id,
    postId: input.postId,
    kind: input.kind,
    timestamp: input.timestamp,
    contextRef,
    recentEdits: input.recentEdits,
    editableRegionBefore: input.editableRegionBefore,
    cursorOffset: input.cursorOffset,
    prediction: input.prediction,
    provider: input.provider,
    model: input.model,
    latencyMs: input.latencyMs,
    outcome: input.outcome,
    acceptedText: input.acceptedText,
  };
  fs.appendFileSync(path.join(root, "events.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");
  return entry;
}

export function appendTrajectorySettle(
  dataDir: string,
  input: TrajectorySettleInput,
): TrajectorySettleEntry {
  const root = trajectoriesRoot(dataDir);
  ensureDir(root);
  const entry: TrajectorySettleEntry = {
    type: "settle",
    id: input.id,
    postId: input.postId,
    editableRegionAfter: input.editableRegionAfter,
    settledAt: input.settledAt,
  };
  fs.appendFileSync(path.join(root, "events.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");
  return entry;
}

export function getTrajectoryStats(dataDir: string): TabTelemetryStats {
  const empty: TabTelemetryStats = {
    totalEvents: 0,
    acceptedFull: 0,
    acceptedPartial: 0,
    rejectedExplicit: 0,
    typedOver: 0,
    acceptRate: 0,
    avgLatencyMs: 0,
    byKind: { tab: 0, next_edit: 0, cmd_k: 0, chat: 0 },
  };
  const logPath = path.join(trajectoriesRoot(dataDir), "events.jsonl");
  if (!fs.existsSync(logPath)) return empty;
  const raw = fs.readFileSync(logPath, "utf8");
  let latencySum = 0;
  let latencyCount = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as TrajectoryLogEntry | TrajectorySettleEntry;
      if (parsed.type !== "event") continue;
      empty.totalEvents += 1;
      if (
        parsed.kind === "tab" ||
        parsed.kind === "next_edit" ||
        parsed.kind === "cmd_k" ||
        parsed.kind === "chat"
      ) {
        empty.byKind[parsed.kind] += 1;
      }
      if (parsed.outcome === "accepted_full") empty.acceptedFull += 1;
      else if (parsed.outcome === "accepted_partial") empty.acceptedPartial += 1;
      else if (parsed.outcome === "rejected_explicit") empty.rejectedExplicit += 1;
      else if (parsed.outcome === "typed_over") empty.typedOver += 1;
      if (typeof parsed.latencyMs === "number" && Number.isFinite(parsed.latencyMs) && parsed.latencyMs >= 0) {
        latencySum += parsed.latencyMs;
        latencyCount += 1;
      }
    } catch {
      // Skip malformed line
    }
  }
  const accepted = empty.acceptedFull + empty.acceptedPartial;
  empty.acceptRate = empty.totalEvents > 0 ? Math.round((accepted / empty.totalEvents) * 1000) / 10 : 0;
  empty.avgLatencyMs = latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0;
  return empty;
}

export function ensureStarterPost(dataDir: string): void {
  migrateProjectWorkspace(dataDir);
  if (listPosts(dataDir).length > 0) return;
  createPost(dataDir, {
    title: "Writing in the driver's seat",
    projectId: INBOX_PROJECT_ID,
    markdown: `## Why high-craft writing needs momentum, not autopilot

Most AI writing tools optimize for generating a whole draft from a prompt. Real essays rarely work that way. You loop back through sections, test a sharper phrasing, cut fluff, and weave in notes from your research.

With **Anvil**, Tab autocomplete stays quiet while you are mid-word and surfaces short, voice-faithful continuations on natural pauses. Press \`Tab\` to accept, \`⌘→\` for a single word, or just keep typing to dismiss.

## How to test your workflow right now

- Open **Settings** to pick a provider (Anthropic, OpenAI-compatible, Gemini, or local MLX HTTP) and tune your core Tab prompt and Voice Profile.
- Add **Research** notes inside a project — Anvil automatically digests them in the background to ground Tab autocomplete and Editorial Chat.
- Save a **Snapshot** before making big structural rewrites so you can roll back cleanly at any point.
`,
  });
  createResearchNote(dataDir, INBOX_PROJECT_ID, {
    title: "Starter notes",
    markdown: `### Key claims
- Quality-focused writers want in-the-loop speed without losing their voice.
- Substack launched a reader-facing Pangram "Scan for AI text" check in July 2026.

### Verbatim notes
- "Cursor Tab reduced the mechanical part of writing while keeping full attention on every line."
`,
  });
  const notes = listResearchNotesFull(dataDir, INBOX_PROJECT_ID);
  const digest = deterministicDistill(
    "Inbox",
    "project research",
    buildCombinedResearchText(notes),
  );
  saveProjectContextPack(
    dataDir,
    INBOX_PROJECT_ID,
    upsertProjectResearchDigest("", digest),
    { touchUpdatedAt: false },
  );
}
