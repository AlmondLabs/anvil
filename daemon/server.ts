import { randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_CHAT_ATTACHMENTS_PER_MESSAGE,
  appendChatMessage,
  appendTrajectoryEvent,
  appendTrajectorySettle,
  applyResearchUpdate,
  createPost,
  createProject,
  createProjectChatThread,
  createResearchNote,
  createSnapshot,
  defaultDataDir,
  deletePost,
  deleteProject,
  deleteProjectChatThread,
  deleteResearchNote,
  ensureStarterPost,
  findChatToolCall,
  getPost,
  getProject,
  getResearchNote,
  getTrajectoryStats,
  hasProjectOrPostAssets,
  listPosts,
  listProjectChatThreads,
  listProjects,
  listResearchNotes,
  listResearchNotesFull,
  listSnapshots,
  migrateProjectWorkspace,
  projectChatSqlitePath,
  readAssetPath,
  readChatAttachmentPath,
  readChatAttachmentText,
  readProjectAssetPath,
  restoreSnapshot,
  saveAsset,
  saveChatAttachment,
  saveContextPack,
  savePostDraft,
  saveProjectAsset,
  saveProjectContextPack,
  saveResearchNote,
  updateChatProposalStatus,
  updateProject,
  updateProjectChatThread,
} from "./storage.ts";
import {
  createKeychainSecrets,
  loadSettingsWithSecrets,
  saveSettingsWithSecrets,
  type SecretBackend,
} from "./secrets.ts";
import { McpClientManager, type FetchFn } from "./mcp-client.ts";
import {
  buildCombinedResearchText,
  checkPinnedStaleness,
  distillSourceContent,
  fetchPinnedSource,
  hashContent,
  removePinnedSection,
  upsertPinnedSection,
  upsertProjectResearchDigest,
} from "./context-pack.ts";
import {
  buildWarmPrefixPayload,
  completeTab,
  streamTabCompletion,
} from "./tab-engine.ts";
import { predictNextEdit, runCmdKEdit } from "./edit-engine.ts";
import {
  compactPostChat,
  getPostChatUsage,
  resetPostChat,
  runCritiqueChatWithMcp,
} from "./chat-engine.ts";
import { ChatHarnessManager } from "./chat-store.ts";
import { AnvilCredentialStore } from "./credentials.ts";
import { resolveModelSlot } from "./llm.ts";
import { acquireDaemonLock } from "./lock.ts";
import { DEFAULT_MLX_BASE_URL, MlxManager } from "./mlx-manager.ts";
import { createAnvilModels, registerCustomAnvilProviders } from "./pi-models.ts";
import { AnvilProviders, deviceIdIn } from "./providers.ts";
import { AnvilPeering, type AnvilPeeringOptions } from "./peering.ts";
import { ChatDirectory } from "./chat-directory.ts";
import { ChatMoveCoordinator } from "./chat-moves.ts";
import { DocSync, type DocSyncOptions } from "./doc-sync.ts";
import { WorkspaceEventBus } from "./events.ts";
import { PeerSyncCoordinator, PeerSyncError } from "./peer-sync.ts";
import { SettingsSync } from "./settings-sync.ts";
import { searchWorkspace } from "./search.ts";
import type { MutableModels } from "@earendil-works/pi-ai";
import {
  INBOX_PROJECT_ID,
  type AppliedResearchWrite,
  type ChatActiveDocumentContext,
  type ChatAttachment,
  type ChatAttachmentInput,
  type ClearSecretsInput,
  type CmdKRequest,
  type ModelSlotRole,
  type NextEditRequest,
  type PinnedSource,
  type PostMeta,
  type ResearchUpdateAction,
  type SearchResultKind,
  type TabCompletionRequest,
  type TrajectoryEventInput,
  type TrajectorySettleInput,
  type WorkspaceSettings,
} from "../shared/types.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDistDir = path.resolve(here, "../app/dist");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const ALLOWED_LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function parseHostname(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end !== -1 ? trimmed.slice(0, end + 1) : trimmed;
  }
  const colon = trimmed.lastIndexOf(":");
  return colon !== -1 ? trimmed.slice(0, colon) : trimmed;
}

function isAllowedOrigin(origin: string): boolean {
  const trimmed = origin.trim();
  if (!trimmed || trimmed === "null") return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "anvil:" && parsed.host === "app") return true;
    if (parsed.protocol === "http:") {
      return ALLOWED_LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
    }
    return false;
  } catch {
    return false;
  }
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function validateLocalRequest(
  req: http.IncomingMessage,
  authToken?: string,
): { ok: true } | { ok: false; status: number; error: string } {
  const host = req.headers.host;
  if (host) {
    const hostname = parseHostname(host);
    if (!ALLOWED_LOCAL_HOSTS.has(hostname)) {
      return { ok: false, status: 403, error: `Rejected unexpected Host header: ${hostname}` };
    }
  }

  const fetchSite = req.headers["sec-fetch-site"];
  if (fetchSite === "cross-site") {
    return { ok: false, status: 403, error: "Cross-site requests are not allowed." };
  }

  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.length > 0 && !isAllowedOrigin(origin)) {
    return { ok: false, status: 403, error: `Rejected unexpected Origin: ${origin}` };
  }

  const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  const method = req.method ?? "GET";
  if (
    authToken &&
    pathname.startsWith("/api/") &&
    !(pathname === "/api/health" && method === "GET")
  ) {
    const authHeader = req.headers.authorization;
    const match =
      typeof authHeader === "string" ? authHeader.match(/^Bearer\s+(.+)$/i) : null;
    if (!match || !tokensEqual(match[1].trim(), authToken)) {
      return { ok: false, status: 401, error: "Missing or invalid daemon auth token." };
    }
  }

  return { ok: true };
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody<T>(
  req: http.IncomingMessage,
  limitBytes = 8 * 1024 * 1024,
): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limitBytes) {
      throw new HttpError(413, "Request body too large");
    }
    chunks.push(buf);
  }
  if (total > 0) {
    const method = req.method ?? "GET";
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      if (!contentType.startsWith("application/json")) {
        throw new HttpError(
          415,
          "Content-Type must be application/json for request bodies.",
        );
      }
    }
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return (raw ? JSON.parse(raw) : {}) as T;
}

function serveStatic(
  res: http.ServerResponse,
  pathname: string,
): boolean {
  if (!fs.existsSync(appDistDir)) return false;
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  let target = path.resolve(appDistDir, rel);
  if (!target.startsWith(`${appDistDir}${path.sep}`) && target !== appDistDir) {
    return false;
  }
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    target = path.join(appDistDir, "index.html");
  }
  if (!fs.existsSync(target)) return false;
  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
  });
  fs.createReadStream(target).pipe(res);
  return true;
}

export interface AnvilServerOptions {
  dataDir?: string;
  secrets?: SecretBackend;
  mcpFetch?: FetchFn;
  authToken?: string;
  mcpManager?: McpClientManager;
  mlxManager?: MlxManager;
  digestDebounceMs?: number;
  peering?: AnvilPeering;
  peeringOptions?: Partial<AnvilPeeringOptions>;
  docSyncOptions?: Partial<DocSyncOptions>;
  disablePeriodicSync?: boolean;
}

interface ContextPackTarget {
  entityKey: "post" | "project";
  notFoundLabel: string;
  contextPack: string;
  pinnedSources: PinnedSource[];
  save: (nextPack: string, nextPinned: PinnedSource[]) => unknown;
}

async function handleContextPackAction(
  action: "status" | "pin" | "unpin" | "refresh",
  req: http.IncomingMessage,
  res: http.ServerResponse,
  target: ContextPackTarget,
  resolved: WorkspaceSettings,
  mcpManager: McpClientManager,
): Promise<void> {
  if (action === "status") {
    const status = await checkPinnedStaleness(
      target.pinnedSources,
      resolved.mcpServers,
      mcpManager,
    );
    sendJson(res, 200, status);
    return;
  }

  if (action === "pin") {
    const body = await readJsonBody<{
      kind: "mcp-resource" | "mcp-tool";
      title: string;
      serverId: string;
      resourceUri?: string;
      toolName?: string;
      toolArgs?: Record<string, unknown>;
      rawText?: string;
    }>(req);
    const server = resolved.mcpServers.find((s) => s.id === body.serverId);
    if (!server) {
      sendJson(res, 404, { error: `MCP server not found: ${body.serverId}` });
      return;
    }

    let sourceId = "";
    let sourceLabel = server.name;
    if (body.kind === "mcp-resource") {
      if (!body.resourceUri) {
        sendJson(res, 400, { error: "resourceUri is required" });
        return;
      }
      sourceId = `res:${server.id}:${hashContent(body.resourceUri)}`;
      sourceLabel = `${server.name} resource`;
    } else if (body.kind === "mcp-tool") {
      if (!body.toolName) {
        sendJson(res, 400, { error: "toolName is required" });
        return;
      }
      sourceId = `tool:${server.id}:${body.toolName}:${hashContent(JSON.stringify(body.toolArgs ?? {}))}`;
      sourceLabel = `${server.name}:${body.toolName}`;
    } else {
      sendJson(res, 400, { error: `Unsupported source kind: ${String(body.kind)}` });
      return;
    }

    const draftSource: PinnedSource = {
      id: sourceId,
      kind: body.kind,
      title: body.title,
      serverId: server.id,
      serverName: server.name,
      resourceUri: body.resourceUri,
      toolName: body.toolName,
      toolArgs: body.toolArgs,
    };
    const rawText =
      typeof body.rawText === "string"
        ? body.rawText
        : await fetchPinnedSource(draftSource, resolved.mcpServers, mcpManager);
    const distilled = await distillSourceContent({
      title: body.title,
      sourceLabel,
      rawText,
      settings: resolved,
    });
    const nextPack = upsertPinnedSection(
      target.contextPack,
      sourceId,
      body.title,
      sourceLabel,
      distilled,
    );
    const now = new Date().toISOString();
    const pinnedEntry: PinnedSource = {
      ...draftSource,
      pinnedAt: now,
      updatedAt: now,
      sourceHash: hashContent(rawText),
    };
    const nextPinned = [
      ...target.pinnedSources.filter((p) => p.id !== sourceId),
      pinnedEntry,
    ];
    const saved = target.save(nextPack, nextPinned);
    sendJson(res, 200, { [target.entityKey]: saved, pinned: pinnedEntry });
    return;
  }

  if (action === "unpin") {
    const body = await readJsonBody<{ sourceId: string }>(req);
    const nextPack = removePinnedSection(target.contextPack, body.sourceId);
    const nextPinned = target.pinnedSources.filter((p) => p.id !== body.sourceId);
    const saved = target.save(nextPack, nextPinned);
    sendJson(res, 200, { [target.entityKey]: saved });
    return;
  }

  // action === "refresh"
  const body = await readJsonBody<{ sourceIds?: string[] }>(req).catch(() => ({
    sourceIds: undefined as string[] | undefined,
  }));
  const targets = target.pinnedSources.filter((p) => {
    if (p.kind !== "mcp-resource" && p.kind !== "mcp-tool") return false;
    if (body.sourceIds && body.sourceIds.length > 0) {
      return body.sourceIds.includes(p.id);
    }
    return true;
  });

  let nextPack = target.contextPack;
  const refreshedIds: string[] = [];
  const errors: string[] = [];
  const updatedSources = new Map(target.pinnedSources.map((s) => [s.id, { ...s }]));
  for (const source of targets) {
    try {
      const rawText = await fetchPinnedSource(source, resolved.mcpServers, mcpManager);
      const sourceLabel =
        source.kind === "mcp-tool" && source.toolName
          ? `${source.serverName ?? source.serverId}:${source.toolName}`
          : `${source.serverName ?? source.serverId} resource`;
      const distilled = await distillSourceContent({
        title: source.title,
        sourceLabel,
        rawText,
        settings: resolved,
      });
      nextPack = upsertPinnedSection(
        nextPack,
        source.id,
        source.title,
        sourceLabel,
        distilled,
      );
      const entry = updatedSources.get(source.id);
      if (entry) {
        entry.sourceHash = hashContent(rawText);
        entry.updatedAt = new Date().toISOString();
      }
      refreshedIds.push(source.id);
    } catch (err) {
      errors.push(`${source.title}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const saved = target.save(nextPack, Array.from(updatedSources.values()));
  sendJson(res, 200, {
    [target.entityKey]: saved,
    refreshedIds,
    ...(errors.length > 0 ? { errors } : {}),
  });
}

function openSse(res: http.ServerResponse): (payload: unknown) => void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();
  return (payload: unknown) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
}

function mergeOverrideSettings(
  resolved: WorkspaceSettings,
  override?: Partial<WorkspaceSettings>,
): WorkspaceSettings {
  if (!override) return resolved;
  const providerConfigs: WorkspaceSettings["providerConfigs"] = {};
  const allKeys = new Set([
    ...Object.keys(resolved.providerConfigs),
    ...Object.keys(override.providerConfigs ?? {}),
  ]);
  for (const kind of allKeys) {
    const base = resolved.providerConfigs[kind] ?? {
      baseUrl: "",
      model: "",
      apiKey: "",
    };
    const incoming = override.providerConfigs?.[kind];
    providerConfigs[kind] = incoming
      ? {
          ...base,
          ...incoming,
          apiKey:
            typeof incoming.apiKey === "string" && incoming.apiKey.trim().length > 0
              ? incoming.apiKey.trim()
              : base.apiKey,
        }
      : { ...base };
  }
  const inlineModel = override.inlineModel
    ? {
        provider: override.inlineModel.provider,
        model:
          override.inlineModel.model?.trim() ||
          providerConfigs[override.inlineModel.provider]?.model ||
          resolved.inlineModel.model,
        ...(override.inlineModel.thinkingLevel
          ? { thinkingLevel: override.inlineModel.thinkingLevel }
          : resolved.inlineModel.thinkingLevel
            ? { thinkingLevel: resolved.inlineModel.thinkingLevel }
            : {}),
      }
    : override.activeProvider
      ? {
          provider: override.activeProvider,
          model:
            providerConfigs[override.activeProvider]?.model ||
            resolved.inlineModel.model,
          ...(resolved.inlineModel.thinkingLevel
            ? { thinkingLevel: resolved.inlineModel.thinkingLevel }
            : {}),
        }
      : resolved.inlineModel;
  const editorialModel = override.editorialModel
    ? {
        provider: override.editorialModel.provider,
        model:
          override.editorialModel.model?.trim() ||
          providerConfigs[override.editorialModel.provider]?.model ||
          resolved.editorialModel.model,
        ...(override.editorialModel.thinkingLevel
          ? { thinkingLevel: override.editorialModel.thinkingLevel }
          : resolved.editorialModel.thinkingLevel
            ? { thinkingLevel: resolved.editorialModel.thinkingLevel }
            : {}),
      }
    : resolved.editorialModel;
  return {
    ...resolved,
    activeProvider: inlineModel.provider,
    inlineModel,
    editorialModel,
    providerConfigs,
    coreTabPrompt:
      typeof override.coreTabPrompt === "string"
        ? override.coreTabPrompt
        : resolved.coreTabPrompt,
    voiceProfile: {
      ...resolved.voiceProfile,
      ...override.voiceProfile,
    },
  };
}

function postChatSqlitePath(dataDir: string, postId: string): string {
  return path.join(
    dataDir,
    "posts",
    path.basename(postId).replace(/[^a-zA-Z0-9._-]/g, ""),
    "pi-durable.sqlite",
  );
}

export function createAnvilServer(options?: AnvilServerOptions): http.Server {
  const dataDir = options?.dataDir ?? defaultDataDir();
  migrateProjectWorkspace(dataDir);
  const digestDebounceMs = options?.digestDebounceMs ?? 800;
  let serverClosed = false;
  const digestTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const digestInFlight = new Set<string>();
  const digestDirty = new Set<string>();

  const runProjectDigestRefresh = async (projectId: string): Promise<void> => {
    if (serverClosed) return;
    if (digestInFlight.has(projectId)) {
      digestDirty.add(projectId);
      return;
    }
    digestInFlight.add(projectId);
    try {
      const project = getProject(dataDir, projectId);
      if (!project) return;
      const notes = listResearchNotesFull(dataDir, projectId);
      if (notes.length === 0) {
        saveProjectContextPack(dataDir, projectId, "", { touchUpdatedAt: false });
        return;
      }
      const rt = await ensureModels().catch(() => null);
      const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
      const combined = buildCombinedResearchText(notes);
      const digest = await distillSourceContent({
        title: project.meta.name,
        sourceLabel: `${notes.length} project research note(s)`,
        rawText: combined,
        settings: resolved,
        ...(rt ? { models: rt.models } : {}),
      });
      if (serverClosed || !getProject(dataDir, projectId)) return;
      saveProjectContextPack(
        dataDir,
        projectId,
        upsertProjectResearchDigest("", digest),
        { touchUpdatedAt: false },
      );
    } catch {
      // Background digest refreshes never interrupt writing.
    } finally {
      digestInFlight.delete(projectId);
      if (!serverClosed && digestDirty.delete(projectId)) {
        scheduleProjectDigestRefresh(projectId, digestDebounceMs);
      }
    }
  };

  const scheduleProjectDigestRefresh = (
    projectId: string,
    delayMs = digestDebounceMs,
  ): void => {
    if (serverClosed) return;
    const prev = digestTimers.get(projectId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      digestTimers.delete(projectId);
      void runProjectDigestRefresh(projectId);
    }, delayMs);
    timer.unref?.();
    digestTimers.set(projectId, timer);
  };

  const authToken = options?.authToken ?? (process.env.ANVIL_DAEMON_TOKEN || undefined);
  let secretsPromise: Promise<SecretBackend> | null = options?.secrets
    ? Promise.resolve(options.secrets)
    : null;

  const getSecrets = (): Promise<SecretBackend> => {
    if (!secretsPromise) {
      secretsPromise = createKeychainSecrets();
    }
    return secretsPromise;
  };

  const mlxManager = options?.mlxManager ?? new MlxManager({ dataDir });

  const getDeviceId = deviceIdIn(path.join(dataDir, "device-id"));

  const peering =
    options?.peering ??
    new AnvilPeering({
      dataDir,
      deviceId: getDeviceId,
      getSecrets,
      ...options?.peeringOptions,
    });
  void peering.start().catch(() => {});

  let piRuntimePromise: Promise<{
    credentials: AnvilCredentialStore;
    models: MutableModels;
    providers: AnvilProviders;
  }> | null = null;

  const getPiRuntime = () => {
    if (!piRuntimePromise) {
      piRuntimePromise = (async () => {
        const secrets = await getSecrets();
        const { resolved } = await loadSettingsWithSecrets(dataDir, secrets);
        const credentials = new AnvilCredentialStore(secrets);
        const models = createAnvilModels({ credentials, settings: resolved });
        const providers = new AnvilProviders({
          models: () => models,
          credentials,
          deviceId: getDeviceId,
          mlxManager,
        });
        return { credentials, models, providers };
      })();
    }
    return piRuntimePromise;
  };

  const ensureMlxForSlot = async (
    settings: WorkspaceSettings,
    role: ModelSlotRole,
    mode: "await" | "background",
    signal?: AbortSignal,
  ): Promise<{ ready: boolean; reason?: string }> => {
    const cfg = resolveModelSlot(settings, role);
    if (cfg.provider !== "mlx-local") return { ready: true };
    const targetUrl = (cfg.baseUrl || DEFAULT_MLX_BASE_URL).trim().replace(/\/+$/, "");
    if (mode === "await") {
      await mlxManager.ensureStarted({
        baseUrl: targetUrl,
        model: cfg.model,
        signal,
      });
      return { ready: true };
    }
    const cur = mlxManager.currentStatus();
    if (
      cur.state === "running" &&
      cur.baseUrl === targetUrl &&
      (cur.model === cfg.model || cur.loadedModels.includes(cfg.model))
    ) {
      return { ready: true };
    }
    mlxManager.triggerBackgroundStart({
      baseUrl: targetUrl,
      model: cfg.model,
    });
    return { ready: false, reason: "mlx_starting" };
  };

  const harnessManager = new ChatHarnessManager(() => {
    if (!piRuntimePromise) {
      throw new Error("Pi models runtime is not initialized yet.");
    }
    return cachedModels!;
  });
  let cachedModels: MutableModels | null = null;
  const ensureModels = async () => {
    const rt = await getPiRuntime();
    cachedModels = rt.models;
    return rt;
  };

  const mcpManager =
    options?.mcpManager ?? new McpClientManager({ fetchImpl: options?.mcpFetch });

  const eventBus = new WorkspaceEventBus();
  const chatDirectory = new ChatDirectory(dataDir);
  const chatMoves = new ChatMoveCoordinator(dataDir);
  const settingsSync = new SettingsSync({
    dataDir,
    deviceId: getDeviceId,
  });
  let peerSync!: PeerSyncCoordinator;
  const docSync = new DocSync({
    dataDir,
    ...options?.docSyncOptions,
    onCommitted: (head) => {
      options?.docSyncOptions?.onCommitted?.(head);
      peerSync.notifyLocalDocsCommitted(head);
    },
  });
  peerSync = new PeerSyncCoordinator({
    dataDir,
    localMacId: getDeviceId,
    peering,
    docSync,
    settingsSync,
    chatDirectory,
    chatMoves,
    harnessManager,
    ensureModels,
    eventBus,
    mcpManager,
    getSecrets,
    disablePeriodicSync: options?.disablePeriodicSync,
  });

  const guardLocalChatWrite = (
    res: http.ServerResponse,
    projectId: string,
    threadId: string,
  ): boolean => {
    if (chatMoves.isHeld(projectId, threadId)) {
      sendJson(res, 409, {
        error: "This chat is currently being moved to another Mac.",
        moving: true,
      });
      return false;
    }
    const owner = peerSync.resolveChatOwner(projectId, threadId);
    if (owner.kind === "remote") {
      sendJson(res, 409, {
        error: `This chat lives on ${owner.macName}. Move it to this Mac to continue.`,
        remote: true,
        homeMacName: owner.macName,
      });
      return false;
    }
    return true;
  };

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    try {
      const check = validateLocalRequest(req, authToken);
      if (!check.ok) {
        sendJson(res, check.status, { error: check.error });
        return;
      }

      if (pathname === "/api/health" && method === "GET") {
        sendJson(res, 200, { ok: true, dataDir });
        return;
      }

      if (pathname === "/api/search" && method === "GET") {
        const q = parsedUrl.searchParams.get("q") ?? "";
        const projectId = parsedUrl.searchParams.get("projectId")?.trim() || undefined;
        const rawType = parsedUrl.searchParams.get("type")?.trim() || "";
        const validKinds = new Set<SearchResultKind>([
          "post",
          "research",
          "project",
          "chat",
        ]);
        const types = rawType
          ? rawType
              .split(",")
              .map((s) => s.trim() as SearchResultKind)
              .filter((k) => validKinds.has(k))
          : [];
        const rawLimit = Number(parsedUrl.searchParams.get("limit"));
        const limit =
          Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;
        const response = searchWorkspace(dataDir, {
          query: q,
          types: types.length > 0 ? types : undefined,
          projectId,
          limit,
          getProjectThreads: (pid) => peerSync.listMergedProjectThreads(pid),
        });
        sendJson(res, 200, response);
        return;
      }

      if (pathname === "/api/posts" && method === "GET") {
        sendJson(res, 200, { posts: listPosts(dataDir) });
        return;
      }

      if (pathname === "/api/posts" && method === "POST") {
        const body = await readJsonBody<{
          title?: string;
          projectId?: string;
          markdown?: string;
          contextPack?: string;
        }>(req);
        const created = createPost(dataDir, {
          title: body.title ?? "Untitled post",
          projectId: body.projectId,
          markdown: body.markdown,
          contextPack: body.contextPack,
        });
        peerSync.notifyLocalDocsChanged(`Create post: ${created.meta.title}`);
        sendJson(res, 201, { post: created });
        return;
      }

      // -----------------------------------------------------------------
      // Projects & Research API
      // -----------------------------------------------------------------
      if (pathname === "/api/projects" && method === "GET") {
        sendJson(res, 200, { projects: listProjects(dataDir) });
        return;
      }

      if (pathname === "/api/projects" && method === "POST") {
        const body = await readJsonBody<{
          name?: string;
          description?: string;
          contextPack?: string;
        }>(req);
        const project = createProject(dataDir, {
          name: body.name ?? "Untitled project",
          description: body.description,
          contextPack: body.contextPack,
        });
        peerSync.notifyLocalDocsChanged(`Create project: ${project.meta.name}`);
        sendJson(res, 201, { project });
        return;
      }

      const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projectMatch) {
        const projectId = decodeURIComponent(projectMatch[1]);
        if (method === "GET") {
          const project = getProject(dataDir, projectId);
          if (!project) {
            sendJson(res, 404, { error: "Project not found" });
            return;
          }
          sendJson(res, 200, {
            project: {
              ...project,
              chatThreads: peerSync.listMergedProjectThreads(projectId),
            },
          });
          return;
        }
        if (method === "PUT") {
          const body = await readJsonBody<{
            name?: string;
            description?: string;
            pinnedSources?: PinnedSource[];
          }>(req);
          const project = updateProject(dataDir, projectId, body);
          peerSync.notifyLocalDocsChanged(`Update project: ${project.meta.name}`);
          sendJson(res, 200, { project });
          return;
        }
        if (method === "DELETE") {
          if (projectId === INBOX_PROJECT_ID) {
            sendJson(res, 400, {
              error: "The default Inbox project cannot be deleted.",
            });
            return;
          }
          await harnessManager.closePrefix(`${projectId}:`);
          const ok = deleteProject(dataDir, projectId);
          if (ok) peerSync.notifyLocalDocsChanged(`Delete project: ${projectId}`);
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }
      }

      // -----------------------------------------------------------------
      // Project-scoped Multi-thread Chats & Ephemeral Attachments
      // -----------------------------------------------------------------
      const loadProjectChatInputs = (
        projectId: string,
        activeDocument?: ChatActiveDocumentContext,
      ) => {
        const project = getProject(dataDir, projectId);
        if (!project) return null;
        const projectPosts = listPosts(dataDir)
          .filter((p) => p.projectId === projectId)
          .map((p) => ({ id: p.id, title: p.title }));
        const researchNotes = listResearchNotesFull(dataDir, projectId);

        let activePostId: string | undefined;
        let activeTitle = project.meta.name;
        let activeMarkdown = "";
        let activeContextPack = "";

        if (activeDocument?.kind === "post") {
          const activePost = getPost(dataDir, activeDocument.postId);
          if (activePost && activePost.meta.projectId === projectId) {
            activePostId = activePost.meta.id;
            activeTitle = activePost.meta.title;
            activeMarkdown = activePost.markdown;
            activeContextPack = activePost.contextPack;
          }
        } else if (activeDocument?.kind === "research") {
          const activeNote = getResearchNote(dataDir, projectId, activeDocument.noteId);
          if (activeNote) {
            activeTitle = activeNote.title;
            activeMarkdown = activeNote.markdown;
          }
        }

        const siblingDrafts = projectPosts.filter((p) => p.id !== activePostId);
        const allowedPostIds = new Set(projectPosts.map((p) => p.id));

        return {
          project,
          projectContext: {
            id: project.meta.id,
            name: project.meta.name,
            contextPack: project.contextPack,
            researchNotes,
            siblingDrafts,
            posts: projectPosts,
          },
          activePostId,
          activeTitle,
          activeMarkdown,
          activeContextPack,
          readSiblingDraft: (draftId: string) => {
            if (!allowedPostIds.has(draftId)) return null;
            const sib = getPost(dataDir, draftId);
            if (!sib || sib.meta.projectId !== projectId) return null;
            return { title: sib.meta.title, markdown: sib.markdown };
          },
          readDraftAssetPath: (filename: string) => {
            if (activePostId) {
              const p = readAssetPath(dataDir, activePostId, filename);
              if (p) return p;
            }
            return readProjectAssetPath(dataDir, projectId, filename);
          },
          makeDirectResearchWrite:
            () =>
            async (writeInput: {
              action: "create_note" | "append_note" | "replace_note";
              noteId?: string;
              title: string;
              content: string;
              rationale: string;
            }): Promise<AppliedResearchWrite> => {
              const currentProject = getProject(dataDir, projectId);
              if (!currentProject) {
                throw new Error(`Project not found: ${projectId}`);
              }
              let existingNote = null;
              if (writeInput.action !== "create_note") {
                if (writeInput.noteId) {
                  existingNote = getResearchNote(dataDir, projectId, writeInput.noteId);
                } else {
                  const lower = writeInput.title.trim().toLowerCase();
                  const hit = currentProject.researchNotes.find(
                    (n) => n.title.trim().toLowerCase() === lower,
                  );
                  if (hit) {
                    existingNote = getResearchNote(dataDir, projectId, hit.id);
                  }
                }
              }
              const previousState = existingNote
                ? {
                    title: existingNote.title,
                    markdown: existingNote.markdown,
                    updatedAt: existingNote.updatedAt,
                  }
                : null;
              const applied = applyResearchUpdate(dataDir, projectId, {
                action: writeInput.action,
                noteId: existingNote?.id ?? writeInput.noteId,
                title: writeInput.title,
                content: writeInput.content,
                source: "chat",
              });
              scheduleProjectDigestRefresh(projectId);
              if (!applied.note) {
                throw new Error("Research write did not produce a note.");
              }
              return {
                id: randomUUID(),
                projectId,
                action: writeInput.action,
                noteId: applied.note.id,
                title: applied.note.title,
                rationale: writeInput.rationale,
                previousState,
                writtenUpdatedAt: applied.note.updatedAt,
                status: "applied",
              };
            },
        };
      };

      const projChatsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/chats$/);
      if (projChatsMatch) {
        const projectId = decodeURIComponent(projChatsMatch[1]);
        if (method === "GET") {
          if (!getProject(dataDir, projectId)) {
            sendJson(res, 404, { error: "Project not found" });
            return;
          }
          sendJson(res, 200, {
            threads: peerSync.listMergedProjectThreads(projectId),
          });
          return;
        }
        if (method === "POST") {
          const body = await readJsonBody<{ title?: string; originPostId?: string }>(req).catch(
            () => ({ title: undefined, originPostId: undefined }),
          );
          if (!getProject(dataDir, projectId)) {
            sendJson(res, 404, { error: "Project not found" });
            return;
          }
          const thread = createProjectChatThread(dataDir, projectId, body);
          peerSync.notifyLocalChatsChanged();
          sendJson(res, 201, {
            thread: {
              ...thread,
              meta: {
                ...thread.meta,
                homeMacId: getDeviceId().toLowerCase(),
                homeMacName: peering.selfName(),
                reachable: true,
                isRemote: false,
              },
            },
          });
          return;
        }
      }

      const projChatMoveMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/chats\/([^/]+)\/move$/,
      );
      if (projChatMoveMatch && method === "POST") {
        const projectId = decodeURIComponent(projChatMoveMatch[1]);
        const threadId = decodeURIComponent(projChatMoveMatch[2]);
        try {
          const thread = await peerSync.moveChatToHere(projectId, threadId);
          const rt = await ensureModels();
          const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
          const usage = await getPostChatUsage(
            harnessManager,
            `${projectId}:${threadId}`,
            projectChatSqlitePath(dataDir, projectId, threadId),
            resolved,
            rt.models,
            thread.messages,
          );
          sendJson(res, 200, { thread, usage });
        } catch (err) {
          if (err instanceof PeerSyncError) {
            sendJson(res, err.status, { error: err.message });
          } else {
            sendJson(res, 500, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return;
      }

      const projChatMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/chats\/([^/]+)$/,
      );
      if (projChatMatch) {
        const projectId = decodeURIComponent(projChatMatch[1]);
        const threadId = decodeURIComponent(projChatMatch[2]);
        const threadKey = `${projectId}:${threadId}`;
        if (method === "GET") {
          const owner = peerSync.resolveChatOwner(projectId, threadId);
          if (owner.kind === "remote") {
            if (!owner.reachable) {
              const fallbackMeta = owner.meta ?? {
                id: threadId,
                projectId,
                title: "Remote chat",
                createdAt: new Date(0).toISOString(),
                updatedAt: new Date(0).toISOString(),
                messageCount: 0,
                homeMacId: owner.macId,
                homeMacName: owner.macName,
                reachable: false,
                isRemote: true,
              };
              sendJson(res, 200, {
                thread: { meta: fallbackMeta, messages: [] },
                usage: null,
                offline: true,
              });
              return;
            }
            const remote = await peerSync.fetchRemoteChat(
              owner.macId,
              projectId,
              threadId,
            );
            if (!remote) {
              sendJson(res, 404, { error: "Chat thread not found" });
              return;
            }
            sendJson(res, 200, {
              thread: {
                meta: {
                  ...remote.meta,
                  homeMacId: owner.macId,
                  homeMacName: owner.macName,
                  reachable: true,
                  isRemote: true,
                },
                messages: remote.messages,
              },
              usage: null,
            });
            return;
          }
          const rt = await ensureModels();
          const thread = await harnessManager.getProjectThread(
            dataDir,
            projectId,
            threadId,
          );
          if (!thread) {
            sendJson(res, 404, { error: "Chat thread not found" });
            return;
          }
          const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
          const usage = await getPostChatUsage(
            harnessManager,
            threadKey,
            projectChatSqlitePath(dataDir, projectId, threadId),
            resolved,
            rt.models,
            thread.messages,
          );
          sendJson(res, 200, {
            thread: {
              ...thread,
              meta: {
                ...thread.meta,
                homeMacId: getDeviceId().toLowerCase(),
                homeMacName: peering.selfName(),
                reachable: true,
                isRemote: false,
              },
            },
            usage,
          });
          return;
        }
        if (method === "PATCH") {
          if (!guardLocalChatWrite(res, projectId, threadId)) return;
          const body = await readJsonBody<{ title?: string }>(req);
          const meta = updateProjectChatThread(dataDir, projectId, threadId, body);
          peerSync.notifyLocalChatsChanged();
          sendJson(res, 200, { meta });
          return;
        }
        if (method === "DELETE") {
          if (!guardLocalChatWrite(res, projectId, threadId)) return;
          await harnessManager.closePost(threadKey);
          const ok = deleteProjectChatThread(dataDir, projectId, threadId);
          if (ok) peerSync.notifyLocalChatsChanged();
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }
      }

      const projChatAttachMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/chats\/([^/]+)\/attachments\/([^/]+)$/,
      );
      if (projChatAttachMatch && method === "GET") {
        const projectId = decodeURIComponent(projChatAttachMatch[1]);
        const threadId = decodeURIComponent(projChatAttachMatch[2]);
        const filename = decodeURIComponent(projChatAttachMatch[3]);
        const filePath = readChatAttachmentPath(dataDir, projectId, threadId, filename);
        if (filePath) {
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, {
            "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
          });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
        const owner = peerSync.resolveChatOwner(projectId, threadId);
        if (owner.kind === "remote" && owner.reachable) {
          const remoteAtt = await peerSync.fetchRemoteAttachment(
            owner.macId,
            projectId,
            threadId,
            filename,
          );
          if (remoteAtt) {
            const ext = path.extname(filename).toLowerCase();
            res.writeHead(200, {
              "content-type": MIME_TYPES[ext] ?? remoteAtt.contentType,
              "content-length": String(remoteAtt.data.byteLength),
            });
            res.end(remoteAtt.data);
            return;
          }
        }
        sendJson(res, 404, { error: "Attachment not found" });
        return;
      }

      const projChatStreamMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/chats\/([^/]+)\/stream$/,
      );
      if (projChatStreamMatch && method === "POST") {
        const projectId = decodeURIComponent(projChatStreamMatch[1]);
        const threadId = decodeURIComponent(projChatStreamMatch[2]);
        if (!guardLocalChatWrite(res, projectId, threadId)) return;
        const rt = await ensureModels();
        const thread = await harnessManager.getProjectThread(
          dataDir,
          projectId,
          threadId,
        );
        if (!thread) {
          sendJson(res, 404, { error: "Chat thread not found" });
          return;
        }
        const ctxBundle = loadProjectChatInputs(projectId);
        if (!ctxBundle) {
          sendJson(res, 404, { error: "Project not found" });
          return;
        }
        const body = await readJsonBody<{
          content: string;
          activeDocument?: ChatActiveDocumentContext;
          attachments?: ChatAttachmentInput[];
        }>(req, 25 * 1024 * 1024);

        const activeBundle = body.activeDocument
          ? (loadProjectChatInputs(projectId, body.activeDocument) ?? ctxBundle)
          : ctxBundle;

        const incomingAttachments = Array.isArray(body.attachments)
          ? body.attachments
          : [];
        if (incomingAttachments.length > MAX_CHAT_ATTACHMENTS_PER_MESSAGE) {
          sendJson(res, 400, {
            error: `At most ${MAX_CHAT_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message.`,
          });
          return;
        }
        const savedAttachments: ChatAttachment[] = [];
        try {
          for (const att of incomingAttachments) {
            savedAttachments.push(
              saveChatAttachment(dataDir, projectId, threadId, att),
            );
          }
        } catch (err) {
          sendJson(res, 400, {
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }

        const { message: userMessage, threadMeta: afterUserMeta } =
          await harnessManager.appendProjectMessage(dataDir, projectId, threadId, {
            role: "user",
            content: body.content ?? "",
            attachments: savedAttachments,
          });

        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const threadKey = `${projectId}:${threadId}`;
        const storageFile = projectChatSqlitePath(dataDir, projectId, threadId);

        const controller = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        const writeSse = openSse(res);
        writeSse({ type: "user_message", userMessage, threadMeta: afterUserMeta });

        let replyContent = "";
        let replyThinking: string | undefined;
        let replyModel: string | undefined;
        let replyUsage: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["usage"];
        let proposedEdits: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedEdits"] = [];
        let proposedPostCreations: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedPostCreations"] = [];
        let proposedResearchUpdates: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedResearchUpdates"] = [];
        let appliedResearchWrites: AppliedResearchWrite[] = [];
        let proposedToolCalls: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedToolCalls"] = [];
        let toolTraces: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["toolTraces"] = [];
        harnessManager.markBusy(threadKey);
        try {
          await ensureMlxForSlot(resolved, "editorial", "await", controller.signal);
          const result = await runCritiqueChatWithMcp({
            settings: resolved,
            postId: activeBundle.activePostId,
            harnessKey: threadKey,
            postTitle: activeBundle.activeTitle,
            markdown: activeBundle.activeMarkdown,
            contextPack: activeBundle.activeContextPack,
            project: activeBundle.projectContext,
            activeDocument: body.activeDocument,
            history: thread.messages,
            userContent: userMessage.content,
            attachments: savedAttachments,
            mcpManager,
            mcpServers: resolved.mcpServers,
            models: rt.models,
            harnessManager,
            storageFile,
            readDraftAssetPath: activeBundle.readDraftAssetPath,
            hasAvailableAssets: hasProjectOrPostAssets(
              dataDir,
              projectId,
              activeBundle.activePostId,
            ),
            readAttachmentPath: (name) =>
              readChatAttachmentPath(dataDir, projectId, threadId, name),
            readAttachmentText: (name) =>
              readChatAttachmentText(dataDir, projectId, threadId, name),
            readSiblingDraft: activeBundle.readSiblingDraft,
            onDirectResearchWrite: activeBundle.makeDirectResearchWrite(),
            onEvent: (event) => writeSse(event),
            signal: controller.signal,
          });
          replyContent = result.content;
          replyThinking = result.thinking;
          replyModel = result.model;
          replyUsage = result.usage;
          proposedEdits = result.proposedEdits;
          proposedPostCreations = result.proposedPostCreations;
          proposedResearchUpdates = result.proposedResearchUpdates;
          appliedResearchWrites = result.appliedResearchWrites;
          proposedToolCalls = result.proposedToolCalls;
          toolTraces = result.toolTraces;
          rt.providers.clearError(resolveModelSlot(resolved, "editorial").provider);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if ((err as { name?: string })?.name !== "AbortError") {
            const recorded = rt.providers.recordError(
              resolveModelSlot(resolved, "editorial").provider,
              errMsg,
              "chat",
            );
            replyContent = `Could not reach chat provider: ${recorded.message}`;
          } else {
            replyContent = `Could not reach chat provider: ${errMsg}`;
          }
        } finally {
          harnessManager.markIdle(threadKey);
        }
        const { message: assistantMessage, threadMeta: finalMeta } =
          await harnessManager.appendProjectMessage(dataDir, projectId, threadId, {
            role: "assistant",
            content: replyContent,
            ...(replyThinking ? { thinking: replyThinking } : {}),
            ...(replyModel ? { model: replyModel } : {}),
            ...(replyUsage ? { usage: replyUsage } : {}),
            proposedEdits,
            proposedPostCreations,
            proposedResearchUpdates,
            appliedResearchWrites,
            proposedToolCalls,
            toolTraces,
          });
        const latestThread = await harnessManager.getProjectThread(
          dataDir,
          projectId,
          threadId,
        );
        const usage = await getPostChatUsage(
          harnessManager,
          threadKey,
          storageFile,
          resolved,
          rt.models,
          latestThread?.messages,
        );
        const updatedProject =
          appliedResearchWrites.length > 0 ? getProject(dataDir, projectId) : undefined;
        peerSync.notifyLocalChatsChanged();
        writeSse({
          type: "done",
          userMessage,
          assistantMessage,
          threadMeta: finalMeta,
          ...(updatedProject ? { project: updatedProject } : {}),
          usage,
        });
        res.end();
        return;
      }

      const projChatRetryMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/chats\/([^/]+)\/retry\/stream$/,
      );
      if (projChatRetryMatch && method === "POST") {
        const projectId = decodeURIComponent(projChatRetryMatch[1]);
        const threadId = decodeURIComponent(projChatRetryMatch[2]);
        if (!guardLocalChatWrite(res, projectId, threadId)) return;
        const body = await readJsonBody<{
          messageId: string;
          activeDocument?: ChatActiveDocumentContext;
        }>(req);
        const rt = await ensureModels();
        const truncated = await harnessManager.truncateProjectThreadForRetry(
          dataDir,
          projectId,
          threadId,
          body.messageId,
        );
        if (!truncated) {
          sendJson(res, 404, { error: "Message to retry not found" });
          return;
        }
        const activeBundle = loadProjectChatInputs(projectId, body.activeDocument);
        if (!activeBundle) {
          sendJson(res, 404, { error: "Project not found" });
          return;
        }
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const threadKey = `${projectId}:${threadId}`;
        const storageFile = projectChatSqlitePath(dataDir, projectId, threadId);

        const controller = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        const writeSse = openSse(res);

        // Reset the harness with a concise handoff of turns prior to the retried prompt
        // so the model generates a fresh answer without seeing the previous reply.
        const handoffLines = truncated.priorTurnsBeforeUser
          .filter((m) => m.kind !== "compaction")
          .slice(-12)
          .map((m) => `${m.role === "user" ? "Writer" : "Assistant"}: ${m.content.slice(0, 600)}`);
        await resetPostChat(
          harnessManager,
          threadKey,
          storageFile,
          handoffLines.length > 0 ? handoffLines.join("\n\n") : undefined,
        ).catch(() => {});

        let replyContent = "";
        let replyThinking: string | undefined;
        let replyModel: string | undefined;
        let replyUsage: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["usage"];
        let proposedEdits: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedEdits"] = [];
        let proposedPostCreations: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedPostCreations"] = [];
        let proposedResearchUpdates: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedResearchUpdates"] = [];
        let appliedResearchWrites: AppliedResearchWrite[] = [];
        let proposedToolCalls: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedToolCalls"] = [];
        let toolTraces: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["toolTraces"] = [];
        harnessManager.markBusy(threadKey);
        try {
          await ensureMlxForSlot(resolved, "editorial", "await", controller.signal);
          const result = await runCritiqueChatWithMcp({
            settings: resolved,
            postId: activeBundle.activePostId,
            harnessKey: threadKey,
            postTitle: activeBundle.activeTitle,
            markdown: activeBundle.activeMarkdown,
            contextPack: activeBundle.activeContextPack,
            project: activeBundle.projectContext,
            activeDocument: body.activeDocument,
            history: truncated.priorTurnsBeforeUser,
            userContent: truncated.retryUserMessage.content,
            attachments: truncated.retryUserMessage.attachments,
            mcpManager,
            mcpServers: resolved.mcpServers,
            models: rt.models,
            harnessManager,
            storageFile,
            readDraftAssetPath: activeBundle.readDraftAssetPath,
            hasAvailableAssets: hasProjectOrPostAssets(
              dataDir,
              projectId,
              activeBundle.activePostId,
            ),
            readAttachmentPath: (name) =>
              readChatAttachmentPath(dataDir, projectId, threadId, name),
            readAttachmentText: (name) =>
              readChatAttachmentText(dataDir, projectId, threadId, name),
            readSiblingDraft: activeBundle.readSiblingDraft,
            onDirectResearchWrite: activeBundle.makeDirectResearchWrite(),
            onEvent: (event) => writeSse(event),
            signal: controller.signal,
          });
          replyContent = result.content;
          replyThinking = result.thinking;
          replyModel = result.model;
          replyUsage = result.usage;
          proposedEdits = result.proposedEdits;
          proposedPostCreations = result.proposedPostCreations;
          proposedResearchUpdates = result.proposedResearchUpdates;
          appliedResearchWrites = result.appliedResearchWrites;
          proposedToolCalls = result.proposedToolCalls;
          toolTraces = result.toolTraces;
          rt.providers.clearError(resolveModelSlot(resolved, "editorial").provider);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if ((err as { name?: string })?.name !== "AbortError") {
            const recorded = rt.providers.recordError(
              resolveModelSlot(resolved, "editorial").provider,
              errMsg,
              "chat",
            );
            replyContent = `Could not reach chat provider: ${recorded.message}`;
          } else {
            replyContent = `Could not reach chat provider: ${errMsg}`;
          }
        } finally {
          harnessManager.markIdle(threadKey);
        }
        const { message: assistantMessage, threadMeta: finalMeta } =
          await harnessManager.appendProjectMessage(dataDir, projectId, threadId, {
            role: "assistant",
            content: replyContent,
            ...(replyThinking ? { thinking: replyThinking } : {}),
            ...(replyModel ? { model: replyModel } : {}),
            ...(replyUsage ? { usage: replyUsage } : {}),
            proposedEdits,
            proposedPostCreations,
            proposedResearchUpdates,
            appliedResearchWrites,
            proposedToolCalls,
            toolTraces,
          });
        const latestThread = await harnessManager.getProjectThread(
          dataDir,
          projectId,
          threadId,
        );
        const usage = await getPostChatUsage(
          harnessManager,
          threadKey,
          storageFile,
          resolved,
          rt.models,
          latestThread?.messages,
        );
        const updatedProject =
          appliedResearchWrites.length > 0 ? getProject(dataDir, projectId) : undefined;
        writeSse({
          type: "done",
          messages: latestThread?.messages ?? [...truncated.keptMessages, assistantMessage],
          assistantMessage,
          threadMeta: finalMeta,
          ...(updatedProject ? { project: updatedProject } : {}),
          usage,
        });
        res.end();
        return;
      }

      const projChatCompactMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/chats\/([^/]+)\/compact$/,
      );
      if (projChatCompactMatch && method === "POST") {
        const projectId = decodeURIComponent(projChatCompactMatch[1]);
        const threadId = decodeURIComponent(projChatCompactMatch[2]);
        if (!guardLocalChatWrite(res, projectId, threadId)) return;
        const rt = await ensureModels();
        const thread = await harnessManager.getProjectThread(
          dataDir,
          projectId,
          threadId,
        );
        if (!thread) {
          sendJson(res, 404, { error: "Chat thread not found" });
          return;
        }
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const body = await readJsonBody<{ instructions?: string }>(req).catch(() => ({
          instructions: undefined,
        }));
        const threadKey = `${projectId}:${threadId}`;
        const storageFile = projectChatSqlitePath(dataDir, projectId, threadId);
        const result = await compactPostChat(
          harnessManager,
          threadKey,
          storageFile,
          body.instructions,
        );
        if (result.compacted) {
          await harnessManager.appendProjectMessage(dataDir, projectId, threadId, {
            role: "assistant",
            kind: "compaction",
            content: "Context compacted",
          });
        }
        const latestThread = await harnessManager.getProjectThread(
          dataDir,
          projectId,
          threadId,
        );
        const usage = await getPostChatUsage(
          harnessManager,
          threadKey,
          storageFile,
          resolved,
          rt.models,
          latestThread?.messages,
        );
        sendJson(res, 200, {
          ok: true,
          compacted: result.compacted,
          messages: latestThread?.messages ?? thread.messages,
          usage,
        });
        return;
      }

      const projChatUsageMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/chats\/([^/]+)\/usage$/,
      );
      if (projChatUsageMatch && method === "GET") {
        const projectId = decodeURIComponent(projChatUsageMatch[1]);
        const threadId = decodeURIComponent(projChatUsageMatch[2]);
        const rt = await ensureModels();
        const thread = await harnessManager.getProjectThread(
          dataDir,
          projectId,
          threadId,
        );
        if (!thread) {
          sendJson(res, 404, { error: "Chat thread not found" });
          return;
        }
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const usage = await getPostChatUsage(
          harnessManager,
          `${projectId}:${threadId}`,
          projectChatSqlitePath(dataDir, projectId, threadId),
          resolved,
          rt.models,
          thread.messages,
        );
        sendJson(res, 200, usage);
        return;
      }

      const projChatProposalMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/chats\/([^/]+)\/proposals\/([^/]+)$/,
      );
      if (projChatProposalMatch && method === "PATCH") {
        const projectId = decodeURIComponent(projChatProposalMatch[1]);
        const threadId = decodeURIComponent(projChatProposalMatch[2]);
        const proposalId = decodeURIComponent(projChatProposalMatch[3]);
        if (!guardLocalChatWrite(res, projectId, threadId)) return;
        const body = await readJsonBody<{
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
        }>(req);
        await ensureModels();
        const updated = await harnessManager.updateProjectProposalStatus(
          dataDir,
          projectId,
          threadId,
          proposalId,
          body,
        );
        if (!updated) {
          sendJson(res, 404, { error: "Proposal not found" });
          return;
        }
        sendJson(res, 200, { messages: updated });
        return;
      }

      const projChatApprovePostMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/chats\/([^/]+)\/posts\/([^/]+)\/approve$/,
      );
      if (projChatApprovePostMatch && method === "POST") {
        const projectId = decodeURIComponent(projChatApprovePostMatch[1]);
        const threadId = decodeURIComponent(projChatApprovePostMatch[2]);
        const proposalId = decodeURIComponent(projChatApprovePostMatch[3]);
        if (!guardLocalChatWrite(res, projectId, threadId)) return;
        await ensureModels();
        const proposal = await harnessManager.findProjectPostCreation(
          dataDir,
          projectId,
          threadId,
          proposalId,
        );
        if (!proposal) {
          sendJson(res, 404, { error: "Post creation proposal not found" });
          return;
        }
        if (proposal.projectId !== projectId) {
          sendJson(res, 403, { error: "Cannot create a post outside the active project." });
          return;
        }
        const created = createPost(dataDir, {
          title: proposal.title,
          projectId,
          markdown: proposal.markdown,
        });
        peerSync.notifyLocalDocsChanged(`Create post from chat: ${created.meta.title}`);
        const messages = await harnessManager.updateProjectProposalStatus(
          dataDir,
          projectId,
          threadId,
          proposalId,
          { status: "created", createdPostId: created.meta.id },
        );
        sendJson(res, 201, { post: created, messages: messages ?? [] });
        return;
      }

      const projChatUndoWriteMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/chats\/([^/]+)\/research-writes\/([^/]+)\/undo$/,
      );
      if (projChatUndoWriteMatch && method === "POST") {
        const projectId = decodeURIComponent(projChatUndoWriteMatch[1]);
        const threadId = decodeURIComponent(projChatUndoWriteMatch[2]);
        const writeId = decodeURIComponent(projChatUndoWriteMatch[3]);
        if (!guardLocalChatWrite(res, projectId, threadId)) return;
        await ensureModels();
        const result = await harnessManager.undoProjectResearchWrite(
          dataDir,
          projectId,
          threadId,
          writeId,
        );
        if (!result.ok) {
          sendJson(res, result.status, {
            error: result.error,
            ...(result.manuallyEdited ? { manuallyEdited: true } : {}),
          });
          return;
        }
        scheduleProjectDigestRefresh(projectId);
        peerSync.notifyLocalDocsChanged(`Undo research write: ${writeId}`);
        sendJson(res, 200, result);
        return;
      }

      const projChatToolResolveMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/chats\/([^/]+)\/tool-calls\/([^/]+)\/resolve$/,
      );
      if (projChatToolResolveMatch && method === "POST") {
        const projectId = decodeURIComponent(projChatToolResolveMatch[1]);
        const threadId = decodeURIComponent(projChatToolResolveMatch[2]);
        const callId = decodeURIComponent(projChatToolResolveMatch[3]);
        if (!guardLocalChatWrite(res, projectId, threadId)) return;
        await ensureModels();
        const thread = await harnessManager.getProjectThread(
          dataDir,
          projectId,
          threadId,
        );
        if (!thread) {
          sendJson(res, 404, { error: "Chat thread not found" });
          return;
        }
        const body = await readJsonBody<{ decision: "approve" | "reject" }>(req);
        if (body.decision !== "approve" && body.decision !== "reject") {
          sendJson(res, 400, { error: "decision must be 'approve' or 'reject'" });
          return;
        }
        const liveResolved = harnessManager.resolveApproval(
          callId,
          body.decision === "approve",
        );
        if (liveResolved) {
          sendJson(res, 200, { ok: true, live: true, messages: thread.messages });
          return;
        }
        const call = await harnessManager.findProjectToolCall(
          dataDir,
          projectId,
          threadId,
          callId,
        );
        if (!call) {
          sendJson(res, 404, { error: "Tool call proposal not found" });
          return;
        }
        if (body.decision === "reject") {
          const messages = await harnessManager.updateProjectProposalStatus(
            dataDir,
            projectId,
            threadId,
            callId,
            { status: "rejected" },
          );
          sendJson(res, 200, { messages: messages ?? thread.messages });
          return;
        }
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const serverCfg = resolved.mcpServers.find((s) => s.id === call.serverId);
        if (!serverCfg) {
          sendJson(res, 404, { error: `MCP server not found: ${call.serverId}` });
          return;
        }
        let result: { text: string; isError: boolean };
        try {
          result = await mcpManager.callTool(serverCfg, call.toolName, call.arguments);
        } catch (err) {
          result = {
            text: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
        const messages = await harnessManager.updateProjectProposalStatus(
          dataDir,
          projectId,
          threadId,
          callId,
          {
            status: "approved",
            resultPreview: result.text.slice(0, 1200),
            isError: result.isError,
          },
        );
        sendJson(res, 200, { messages: messages ?? thread.messages, result });
        return;
      }

      const projAssetsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/assets$/);
      if (projAssetsMatch && method === "POST") {
        const projectId = decodeURIComponent(projAssetsMatch[1]);
        const body = await readJsonBody<{ filename: string; base64: string }>(
          req,
          20 * 1024 * 1024,
        );
        const data = Buffer.from(body.base64, "base64");
        const saved = saveProjectAsset(
          dataDir,
          projectId,
          body.filename || "image.png",
          data,
        );
        peerSync.notifyLocalAssetAdded();
        sendJson(res, 201, saved);
        return;
      }

      const projAssetFileMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/assets\/([^/]+)$/,
      );
      if (projAssetFileMatch && method === "GET") {
        const projectId = decodeURIComponent(projAssetFileMatch[1]);
        const filename = decodeURIComponent(projAssetFileMatch[2]);
        const filePath = readProjectAssetPath(dataDir, projectId, filename);
        if (!filePath) {
          sendJson(res, 404, { error: "Asset not found" });
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      const projPackMatch = pathname.match(/^\/api\/projects\/([^/]+)\/context-pack$/);
      if (projPackMatch && method === "PUT") {
        const projectId = decodeURIComponent(projPackMatch[1]);
        const body = await readJsonBody<{ contextPack: string }>(req);
        const project = saveProjectContextPack(dataDir, projectId, body.contextPack ?? "");
        peerSync.notifyLocalDocsChanged(`Update project context: ${projectId}`);
        sendJson(res, 200, { project });
        return;
      }

      const projDistillMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/context-pack\/distill$/,
      );
      if (projDistillMatch && method === "POST") {
        const projectId = decodeURIComponent(projDistillMatch[1]);
        const project = getProject(dataDir, projectId);
        if (!project) {
          sendJson(res, 404, { error: "Project not found" });
          return;
        }
        const notes = listResearchNotesFull(dataDir, projectId);
        if (notes.length === 0) {
          sendJson(res, 200, { project });
          return;
        }
        const rt = await ensureModels();
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        await ensureMlxForSlot(resolved, "editorial", "await").catch(() => {});
        const combined = notes
          .map((n) => `## ${n.title}\n${n.markdown}`)
          .join("\n\n");
        const digest = await distillSourceContent({
          title: project.meta.name,
          sourceLabel: `${notes.length} project research note(s)`,
          rawText: combined,
          settings: resolved,
          models: rt.models,
        });
        const nextPack = upsertProjectResearchDigest(project.contextPack, digest);
        const updated = saveProjectContextPack(dataDir, projectId, nextPack);
        sendJson(res, 200, { project: updated });
        return;
      }

      const projResearchMatch = pathname.match(/^\/api\/projects\/([^/]+)\/research$/);
      if (projResearchMatch) {
        const projectId = decodeURIComponent(projResearchMatch[1]);
        if (method === "GET") {
          sendJson(res, 200, { notes: listResearchNotes(dataDir, projectId) });
          return;
        }
        if (method === "POST") {
          const body = await readJsonBody<{
            title?: string;
            markdown?: string;
            source?: string;
          }>(req);
          const note = createResearchNote(dataDir, projectId, {
            title: body.title ?? "Untitled note",
            markdown: body.markdown,
            source: body.source,
          });
          scheduleProjectDigestRefresh(projectId);
          peerSync.notifyLocalDocsChanged(`Create research note: ${note.title}`);
          sendJson(res, 201, { note });
          return;
        }
      }

      const projApplyMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/research\/apply$/,
      );
      if (projApplyMatch && method === "POST") {
        const projectId = decodeURIComponent(projApplyMatch[1]);
        const body = await readJsonBody<{
          action: ResearchUpdateAction;
          noteId?: string;
          title: string;
          content: string;
          source?: string;
        }>(req);
        const applied = applyResearchUpdate(dataDir, projectId, {
          action: body.action,
          noteId: body.noteId,
          title: body.title,
          content: body.content,
          source: body.source,
        });
        scheduleProjectDigestRefresh(projectId);
        peerSync.notifyLocalDocsChanged(`Apply research update: ${body.title}`);
        sendJson(res, 200, applied);
        return;
      }

      const projNoteMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/research\/([^/]+)$/,
      );
      if (projNoteMatch) {
        const projectId = decodeURIComponent(projNoteMatch[1]);
        const noteId = decodeURIComponent(projNoteMatch[2]);
        if (method === "GET") {
          const note = getResearchNote(dataDir, projectId, noteId);
          if (!note) {
            sendJson(res, 404, { error: "Research note not found" });
            return;
          }
          sendJson(res, 200, { note });
          return;
        }
        if (method === "PUT") {
          const body = await readJsonBody<{
            title?: string;
            markdown?: string;
            expectedUpdatedAt?: string;
          }>(req);
          if (body.expectedUpdatedAt) {
            const existing = getResearchNote(dataDir, projectId, noteId);
            if (existing && existing.updatedAt !== body.expectedUpdatedAt) {
              sendJson(res, 409, {
                error: "This research note was updated on another Mac.",
                conflict: true,
                note: existing,
              });
              return;
            }
          }
          const note = saveResearchNote(dataDir, projectId, noteId, body);
          scheduleProjectDigestRefresh(projectId);
          peerSync.notifyLocalDocsChanged(`Update research note: ${note.title}`);
          sendJson(res, 200, { note });
          return;
        }
        if (method === "DELETE") {
          const ok = deleteResearchNote(dataDir, projectId, noteId);
          if (ok) {
            scheduleProjectDigestRefresh(projectId);
            peerSync.notifyLocalDocsChanged(`Delete research note: ${noteId}`);
          }
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }
      }

      const projCtxActionMatch = pathname.match(
        /^\/api\/projects\/([^/]+)\/context-pack\/(status|pin|unpin|refresh)$/,
      );
      if (projCtxActionMatch) {
        const projectId = decodeURIComponent(projCtxActionMatch[1]);
        const action = projCtxActionMatch[2] as "status" | "pin" | "unpin" | "refresh";
        const expectedMethod = action === "status" ? "GET" : "POST";
        if (method === expectedMethod) {
          const project = getProject(dataDir, projectId);
          if (!project) {
            sendJson(res, 404, { error: "Project not found" });
            return;
          }
          const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
          await handleContextPackAction(
            action,
            req,
            res,
            {
              entityKey: "project",
              notFoundLabel: "Project not found",
              contextPack: project.contextPack,
              pinnedSources: project.meta.pinnedSources,
              save: (nextPack, nextPinned) => {
                saveProjectContextPack(dataDir, projectId, nextPack);
                const updated = updateProject(dataDir, projectId, {
                  pinnedSources: nextPinned,
                });
                return { ...updated, contextPack: nextPack };
              },
            },
            resolved,
            mcpManager,
          );
          return;
        }
      }

      const postMatch = pathname.match(/^\/api\/posts\/([^/]+)$/);
      if (postMatch) {
        const postId = decodeURIComponent(postMatch[1]);
        if (method === "GET") {
          const post = getPost(dataDir, postId);
          if (!post) {
            sendJson(res, 404, { error: "Post not found" });
            return;
          }
          sendJson(res, 200, { post });
          return;
        }
        if (method === "DELETE") {
          await harnessManager.closePost(postId);
          const ok = deletePost(dataDir, postId);
          if (ok) peerSync.notifyLocalDocsChanged(`Delete post: ${postId}`);
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }
      }

      const draftMatch = pathname.match(/^\/api\/posts\/([^/]+)\/draft$/);
      if (draftMatch && method === "PUT") {
        const postId = decodeURIComponent(draftMatch[1]);
        const body = await readJsonBody<{
          title?: string;
          projectId?: string | null;
          markdown?: string;
          pinnedSources?: PostMeta["pinnedSources"];
          expectedUpdatedAt?: string;
        }>(req);
        if (body.expectedUpdatedAt) {
          const existing = getPost(dataDir, postId);
          if (existing && existing.meta.updatedAt !== body.expectedUpdatedAt) {
            sendJson(res, 409, {
              error: "This post was updated on another Mac.",
              conflict: true,
              post: existing,
            });
            return;
          }
        }
        const post = savePostDraft(dataDir, postId, body);
        peerSync.notifyLocalDocsChanged(`Update post: ${post.meta.title}`);
        sendJson(res, 200, { post });
        return;
      }

      const contextPackMatch = pathname.match(/^\/api\/posts\/([^/]+)\/context-pack$/);
      if (contextPackMatch && method === "PUT") {
        const postId = decodeURIComponent(contextPackMatch[1]);
        const body = await readJsonBody<{ contextPack: string }>(req);
        const post = saveContextPack(dataDir, postId, body.contextPack ?? "");
        peerSync.notifyLocalDocsChanged(`Update post context: ${postId}`);
        sendJson(res, 200, { post });
        return;
      }

      const postCtxActionMatch = pathname.match(
        /^\/api\/posts\/([^/]+)\/context-pack\/(status|pin|unpin|refresh)$/,
      );
      if (postCtxActionMatch) {
        const postId = decodeURIComponent(postCtxActionMatch[1]);
        const action = postCtxActionMatch[2] as "status" | "pin" | "unpin" | "refresh";
        const expectedMethod = action === "status" ? "GET" : "POST";
        if (method === expectedMethod) {
          const post = getPost(dataDir, postId);
          if (!post) {
            sendJson(res, 404, { error: "Post not found" });
            return;
          }
          const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
          await handleContextPackAction(
            action,
            req,
            res,
            {
              entityKey: "post",
              notFoundLabel: "Post not found",
              contextPack: post.contextPack,
              pinnedSources: post.meta.pinnedSources,
              save: (nextPack, nextPinned) => {
                saveContextPack(dataDir, postId, nextPack);
                const updated = savePostDraft(dataDir, postId, {
                  pinnedSources: nextPinned,
                });
                return { ...updated, contextPack: nextPack };
              },
            },
            resolved,
            mcpManager,
          );
          return;
        }
      }

      if (pathname === "/api/mcp/status" && method === "GET") {
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const servers = await mcpManager.listStatuses(resolved.mcpServers);
        sendJson(res, 200, { servers });
        return;
      }

      const mcpToolMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/tool$/);
      if (mcpToolMatch && method === "POST") {
        const serverId = decodeURIComponent(mcpToolMatch[1]);
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const server = resolved.mcpServers.find((s) => s.id === serverId);
        if (!server) {
          sendJson(res, 404, { error: `MCP server not found: ${serverId}` });
          return;
        }
        const body = await readJsonBody<{
          name: string;
          arguments?: Record<string, unknown>;
        }>(req);
        const result = await mcpManager.callTool(server, body.name, body.arguments ?? {});
        sendJson(res, 200, result);
        return;
      }

      const mcpResourceMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/resource$/);
      if (mcpResourceMatch && method === "POST") {
        const serverId = decodeURIComponent(mcpResourceMatch[1]);
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const server = resolved.mcpServers.find((s) => s.id === serverId);
        if (!server) {
          sendJson(res, 404, { error: `MCP server not found: ${serverId}` });
          return;
        }
        const body = await readJsonBody<{ uri: string }>(req);
        const text = await mcpManager.readResource(server, body.uri);
        sendJson(res, 200, { text });
        return;
      }

      const snapshotsMatch = pathname.match(/^\/api\/posts\/([^/]+)\/snapshots$/);
      if (snapshotsMatch) {
        const postId = decodeURIComponent(snapshotsMatch[1]);
        if (method === "GET") {
          sendJson(res, 200, { snapshots: listSnapshots(dataDir, postId) });
          return;
        }
        if (method === "POST") {
          const body = await readJsonBody<{ name?: string }>(req);
          const snapshot = createSnapshot(dataDir, postId, body.name ?? "Checkpoint");
          peerSync.notifyLocalDocsChanged(`Create snapshot: ${snapshot.name}`);
          sendJson(res, 201, { snapshot });
          return;
        }
      }

      const restoreMatch = pathname.match(
        /^\/api\/posts\/([^/]+)\/snapshots\/([^/]+)\/restore$/,
      );
      if (restoreMatch && method === "POST") {
        const postId = decodeURIComponent(restoreMatch[1]);
        const snapshotId = decodeURIComponent(restoreMatch[2]);
        const post = restoreSnapshot(dataDir, postId, snapshotId);
        peerSync.notifyLocalDocsChanged(`Restore snapshot: ${snapshotId}`);
        sendJson(res, 200, { post });
        return;
      }

      const chatStreamMatch = pathname.match(/^\/api\/posts\/([^/]+)\/chat\/stream$/);
      if (chatStreamMatch && method === "POST") {
        const postId = decodeURIComponent(chatStreamMatch[1]);
        const post = getPost(dataDir, postId);
        if (!post) {
          sendJson(res, 404, { error: "Post not found" });
          return;
        }
        const body = await readJsonBody<{ content: string }>(req);
        const userMessage = appendChatMessage(dataDir, postId, {
          role: "user",
          content: body.content ?? "",
        });
        const rt = await ensureModels();
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        let projectContext:
          | {
              id: string;
              name: string;
              contextPack: string;
              researchNotes: ReturnType<typeof listResearchNotesFull>;
              siblingDrafts: Array<{ id: string; title: string }>;
            }
          | undefined;
        if (post.meta.projectId) {
          const project = getProject(dataDir, post.meta.projectId);
          if (project) {
            const siblingDrafts = listPosts(dataDir)
              .filter((p) => p.projectId === project.meta.id && p.id !== post.meta.id)
              .map((p) => ({ id: p.id, title: p.title }));
            projectContext = {
              id: project.meta.id,
              name: project.meta.name,
              contextPack: project.contextPack,
              researchNotes: listResearchNotesFull(dataDir, project.meta.id),
              siblingDrafts,
            };
          }
        }
        const controller = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        const writeSse = openSse(res);
        writeSse({ type: "user_message", userMessage });

        const storageFile = postChatSqlitePath(dataDir, postId);

        let replyContent = "";
        let replyThinking: string | undefined;
        let replyModel: string | undefined;
        let replyUsage: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["usage"];
        let proposedEdits: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedEdits"] = [];
        let proposedResearchUpdates: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedResearchUpdates"] = [];
        let proposedToolCalls: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedToolCalls"] = [];
        let toolTraces: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["toolTraces"] = [];
        try {
          await ensureMlxForSlot(resolved, "editorial", "await", controller.signal);
          const result = await runCritiqueChatWithMcp({
            settings: resolved,
            postId,
            postTitle: post.meta.title,
            markdown: post.markdown,
            contextPack: post.contextPack,
            project: projectContext,
            history: post.chatMessages,
            userContent: userMessage.content,
            mcpManager,
            mcpServers: resolved.mcpServers,
            models: rt.models,
            harnessManager,
            storageFile,
            readDraftAssetPath: (filename) => readAssetPath(dataDir, postId, filename),
            hasAvailableAssets: hasProjectOrPostAssets(
              dataDir,
              post.meta.projectId ?? INBOX_PROJECT_ID,
              postId,
            ),
            readSiblingDraft: (draftId) => {
              const sib = getPost(dataDir, draftId);
              return sib ? { title: sib.meta.title, markdown: sib.markdown } : null;
            },
            onEvent: (event) => writeSse(event),
            signal: controller.signal,
          });
          replyContent = result.content;
          replyThinking = result.thinking;
          replyModel = result.model;
          replyUsage = result.usage;
          proposedEdits = result.proposedEdits;
          proposedResearchUpdates = result.proposedResearchUpdates;
          proposedToolCalls = result.proposedToolCalls;
          toolTraces = result.toolTraces;
          rt.providers.clearError(resolveModelSlot(resolved, "editorial").provider);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if ((err as { name?: string })?.name !== "AbortError") {
            const recorded = rt.providers.recordError(
              resolveModelSlot(resolved, "editorial").provider,
              errMsg,
              "chat",
            );
            replyContent = `Could not reach chat provider: ${recorded.message}`;
          } else {
            replyContent = `Could not reach chat provider: ${errMsg}`;
          }
        }
        const assistantMessage = appendChatMessage(dataDir, postId, {
          role: "assistant",
          content: replyContent,
          ...(replyThinking ? { thinking: replyThinking } : {}),
          ...(replyModel ? { model: replyModel } : {}),
          ...(replyUsage ? { usage: replyUsage } : {}),
          proposedEdits,
          proposedResearchUpdates,
          proposedToolCalls,
          toolTraces,
        });
        writeSse({ type: "done", userMessage, assistantMessage });
        res.end();
        return;
      }

      const chatCompactMatch = pathname.match(/^\/api\/posts\/([^/]+)\/chat\/compact$/);
      if (chatCompactMatch && method === "POST") {
        const postId = decodeURIComponent(chatCompactMatch[1]);
        const post = getPost(dataDir, postId);
        if (!post) {
          sendJson(res, 404, { error: "Post not found" });
          return;
        }
        await ensureModels();
        const body = await readJsonBody<{ instructions?: string }>(req).catch(() => ({
          instructions: undefined,
        }));
        const result = await compactPostChat(
          harnessManager,
          postId,
          postChatSqlitePath(dataDir, postId),
          body.instructions,
        );
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const chatResetMatch = pathname.match(/^\/api\/posts\/([^/]+)\/chat\/reset$/);
      if (chatResetMatch && method === "POST") {
        const postId = decodeURIComponent(chatResetMatch[1]);
        const post = getPost(dataDir, postId);
        if (!post) {
          sendJson(res, 404, { error: "Post not found" });
          return;
        }
        await ensureModels();
        const body = await readJsonBody<{ handoff?: string }>(req).catch(() => ({
          handoff: undefined,
        }));
        await resetPostChat(
          harnessManager,
          postId,
          postChatSqlitePath(dataDir, postId),
          body.handoff,
        );
        sendJson(res, 200, { ok: true });
        return;
      }

      const chatUsageMatch = pathname.match(/^\/api\/posts\/([^/]+)\/chat\/usage$/);
      if (chatUsageMatch && method === "GET") {
        const postId = decodeURIComponent(chatUsageMatch[1]);
        const post = getPost(dataDir, postId);
        if (!post) {
          sendJson(res, 404, { error: "Post not found" });
          return;
        }
        const rt = await ensureModels();
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const usage = await getPostChatUsage(
          harnessManager,
          postId,
          postChatSqlitePath(dataDir, postId),
          resolved,
          rt.models,
        );
        sendJson(res, 200, usage);
        return;
      }

      const chatMatch = pathname.match(/^\/api\/posts\/([^/]+)\/chat$/);
      if (chatMatch && method === "POST") {
        const postId = decodeURIComponent(chatMatch[1]);
        const post = getPost(dataDir, postId);
        if (!post) {
          sendJson(res, 404, { error: "Post not found" });
          return;
        }
        const body = await readJsonBody<{ content: string }>(req);
        const userMessage = appendChatMessage(dataDir, postId, {
          role: "user",
          content: body.content ?? "",
        });
        const rt = await ensureModels();
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        let projectContext:
          | {
              id: string;
              name: string;
              contextPack: string;
              researchNotes: ReturnType<typeof listResearchNotesFull>;
              siblingDrafts: Array<{ id: string; title: string }>;
            }
          | undefined;
        if (post.meta.projectId) {
          const project = getProject(dataDir, post.meta.projectId);
          if (project) {
            const siblingDrafts = listPosts(dataDir)
              .filter((p) => p.projectId === project.meta.id && p.id !== post.meta.id)
              .map((p) => ({ id: p.id, title: p.title }));
            projectContext = {
              id: project.meta.id,
              name: project.meta.name,
              contextPack: project.contextPack,
              researchNotes: listResearchNotesFull(dataDir, project.meta.id),
              siblingDrafts,
            };
          }
        }
        const storageDir = path.join(
          dataDir,
          "posts",
          path.basename(postId).replace(/[^a-zA-Z0-9._-]/g, ""),
          "pi-durable",
        );
        let replyContent = "";
        let replyThinking: string | undefined;
        let replyModel: string | undefined;
        let replyUsage: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["usage"];
        let proposedEdits: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedEdits"] = [];
        let proposedResearchUpdates: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedResearchUpdates"] = [];
        let proposedToolCalls: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["proposedToolCalls"] = [];
        let toolTraces: Awaited<ReturnType<typeof runCritiqueChatWithMcp>>["toolTraces"] = [];
        try {
          await ensureMlxForSlot(resolved, "editorial", "await");
          const result = await runCritiqueChatWithMcp({
            settings: resolved,
            postId,
            postTitle: post.meta.title,
            markdown: post.markdown,
            contextPack: post.contextPack,
            project: projectContext,
            history: post.chatMessages,
            userContent: userMessage.content,
            mcpManager,
            mcpServers: resolved.mcpServers,
            models: rt.models,
            storageDir,
            readDraftAssetPath: (filename) => readAssetPath(dataDir, postId, filename),
            hasAvailableAssets: hasProjectOrPostAssets(
              dataDir,
              post.meta.projectId ?? INBOX_PROJECT_ID,
              postId,
            ),
            readSiblingDraft: (draftId) => {
              const sib = getPost(dataDir, draftId);
              return sib ? { title: sib.meta.title, markdown: sib.markdown } : null;
            },
          });
          replyContent = result.content;
          replyThinking = result.thinking;
          replyModel = result.model;
          replyUsage = result.usage;
          proposedEdits = result.proposedEdits;
          proposedResearchUpdates = result.proposedResearchUpdates;
          proposedToolCalls = result.proposedToolCalls;
          toolTraces = result.toolTraces;
          rt.providers.clearError(resolveModelSlot(resolved, "editorial").provider);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if ((err as { name?: string })?.name !== "AbortError") {
            const recorded = rt.providers.recordError(
              resolveModelSlot(resolved, "editorial").provider,
              errMsg,
              "chat",
            );
            replyContent = `Could not reach chat provider: ${recorded.message}`;
          } else {
            replyContent = `Could not reach chat provider: ${errMsg}`;
          }
        }
        const assistantMessage = appendChatMessage(dataDir, postId, {
          role: "assistant",
          content: replyContent,
          ...(replyThinking ? { thinking: replyThinking } : {}),
          ...(replyModel ? { model: replyModel } : {}),
          ...(replyUsage ? { usage: replyUsage } : {}),
          proposedEdits,
          proposedResearchUpdates,
          proposedToolCalls,
          toolTraces,
        });
        sendJson(res, 200, { userMessage, assistantMessage });
        return;
      }

      const chatProposalMatch = pathname.match(
        /^\/api\/posts\/([^/]+)\/chat\/proposals\/([^/]+)$/,
      );
      if (chatProposalMatch && method === "PATCH") {
        const postId = decodeURIComponent(chatProposalMatch[1]);
        const proposalId = decodeURIComponent(chatProposalMatch[2]);
        const body = await readJsonBody<{
          status: "pending" | "accepted" | "rejected" | "applied" | "dismissed" | "approved";
          appliedTarget?: { projectId: string; noteId?: string };
        }>(req);
        const updated = updateChatProposalStatus(dataDir, postId, proposalId, {
          status: body.status,
          appliedTarget: body.appliedTarget,
        });
        if (!updated) {
          sendJson(res, 404, { error: "Proposal not found" });
          return;
        }
        sendJson(res, 200, { chatMessages: updated });
        return;
      }

      const chatToolResolveMatch = pathname.match(
        /^\/api\/posts\/([^/]+)\/chat\/tool-calls\/([^/]+)\/resolve$/,
      );
      if (chatToolResolveMatch && method === "POST") {
        const postId = decodeURIComponent(chatToolResolveMatch[1]);
        const callId = decodeURIComponent(chatToolResolveMatch[2]);
        const post = getPost(dataDir, postId);
        if (!post) {
          sendJson(res, 404, { error: "Post not found" });
          return;
        }
        const body = await readJsonBody<{ decision: "approve" | "reject" }>(req);
        if (body.decision !== "approve" && body.decision !== "reject") {
          sendJson(res, 400, { error: "decision must be 'approve' or 'reject'" });
          return;
        }
        // Live parked tool call inside running pi-durable Harness: wake and continue turn.
        const liveResolved = harnessManager.resolveApproval(
          callId,
          body.decision === "approve",
        );
        if (liveResolved) {
          sendJson(res, 200, { ok: true, live: true, chatMessages: post.chatMessages });
          return;
        }
        const call = findChatToolCall(dataDir, postId, callId);
        if (!call) {
          sendJson(res, 404, { error: "Tool call proposal not found" });
          return;
        }
        if (body.decision === "reject") {
          const chatMessages = updateChatProposalStatus(dataDir, postId, callId, {
            status: "rejected",
          });
          sendJson(res, 200, { chatMessages: chatMessages ?? post.chatMessages });
          return;
        }

        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const serverCfg = resolved.mcpServers.find((s) => s.id === call.serverId);
        if (!serverCfg) {
          sendJson(res, 404, { error: `MCP server not found: ${call.serverId}` });
          return;
        }
        let result: { text: string; isError: boolean };
        try {
          result = await mcpManager.callTool(serverCfg, call.toolName, call.arguments);
        } catch (err) {
          result = {
            text: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
        const updatedMessages = updateChatProposalStatus(dataDir, postId, callId, {
          status: "approved",
          resultPreview: result.text.slice(0, 1200),
          isError: result.isError,
        });
        sendJson(res, 200, {
          chatMessages: updatedMessages ?? post.chatMessages,
          result,
        });
        return;
      }

      const assetsMatch = pathname.match(/^\/api\/posts\/([^/]+)\/assets$/);
      if (assetsMatch && method === "POST") {
        const postId = decodeURIComponent(assetsMatch[1]);
        const body = await readJsonBody<{ filename: string; base64: string }>(
          req,
          20 * 1024 * 1024,
        );
        const data = Buffer.from(body.base64, "base64");
        const saved = saveAsset(dataDir, postId, body.filename || "image.png", data);
        peerSync.notifyLocalAssetAdded();
        sendJson(res, 201, saved);
        return;
      }

      const assetFileMatch = pathname.match(/^\/api\/posts\/([^/]+)\/assets\/([^/]+)$/);
      if (assetFileMatch && method === "GET") {
        const postId = decodeURIComponent(assetFileMatch[1]);
        const filename = decodeURIComponent(assetFileMatch[2]);
        const filePath = readAssetPath(dataDir, postId, filename);
        if (!filePath) {
          sendJson(res, 404, { error: "Asset not found" });
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      // -----------------------------------------------------------------
      // Pi-native Providers & Model Catalog API
      // -----------------------------------------------------------------
      if (pathname === "/api/providers" && method === "GET") {
        const rt = await ensureModels();
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const providers = await rt.providers.list(resolved);
        sendJson(res, 200, { providers });
        return;
      }

      if (pathname === "/api/models" && method === "GET") {
        const rt = await ensureModels();
        const configuredOnly = parsedUrl.searchParams.get("configuredOnly") === "1";
        const provider = parsedUrl.searchParams.get("provider") ?? undefined;
        const models = await rt.providers.listModels({ configuredOnly, provider });
        sendJson(res, 200, { models });
        return;
      }

      if (pathname === "/api/providers/refresh" && method === "POST") {
        const rt = await ensureModels();
        const body = await readJsonBody<{ providerId?: string }>(req).catch(() => ({
          providerId: undefined,
        }));
        const { errors } = await rt.providers.refresh(body.providerId);
        const models = await rt.providers.listModels();
        sendJson(res, 200, { models, errors });
        return;
      }

      const providerConnectMatch = pathname.match(/^\/api\/providers\/([^/]+)\/connect$/);
      if (providerConnectMatch && method === "POST") {
        const providerId = decodeURIComponent(providerConnectMatch[1]);
        const rt = await ensureModels();
        const body = await readJsonBody<{
          apiKey?: string;
          env?: Record<string, string>;
          baseUrl?: string;
          model?: string;
          verify?: boolean;
        }>(req);

        const secrets = await getSecrets();
        const currentBundle = await loadSettingsWithSecrets(dataDir, secrets);
        const patch: Partial<WorkspaceSettings> = {};
        if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
          const prevCfg = currentBundle.resolved.providerConfigs[providerId] ?? {
            baseUrl: "",
            model: "",
            apiKey: "",
          };
          patch.providerConfigs = {
            ...currentBundle.publicSettings.providerConfigs,
            [providerId]: {
              ...prevCfg,
              apiKey: "",
              baseUrl: body.baseUrl.trim(),
              ...(typeof body.model === "string" && body.model.trim()
                ? { model: body.model.trim() }
                : {}),
            },
          };
          patch.customEndpoints = {
            ...currentBundle.resolved.customEndpoints,
            [providerId]: {
              baseUrl: body.baseUrl.trim(),
              ...(typeof body.model === "string" && body.model.trim()
                ? { model: body.model.trim() }
                : {}),
            },
          };
        }

        if (Object.keys(patch).length > 0) {
          const updated = await saveSettingsWithSecrets(dataDir, secrets, patch);
          registerCustomAnvilProviders(rt.models, updated.resolved);
        }

        const hasApiKey = typeof body.apiKey === "string" && body.apiKey.trim().length > 0;
        const hasEnv =
          body.env &&
          typeof body.env === "object" &&
          Object.values(body.env).some((v) => typeof v === "string" && v.trim().length > 0);

        if (hasApiKey || hasEnv) {
          await rt.providers.connectKey(providerId, body.apiKey ?? "", {
            verify: body.verify,
            env: body.env,
          });
        } else if (providerId === "mlx-local") {
          await rt.providers.refresh(providerId).catch(() => {});
        }

        const nextBundle = await loadSettingsWithSecrets(dataDir, secrets);
        const providers = await rt.providers.list(nextBundle.resolved);
        const models = await rt.providers.listModels();
        sendJson(res, 200, {
          provider: providers.find((p) => p.id === providerId) ?? null,
          providers,
          models,
          settings: nextBundle.publicSettings,
          secretStatus: nextBundle.secretStatus,
        });
        return;
      }

      const providerVerifyMatch = pathname.match(/^\/api\/providers\/([^/]+)\/verify$/);
      if (providerVerifyMatch && method === "POST") {
        const providerId = decodeURIComponent(providerVerifyMatch[1]);
        const rt = await ensureModels();
        const body = await readJsonBody<{ model?: string }>(req).catch(() => ({
          model: undefined,
        }));
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const baseUrl =
          resolved.customEndpoints?.[providerId]?.baseUrl ??
          resolved.providerConfigs?.[providerId]?.baseUrl;
        const inlineCfg = resolveModelSlot(resolved, "inline");
        const editorialCfg = resolveModelSlot(resolved, "editorial");
        const modelId =
          body.model?.trim() ||
          (inlineCfg.provider === providerId ? inlineCfg.model : undefined) ||
          (editorialCfg.provider === providerId ? editorialCfg.model : undefined);
        const result = await rt.providers.verify(providerId, { modelId, baseUrl });
        const providers = await rt.providers.list(resolved);
        sendJson(res, 200, { ...result, providers });
        return;
      }

      const providerDisconnectMatch = pathname.match(/^\/api\/providers\/([^/]+)\/disconnect$/);
      if (providerDisconnectMatch && method === "POST") {
        const providerId = decodeURIComponent(providerDisconnectMatch[1]);
        const rt = await ensureModels();
        await rt.providers.disconnect(providerId);
        const nextBundle = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const providers = await rt.providers.list(nextBundle.resolved);
        const models = await rt.providers.listModels();
        sendJson(res, 200, {
          providers,
          models,
          secretStatus: nextBundle.secretStatus,
        });
        return;
      }

      const providerSignInMatch = pathname.match(/^\/api\/providers\/([^/]+)\/signin$/);
      if (providerSignInMatch && method === "POST") {
        const providerId = decodeURIComponent(providerSignInMatch[1]);
        const rt = await ensureModels();
        const body = await readJsonBody<{ enterpriseDomain?: string }>(req).catch(
          () => ({ enterpriseDomain: undefined }),
        );
        const result = await rt.providers.signIn(providerId, {
          enterpriseDomain: body.enterpriseDomain,
        });
        sendJson(res, 200, result);
        return;
      }

      const providerCancelMatch = pathname.match(/^\/api\/providers\/([^/]+)\/signin\/cancel$/);
      if (providerCancelMatch && method === "POST") {
        const providerId = decodeURIComponent(providerCancelMatch[1]);
        const rt = await ensureModels();
        rt.providers.cancelSignIn(providerId);
        sendJson(res, 200, { ok: true });
        return;
      }

      const providerFinishMatch = pathname.match(/^\/api\/providers\/([^/]+)\/signin\/finish$/);
      if (providerFinishMatch && method === "POST") {
        const providerId = decodeURIComponent(providerFinishMatch[1]);
        const rt = await ensureModels();
        const body = await readJsonBody<{ code: string }>(req);
        rt.providers.finishSignIn(providerId, body.code ?? "");
        sendJson(res, 200, { ok: true });
        return;
      }

      const providerStatusMatch = pathname.match(/^\/api\/providers\/([^/]+)\/signin\/status$/);
      if (providerStatusMatch && method === "GET") {
        const providerId = decodeURIComponent(providerStatusMatch[1]);
        const rt = await ensureModels();
        const signIn = rt.providers.getSignInStatus(providerId);
        const check = await rt.models.checkAuth(providerId).catch(() => undefined);
        sendJson(res, 200, {
          ...signIn,
          connected: Boolean(check),
        });
        return;
      }

      if (pathname === "/api/settings" && method === "GET") {
        const bundle = await loadSettingsWithSecrets(dataDir, await getSecrets());
        sendJson(res, 200, {
          settings: bundle.publicSettings,
          secretStatus: bundle.secretStatus,
        });
        return;
      }

      if (pathname === "/api/settings" && method === "PUT") {
        const body = await readJsonBody<
          Partial<WorkspaceSettings> & { clearSecrets?: ClearSecretsInput }
        >(req);
        const { clearSecrets, ...settingsPatch } = body;
        const secrets = await getSecrets();
        const prevBundle = await loadSettingsWithSecrets(dataDir, secrets);
        const bundle = await saveSettingsWithSecrets(
          dataDir,
          secrets,
          settingsPatch,
          clearSecrets,
        );
        peerSync.notifyLocalSettingsChanged(
          prevBundle.publicSettings,
          bundle.publicSettings,
        );
        const rt = await ensureModels();
        rt.credentials.invalidate();
        registerCustomAnvilProviders(rt.models, bundle.resolved);
        await mcpManager.syncServers(bundle.resolved.mcpServers);
        // If either slot switched to a different MLX model or endpoint while running/starting, restart cleanly.
        const mlxCur = mlxManager.currentStatus();
        if (mlxCur.state === "running" || mlxCur.state === "starting") {
          let targetSlotRole: "inline" | "editorial" | null = null;
          if (
            settingsPatch.inlineModel?.provider === "mlx-local" &&
            !settingsPatch.editorialModel
          ) {
            targetSlotRole = "inline";
          } else if (
            settingsPatch.editorialModel?.provider === "mlx-local" &&
            !settingsPatch.inlineModel
          ) {
            targetSlotRole = "editorial";
          } else if (bundle.resolved.editorialModel.provider === "mlx-local") {
            targetSlotRole = "editorial";
          } else if (bundle.resolved.inlineModel.provider === "mlx-local") {
            targetSlotRole = "inline";
          }
          if (targetSlotRole) {
            const mlxCfg = resolveModelSlot(bundle.resolved, targetSlotRole);
            const targetBaseUrl = (mlxCfg.baseUrl || DEFAULT_MLX_BASE_URL)
              .trim()
              .replace(/\/+$/, "");
            if (
              mlxCur.model !== mlxCfg.model ||
              mlxCur.baseUrl !== targetBaseUrl
            ) {
              mlxManager.triggerBackgroundStart({
                baseUrl: targetBaseUrl,
                model: mlxCfg.model,
              });
            }
          }
        }
        sendJson(res, 200, {
          settings: bundle.publicSettings,
          secretStatus: bundle.secretStatus,
        });
        return;
      }

      // -----------------------------------------------------------------
      // Anvil-Managed Local MLX Server API
      // -----------------------------------------------------------------
      if (pathname === "/api/mlx/status" && method === "GET") {
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const baseUrl =
          resolved.customEndpoints?.["mlx-local"]?.baseUrl ??
          resolved.providerConfigs["mlx-local"]?.baseUrl ??
          DEFAULT_MLX_BASE_URL;
        const status = await mlxManager.status(baseUrl);
        sendJson(res, 200, status);
        return;
      }

      if (pathname === "/api/mlx/start" && method === "POST") {
        const body = await readJsonBody<{ model?: string; baseUrl?: string }>(req).catch(
          () => ({ model: undefined, baseUrl: undefined }),
        );
        const rt = await ensureModels();
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const cfg = resolved.customEndpoints?.["mlx-local"] ?? resolved.providerConfigs["mlx-local"];
        const baseUrl = (body.baseUrl?.trim() || cfg?.baseUrl || DEFAULT_MLX_BASE_URL).replace(
          /\/+$/,
          "",
        );
        const model =
          body.model?.trim() ||
          (resolved.editorialModel.provider === "mlx-local"
            ? resolved.editorialModel.model
            : resolved.inlineModel.provider === "mlx-local"
              ? resolved.inlineModel.model
              : cfg?.model) ||
          "mlx-community/Qwen2.5-1.5B-Instruct-4bit";
        let status;
        try {
          status = await mlxManager.ensureStarted({ baseUrl, model });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/superseded|canceled/i.test(msg)) {
            const models = await rt.providers.listModels();
            sendJson(res, 200, { status: mlxManager.currentStatus(), models });
            return;
          }
          throw err;
        }
        await rt.providers.refresh("mlx-local").catch(() => {});
        const models = await rt.providers.listModels();
        sendJson(res, 200, { status, models });
        return;
      }

      if (pathname === "/api/mlx/stop" && method === "POST") {
        const status = await mlxManager.stop();
        sendJson(res, 200, { status });
        return;
      }

      if (pathname === "/api/mlx/warm" && method === "POST") {
        type WarmBody = {
          baseUrl?: string;
          prompt?: string;
          messages?: Array<{ role: string; content: string }>;
          chatTemplateKwargs?: Record<string, unknown>;
          postId?: string;
          contextPack?: string;
          projectContextPack?: string;
          prefix?: string;
          suffix?: string;
        };
        const body: WarmBody = await readJsonBody<WarmBody>(req).catch(
          (): WarmBody => ({}),
        );
        const controller = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) controller.abort();
        });

        if (
          body.postId &&
          body.prompt === undefined &&
          body.messages === undefined
        ) {
          const { resolved } = await loadSettingsWithSecrets(
            dataDir,
            await getSecrets(),
          );
          const post = getPost(dataDir, body.postId);
          if (!post) {
            sendJson(res, 200, { ok: false, error: "post_not_found" });
            return;
          }
          const project = post.meta.projectId
            ? getProject(dataDir, post.meta.projectId)
            : null;
          const warmReq: TabCompletionRequest = {
            postId: post.meta.id,
            docMarkdown: post.markdown,
            prefix: body.prefix ?? post.markdown,
            suffix: body.suffix ?? "",
            cursorOffset: (body.prefix ?? post.markdown).length,
            contextPack: body.contextPack ?? post.contextPack,
            projectName: project?.meta.name,
            projectContextPack: body.projectContextPack ?? project?.contextPack,
            recentChatTurns: [],
            recentEdits: [],
            cadence: "standard",
          };
          const payload = buildWarmPrefixPayload(warmReq, resolved);
          if (!payload) {
            sendJson(res, 200, { ok: false, skipped: "not_mlx_local" });
            return;
          }
          const result = await mlxManager.warmPrefix({
            baseUrl: body.baseUrl ?? payload.baseUrl,
            ...(payload.mode === "base"
              ? { prompt: payload.prompt }
              : {
                  messages: payload.messages,
                  ...(payload.chatTemplateKwargs
                    ? { chatTemplateKwargs: payload.chatTemplateKwargs }
                    : {}),
                }),
            signal: controller.signal,
          });
          sendJson(res, 200, result);
          return;
        }

        const result = await mlxManager.warmPrefix({
          baseUrl: body.baseUrl,
          prompt: body.prompt,
          messages: body.messages,
          chatTemplateKwargs: body.chatTemplateKwargs,
          signal: controller.signal,
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/tab/complete/stream" && method === "POST") {
        const body = await readJsonBody<
          TabCompletionRequest & { overrideSettings?: Partial<WorkspaceSettings> }
        >(req);
        if (body.projectContextPack === undefined && body.postId && body.postId !== "__playground__") {
          const post = getPost(dataDir, body.postId);
          if (post?.meta.projectId) {
            const proj = getProject(dataDir, post.meta.projectId);
            if (proj) {
              body.projectName = proj.meta.name;
              body.projectContextPack = proj.contextPack;
            }
          }
        }
        const rt = await ensureModels();
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const effectiveSettings =
          body.postId === "__playground__" && body.overrideSettings
            ? mergeOverrideSettings(resolved, body.overrideSettings)
            : resolved;
        const controller = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        const writeSse = openSse(res);
        try {
          const mlxGate = await ensureMlxForSlot(
            effectiveSettings,
            "inline",
            "background",
          );
          if (!mlxGate.ready) {
            const cfg = resolveModelSlot(effectiveSettings, "inline");
            writeSse({
              type: "done",
              suggestion: "",
              provider: cfg.provider,
              model: cfg.model,
              latencyMs: 0,
              skippedReason: mlxGate.reason,
            });
            return;
          }
          const result = await streamTabCompletion(
            body,
            effectiveSettings,
            (suggestion) => writeSse({ type: "delta", suggestion }),
            controller.signal,
            rt.models,
          );
          if (!result.skippedReason) {
            rt.providers.clearError(result.provider);
          }
          writeSse({ type: "done", ...result });
        } catch (err) {
          if ((err as { name?: string })?.name !== "AbortError") {
            const cfg = resolveModelSlot(effectiveSettings, "inline");
            const recorded = rt.providers.recordError(
              cfg.provider,
              err instanceof Error ? err.message : String(err),
              "tab",
            );
            writeSse({
              type: "error",
              error: recorded.message,
            });
          }
        } finally {
          res.end();
        }
        return;
      }

      if (pathname === "/api/tab/complete" && method === "POST") {
        const body = await readJsonBody<
          TabCompletionRequest & { overrideSettings?: Partial<WorkspaceSettings> }
        >(req);
        if (body.projectContextPack === undefined && body.postId && body.postId !== "__playground__") {
          const post = getPost(dataDir, body.postId);
          if (post?.meta.projectId) {
            const proj = getProject(dataDir, post.meta.projectId);
            if (proj) {
              body.projectName = proj.meta.name;
              body.projectContextPack = proj.contextPack;
            }
          }
        }
        const rt = await ensureModels();
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const effectiveSettings =
          body.postId === "__playground__" && body.overrideSettings
            ? mergeOverrideSettings(resolved, body.overrideSettings)
            : resolved;
        const controller = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        const mlxGate = await ensureMlxForSlot(
          effectiveSettings,
          "inline",
          "background",
        );
        if (!mlxGate.ready) {
          const cfg = resolveModelSlot(effectiveSettings, "inline");
          sendJson(res, 200, {
            suggestion: "",
            provider: cfg.provider,
            model: cfg.model,
            latencyMs: 0,
            skippedReason: mlxGate.reason,
          });
          return;
        }
        let result: Awaited<ReturnType<typeof completeTab>>;
        try {
          result = await completeTab(
            body,
            effectiveSettings,
            controller.signal,
            rt.models,
          );
          if (!result.skippedReason) {
            rt.providers.clearError(result.provider);
          }
        } catch (err) {
          if ((err as { name?: string })?.name !== "AbortError") {
            const cfg = resolveModelSlot(effectiveSettings, "inline");
            rt.providers.recordError(
              cfg.provider,
              err instanceof Error ? err.message : String(err),
              "tab",
            );
          }
          throw err;
        }
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/tab/next-edit" && method === "POST") {
        const body = await readJsonBody<NextEditRequest>(req);
        if (body.projectContextPack === undefined && body.postId) {
          const post = getPost(dataDir, body.postId);
          if (post?.meta.projectId) {
            const proj = getProject(dataDir, post.meta.projectId);
            if (proj) {
              body.projectName = proj.meta.name;
              body.projectContextPack = proj.contextPack;
            }
          }
        }
        const rt = await ensureModels();
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const controller = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        const mlxGate = await ensureMlxForSlot(resolved, "inline", "background");
        if (!mlxGate.ready) {
          const cfg = resolveModelSlot(resolved, "inline");
          sendJson(res, 200, {
            suggestion: null,
            provider: cfg.provider,
            model: cfg.model,
            latencyMs: 0,
            skippedReason: mlxGate.reason,
          });
          return;
        }
        const result = await predictNextEdit(
          body,
          resolved,
          controller.signal,
          rt.models,
        );
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/edit/cmd-k" && method === "POST") {
        const body = await readJsonBody<CmdKRequest>(req);
        if (body.projectContextPack === undefined && body.postId) {
          const post = getPost(dataDir, body.postId);
          if (post?.meta.projectId) {
            const proj = getProject(dataDir, post.meta.projectId);
            if (proj) {
              body.projectName = proj.meta.name;
              body.projectContextPack = proj.contextPack;
            }
          }
        }
        const rt = await ensureModels();
        const { resolved } = await loadSettingsWithSecrets(dataDir, await getSecrets());
        const controller = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        await ensureMlxForSlot(resolved, "editorial", "await", controller.signal);
        let result: Awaited<ReturnType<typeof runCmdKEdit>>;
        try {
          result = await runCmdKEdit(
            body,
            resolved,
            controller.signal,
            rt.models,
          );
          rt.providers.clearError(resolveModelSlot(resolved, "editorial").provider);
        } catch (err) {
          if ((err as { name?: string })?.name !== "AbortError") {
            const cfg = resolveModelSlot(resolved, "editorial");
            rt.providers.recordError(
              cfg.provider,
              err instanceof Error ? err.message : String(err),
              "cmd-k",
            );
          }
          throw err;
        }
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/trajectories/event" && method === "POST") {
        const body = await readJsonBody<TrajectoryEventInput>(req);
        const entry = appendTrajectoryEvent(dataDir, body);
        sendJson(res, 201, { entry });
        return;
      }

      if (pathname === "/api/trajectories/settle" && method === "POST") {
        const body = await readJsonBody<TrajectorySettleInput>(req);
        const entry = appendTrajectorySettle(dataDir, body);
        sendJson(res, 201, { entry });
        return;
      }

      if (pathname === "/api/trajectories/stats" && method === "GET") {
        sendJson(res, 200, getTrajectoryStats(dataDir));
        return;
      }

      // -----------------------------------------------------------------
      // Multi-Mac Tailscale Peering API
      // -----------------------------------------------------------------
      if (pathname === "/api/peers/status" && method === "GET") {
        const force = parsedUrl.searchParams.get("refresh") === "1";
        sendJson(res, 200, await peering.status(force));
        return;
      }

      if (pathname === "/api/peers/pair/start" && method === "POST") {
        try {
          const code = await peering.startPairing();
          sendJson(res, 200, { code });
        } catch (err) {
          sendJson(res, 400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (pathname === "/api/peers/pair/cancel" && method === "POST") {
        peering.cancelPairing();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/api/peers/pair/join" && method === "POST") {
        const body = await readJsonBody<{ host?: string; code?: string }>(req);
        try {
          const peer = await peering.joinPeer({
            host: body.host ?? "",
            code: body.code ?? "",
          });
          sendJson(res, 200, { peer });
        } catch (err) {
          sendJson(res, 400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      const peerDeleteMatch = pathname.match(/^\/api\/peers\/([^/]+)$/);
      if (peerDeleteMatch && method === "DELETE") {
        const macId = decodeURIComponent(peerDeleteMatch[1]);
        const removed = await peering.unpair(macId);
        sendJson(res, removed ? 200 : 404, { ok: removed });
        return;
      }

      if (pathname === "/api/peers/sync" && method === "POST") {
        const results = await peerSync.syncAllReachable();
        sendJson(res, 200, { ok: true, results });
        return;
      }

      if (pathname === "/api/events" && method === "GET") {
        eventBus.addClient(req, res);
        return;
      }

      if (pathname === "/api/sync/conflicts" && method === "GET") {
        sendJson(res, 200, { conflicts: docSync.listConflicts() });
        return;
      }

      const conflictResolveMatch = pathname.match(
        /^\/api\/sync\/conflicts\/([^/]+)\/resolve$/,
      );
      if (conflictResolveMatch && method === "POST") {
        const id = decodeURIComponent(conflictResolveMatch[1]);
        const body = await readJsonBody<{
          resolution?: "keep_local" | "use_remote";
        }>(req);
        if (body.resolution !== "keep_local" && body.resolution !== "use_remote") {
          sendJson(res, 400, {
            error: "resolution must be 'keep_local' or 'use_remote'.",
          });
          return;
        }
        const resolvedConflict = docSync.resolveConflict(id, body.resolution);
        if (!resolvedConflict) {
          sendJson(res, 404, { error: "Conflict not found" });
          return;
        }
        const conflicts = docSync.listConflicts();
        eventBus.broadcast({
          type: "workspace_changed",
          reason: "local",
          docs: body.resolution === "use_remote",
          conflicts: conflicts.length,
        });
        sendJson(res, 200, { ok: true, conflicts });
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: `Unknown endpoint: ${method} ${pathname}` });
        return;
      }

      if (serveStatic(res, pathname)) return;
      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      if (err instanceof SyntaxError) {
        sendJson(res, 400, { error: "Invalid JSON request body." });
        return;
      }
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.on("close", () => {
    serverClosed = true;
    for (const timer of digestTimers.values()) clearTimeout(timer);
    digestTimers.clear();
    digestDirty.clear();
    void mlxManager.stop();
    peerSync.close();
    docSync.dispose();
    eventBus.closeAll();
    void peering.close();
    void harnessManager.closeAll();
    void mcpManager.closeAll();
  });

  return server;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const dataDir = defaultDataDir();
  const lock = acquireDaemonLock(path.join(dataDir, "daemon.lock"));
  if ("heldBy" in lock) {
    console.error(`Anvil daemon is already running (pid ${lock.heldBy}) for ${dataDir}`);
    process.exit(3);
  }
  ensureStarterPost(dataDir);
  const port = Number(process.env.ANVIL_PORT ?? 42424);
  const mlxManager = new MlxManager({ dataDir });
  const server = createAnvilServer({ dataDir, mlxManager });

  // Clean shutdown on SIGINT / SIGTERM
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void mlxManager.stop().finally(() => {
      server.close(() => {
        lock.release();
        process.exit(0);
      });
    });
    setTimeout(() => {
      lock.release();
      process.exit(0);
    }, 3500).unref?.();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Optional parent-pid watchdog so Electron crashes never leave orphan daemons
  const parentArgIdx = process.argv.indexOf("--parent-pid");
  const parentPid =
    parentArgIdx !== -1 ? Number(process.argv[parentArgIdx + 1]) : Number.NaN;
  if (Number.isInteger(parentPid) && parentPid > 1) {
    const watchdog = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch {
        clearInterval(watchdog);
        shutdown();
      }
    }, 5000);
    watchdog.unref?.();
  }

  server.listen(port, "127.0.0.1", () => {
    console.log(`Anvil daemon listening on http://127.0.0.1:${port} (data: ${dataDir})`);
    process.send?.("ready");
    // Warm managed MLX server in the background if either model slot uses it.
    void createKeychainSecrets()
      .then((secrets) => loadSettingsWithSecrets(dataDir, secrets))
      .then(({ resolved }) => {
        const preferred =
          resolved.editorialModel.provider === "mlx-local"
            ? resolveModelSlot(resolved, "editorial")
            : resolved.inlineModel.provider === "mlx-local"
              ? resolveModelSlot(resolved, "inline")
              : null;
        if (preferred) {
          mlxManager.triggerBackgroundStart({
            baseUrl: preferred.baseUrl || DEFAULT_MLX_BASE_URL,
            model: preferred.model,
          });
        }
      })
      .catch(() => {});
  });
}
