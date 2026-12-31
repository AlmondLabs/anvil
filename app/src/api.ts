import type {
  AppliedResearchWrite,
  CatalogModelInfo,
  ChatActiveDocumentContext,
  ChatAttachmentInput,
  ChatMessage,
  ChatThreadBundle,
  ChatThreadMeta,
  ChatToolTrace,
  ChatUsageInfo,
  ClearSecretsInput,
  CmdKRequest,
  CmdKResponse,
  ConnectProviderInfo,
  ContextPackStaleStatus,
  McpServerStatus,
  MlxServerStatus,
  NextEditRequest,
  NextEditResponse,
  PairingCodeInfo,
  PeerSummary,
  PeersStatusResponse,
  PinnedSource,
  PostBundle,
  PostMeta,
  ProjectBundle,
  ProjectMeta,
  ProposedEdit,
  ProposedPostCreation,
  ProposedResearchUpdate,
  ProposedToolCall,
  ProviderSignInStartResponse,
  ResearchNote,
  ResearchNoteMeta,
  ResearchUpdateAction,
  SearchResponse,
  SearchResultKind,
  SettingsEnvelope,
  SnapshotMeta,
  SyncConflict,
  TabCompletionRequest,
  TabCompletionResponse,
  TabTelemetryStats,
  TrajectoryEventInput,
  TrajectorySettleInput,
  WorkspaceEvent,
  WorkspaceSettings,
} from "../../shared/types.ts";

export class SaveConflictError extends Error {
  readonly post?: PostBundle;
  readonly note?: ResearchNote;
  constructor(
    message: string,
    payload: { post?: PostBundle; note?: ResearchNote },
  ) {
    super(message);
    this.name = "SaveConflictError";
    this.post = payload.post;
    this.note = payload.note;
  }
}

async function consumeSse(
  res: Response,
  onEvent: (data: Record<string, unknown>) => void,
): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let sep = buffer.indexOf("\n\n");
      while (sep !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        for (const line of frame.split("\n")) {
          if (line.startsWith("data:")) {
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              onEvent(JSON.parse(raw) as Record<string, unknown>);
            } catch {
              // Ignore malformed SSE frame
            }
          }
        }
        sep = buffer.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function jsonRequest<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...init?.headers,
    },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export async function apiListPosts(): Promise<PostMeta[]> {
  const data = await jsonRequest<{ posts: PostMeta[] }>("/api/posts");
  return data.posts;
}

export async function apiSearchWorkspace(
  params: {
    q: string;
    type?: SearchResultKind;
    projectId?: string;
    limit?: number;
  },
  signal?: AbortSignal,
): Promise<SearchResponse> {
  const searchParams = new URLSearchParams();
  searchParams.set("q", params.q);
  if (params.type) searchParams.set("type", params.type);
  if (params.projectId) searchParams.set("projectId", params.projectId);
  if (params.limit !== undefined) searchParams.set("limit", String(params.limit));
  return jsonRequest<SearchResponse>(`/api/search?${searchParams.toString()}`, {
    signal,
  });
}

export async function apiCreatePost(input: {
  title: string;
  projectId?: string;
}): Promise<PostBundle> {
  const data = await jsonRequest<{ post: PostBundle }>("/api/posts", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return data.post;
}

export async function apiGetPost(postId: string): Promise<PostBundle> {
  const data = await jsonRequest<{ post: PostBundle }>(
    `/api/posts/${encodeURIComponent(postId)}`,
  );
  return data.post;
}

export async function apiSaveDraft(
  postId: string,
  update: {
    title?: string;
    projectId?: string | null;
    markdown?: string;
    expectedUpdatedAt?: string;
  },
  options?: { keepalive?: boolean },
): Promise<PostBundle> {
  const res = await fetch(`/api/posts/${encodeURIComponent(postId)}/draft`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(update),
    ...(options?.keepalive ? { keepalive: true } : {}),
  });
  if (res.status === 409) {
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      post?: PostBundle;
    };
    throw new SaveConflictError(
      data.error || "This post was updated on another Mac.",
      { post: data.post },
    );
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  const data = (await res.json()) as { post: PostBundle };
  return data.post;
}

// ---------------------------------------------------------------------------
// Projects & Research API
// ---------------------------------------------------------------------------

export async function apiListProjects(): Promise<ProjectMeta[]> {
  const data = await jsonRequest<{ projects: ProjectMeta[] }>("/api/projects");
  return data.projects;
}

export async function apiCreateProject(input: {
  name: string;
  description?: string;
}): Promise<ProjectBundle> {
  const data = await jsonRequest<{ project: ProjectBundle }>("/api/projects", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return data.project;
}

export async function apiGetProject(projectId: string): Promise<ProjectBundle> {
  const data = await jsonRequest<{ project: ProjectBundle }>(
    `/api/projects/${encodeURIComponent(projectId)}`,
  );
  return data.project;
}

export async function apiUpdateProject(
  projectId: string,
  update: { name?: string; description?: string },
): Promise<ProjectBundle> {
  const data = await jsonRequest<{ project: ProjectBundle }>(
    `/api/projects/${encodeURIComponent(projectId)}`,
    {
      method: "PUT",
      body: JSON.stringify(update),
    },
  );
  return data.project;
}

export async function apiDeleteProject(projectId: string): Promise<void> {
  await jsonRequest(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: "DELETE",
  });
}

export async function apiSaveProjectContextPack(
  projectId: string,
  contextPack: string,
  options?: { keepalive?: boolean },
): Promise<ProjectBundle> {
  const data = await jsonRequest<{ project: ProjectBundle }>(
    `/api/projects/${encodeURIComponent(projectId)}/context-pack`,
    {
      method: "PUT",
      body: JSON.stringify({ contextPack }),
      ...(options?.keepalive ? { keepalive: true } : {}),
    },
  );
  return data.project;
}

export async function apiDistillProjectContextPack(
  projectId: string,
): Promise<ProjectBundle> {
  const data = await jsonRequest<{ project: ProjectBundle }>(
    `/api/projects/${encodeURIComponent(projectId)}/context-pack/distill`,
    { method: "POST" },
  );
  return data.project;
}

export async function apiListResearchNotes(
  projectId: string,
): Promise<ResearchNoteMeta[]> {
  const data = await jsonRequest<{ notes: ResearchNoteMeta[] }>(
    `/api/projects/${encodeURIComponent(projectId)}/research`,
  );
  return data.notes;
}

export async function apiGetResearchNote(
  projectId: string,
  noteId: string,
): Promise<ResearchNote> {
  const data = await jsonRequest<{ note: ResearchNote }>(
    `/api/projects/${encodeURIComponent(projectId)}/research/${encodeURIComponent(noteId)}`,
  );
  return data.note;
}

export async function apiCreateResearchNote(
  projectId: string,
  input: { title: string; markdown?: string; source?: string },
): Promise<ResearchNote> {
  const data = await jsonRequest<{ note: ResearchNote }>(
    `/api/projects/${encodeURIComponent(projectId)}/research`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  return data.note;
}

export async function apiSaveResearchNote(
  projectId: string,
  noteId: string,
  update: { title?: string; markdown?: string; expectedUpdatedAt?: string },
  options?: { keepalive?: boolean },
): Promise<ResearchNote> {
  const res = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/research/${encodeURIComponent(noteId)}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update),
      ...(options?.keepalive ? { keepalive: true } : {}),
    },
  );
  if (res.status === 409) {
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      note?: ResearchNote;
    };
    throw new SaveConflictError(
      data.error || "This research note was updated on another Mac.",
      { note: data.note },
    );
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  const data = (await res.json()) as { note: ResearchNote };
  return data.note;
}

export async function apiDeleteResearchNote(
  projectId: string,
  noteId: string,
): Promise<void> {
  await jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/research/${encodeURIComponent(noteId)}`,
    { method: "DELETE" },
  );
}

export async function apiApplyResearchUpdate(
  projectId: string,
  input: {
    action: ResearchUpdateAction;
    noteId?: string;
    title: string;
    content: string;
    source?: string;
  },
): Promise<{ project: ProjectBundle; note?: ResearchNote }> {
  return jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/research/apply`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export async function apiProjectContextPackStatus(
  projectId: string,
): Promise<ContextPackStaleStatus> {
  return jsonRequest<ContextPackStaleStatus>(
    `/api/projects/${encodeURIComponent(projectId)}/context-pack/status`,
  );
}

export async function apiPinProjectMcpSource(
  projectId: string,
  input: {
    kind: "mcp-resource" | "mcp-tool";
    title: string;
    serverId: string;
    resourceUri?: string;
    toolName?: string;
    toolArgs?: Record<string, unknown>;
    rawText?: string;
  },
): Promise<{ project: ProjectBundle; pinned: PinnedSource }> {
  return jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/context-pack/pin`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export async function apiUnpinProjectMcpSource(
  projectId: string,
  sourceId: string,
): Promise<{ project: ProjectBundle }> {
  return jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/context-pack/unpin`,
    {
      method: "POST",
      body: JSON.stringify({ sourceId }),
    },
  );
}

export async function apiRefreshProjectContextPack(
  projectId: string,
): Promise<{ project: ProjectBundle; refreshedIds: string[] }> {
  return jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/context-pack/refresh`,
    { method: "POST" },
  );
}

export async function apiSaveContextPack(
  postId: string,
  contextPack: string,
  options?: { keepalive?: boolean },
): Promise<PostBundle> {
  const data = await jsonRequest<{ post: PostBundle }>(
    `/api/posts/${encodeURIComponent(postId)}/context-pack`,
    {
      method: "PUT",
      body: JSON.stringify({ contextPack }),
      ...(options?.keepalive ? { keepalive: true } : {}),
    },
  );
  return data.post;
}

export async function apiContextPackStatus(
  postId: string,
): Promise<ContextPackStaleStatus> {
  return jsonRequest<ContextPackStaleStatus>(
    `/api/posts/${encodeURIComponent(postId)}/context-pack/status`,
  );
}

export async function apiPinMcpSource(
  postId: string,
  input: {
    kind: "mcp-resource" | "mcp-tool";
    title: string;
    serverId: string;
    resourceUri?: string;
    toolName?: string;
    toolArgs?: Record<string, unknown>;
    rawText?: string;
  },
): Promise<{ post: PostBundle; pinned: PinnedSource }> {
  return jsonRequest(`/api/posts/${encodeURIComponent(postId)}/context-pack/pin`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function apiUnpinMcpSource(
  postId: string,
  sourceId: string,
): Promise<{ post: PostBundle }> {
  return jsonRequest(`/api/posts/${encodeURIComponent(postId)}/context-pack/unpin`, {
    method: "POST",
    body: JSON.stringify({ sourceId }),
  });
}

export async function apiRefreshContextPack(
  postId: string,
  sourceIds?: string[],
): Promise<{ post: PostBundle; refreshedIds: string[]; errors?: string[] }> {
  return jsonRequest(`/api/posts/${encodeURIComponent(postId)}/context-pack/refresh`, {
    method: "POST",
    body: JSON.stringify({ sourceIds }),
  });
}

export async function apiMcpStatus(): Promise<{ servers: McpServerStatus[] }> {
  return jsonRequest<{ servers: McpServerStatus[] }>("/api/mcp/status");
}

export async function apiMcpCallTool(
  serverId: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean }> {
  return jsonRequest(`/api/mcp/servers/${encodeURIComponent(serverId)}/tool`, {
    method: "POST",
    body: JSON.stringify({ name, arguments: args }),
  });
}

export async function apiMcpReadResource(
  serverId: string,
  uri: string,
): Promise<{ text: string }> {
  return jsonRequest(`/api/mcp/servers/${encodeURIComponent(serverId)}/resource`, {
    method: "POST",
    body: JSON.stringify({ uri }),
  });
}

export async function apiDeletePost(postId: string): Promise<void> {
  await jsonRequest(`/api/posts/${encodeURIComponent(postId)}`, {
    method: "DELETE",
  });
}

export async function apiCreateSnapshot(
  postId: string,
  name: string,
): Promise<SnapshotMeta> {
  const data = await jsonRequest<{ snapshot: SnapshotMeta }>(
    `/api/posts/${encodeURIComponent(postId)}/snapshots`,
    {
      method: "POST",
      body: JSON.stringify({ name }),
    },
  );
  return data.snapshot;
}

export async function apiRestoreSnapshot(
  postId: string,
  snapshotId: string,
): Promise<PostBundle> {
  const data = await jsonRequest<{ post: PostBundle }>(
    `/api/posts/${encodeURIComponent(postId)}/snapshots/${encodeURIComponent(snapshotId)}/restore`,
    { method: "POST" },
  );
  return data.post;
}

export async function apiSendChat(
  postId: string,
  content: string,
): Promise<{ userMessage: ChatMessage; assistantMessage: ChatMessage }> {
  return jsonRequest(`/api/posts/${encodeURIComponent(postId)}/chat`, {
    method: "POST",
    body: JSON.stringify({ content }),
  });
}

export interface StreamChatHandlers {
  onUserMessage?: (msg: ChatMessage) => void;
  onDelta?: (text: string) => void;
  onThinkingDelta?: (text: string) => void;
  onToolTrace?: (trace: ChatToolTrace) => void;
  onProposedEdit?: (edit: ProposedEdit) => void;
  onProposedResearch?: (update: ProposedResearchUpdate) => void;
  onProposedToolCall?: (call: ProposedToolCall) => void;
  onUsage?: (usage: NonNullable<ChatMessage["usage"]>) => void;
}

export async function apiStreamChat(
  postId: string,
  content: string,
  handlers: StreamChatHandlers,
  signal: AbortSignal,
): Promise<{ userMessage: ChatMessage; assistantMessage: ChatMessage }> {
  const res = await fetch(`/api/posts/${encodeURIComponent(postId)}/chat/stream`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content }),
    signal,
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  let finalResult: { userMessage: ChatMessage; assistantMessage: ChatMessage } | null = null;
  await consumeSse(res, (ev) => {
    if (ev.type === "user_message" && ev.userMessage) {
      handlers.onUserMessage?.(ev.userMessage as ChatMessage);
    } else if (ev.type === "delta" && typeof ev.text === "string") {
      handlers.onDelta?.(ev.text);
    } else if (ev.type === "thinking_delta" && typeof ev.text === "string") {
      handlers.onThinkingDelta?.(ev.text);
    } else if (ev.type === "tool_trace" && ev.trace) {
      handlers.onToolTrace?.(ev.trace as ChatToolTrace);
    } else if (ev.type === "proposed_edit" && ev.edit) {
      handlers.onProposedEdit?.(ev.edit as ProposedEdit);
    } else if (ev.type === "proposed_research" && ev.update) {
      handlers.onProposedResearch?.(ev.update as ProposedResearchUpdate);
    } else if (ev.type === "proposed_tool_call" && ev.call) {
      handlers.onProposedToolCall?.(ev.call as ProposedToolCall);
    } else if (ev.type === "usage" && ev.usage) {
      handlers.onUsage?.(ev.usage as NonNullable<ChatMessage["usage"]>);
    } else if (ev.type === "done" && ev.userMessage && ev.assistantMessage) {
      finalResult = {
        userMessage: ev.userMessage as ChatMessage,
        assistantMessage: ev.assistantMessage as ChatMessage,
      };
    }
  });
  if (!finalResult) {
    throw new Error("Chat stream ended before returning a final message.");
  }
  return finalResult;
}

export async function apiCompactChat(
  postId: string,
  instructions?: string,
): Promise<{ ok: boolean; compacted: boolean }> {
  return jsonRequest(`/api/posts/${encodeURIComponent(postId)}/chat/compact`, {
    method: "POST",
    body: JSON.stringify({ instructions }),
  });
}

export async function apiResetChat(
  postId: string,
  handoff?: string,
): Promise<{ ok: boolean }> {
  return jsonRequest(`/api/posts/${encodeURIComponent(postId)}/chat/reset`, {
    method: "POST",
    body: JSON.stringify({ handoff }),
  });
}

export async function apiGetChatUsage(postId: string): Promise<ChatUsageInfo> {
  return jsonRequest<ChatUsageInfo>(
    `/api/posts/${encodeURIComponent(postId)}/chat/usage`,
  );
}

// ---------------------------------------------------------------------------
// Project-scoped Multi-thread Chats API
// ---------------------------------------------------------------------------

export async function apiListProjectChats(
  projectId: string,
): Promise<ChatThreadMeta[]> {
  const data = await jsonRequest<{ threads: ChatThreadMeta[] }>(
    `/api/projects/${encodeURIComponent(projectId)}/chats`,
  );
  return data.threads;
}

export async function apiCreateProjectChat(
  projectId: string,
  input?: { title?: string; originPostId?: string },
): Promise<ChatThreadBundle> {
  const data = await jsonRequest<{ thread: ChatThreadBundle }>(
    `/api/projects/${encodeURIComponent(projectId)}/chats`,
    {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    },
  );
  return data.thread;
}

export async function apiGetProjectChat(
  projectId: string,
  threadId: string,
): Promise<{
  thread: ChatThreadBundle;
  usage: ChatUsageInfo | null;
  offline?: boolean;
}> {
  return jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}`,
  );
}

export async function apiMoveProjectChat(
  projectId: string,
  threadId: string,
): Promise<{ thread: ChatThreadBundle; usage: ChatUsageInfo }> {
  return jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/move`,
    { method: "POST" },
  );
}

export async function apiRenameProjectChat(
  projectId: string,
  threadId: string,
  title: string,
): Promise<ChatThreadMeta> {
  const data = await jsonRequest<{ meta: ChatThreadMeta }>(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ title }),
    },
  );
  return data.meta;
}

export async function apiDeleteProjectChat(
  projectId: string,
  threadId: string,
): Promise<void> {
  await jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}`,
    { method: "DELETE" },
  );
}

export interface ProjectChatStreamHandlers {
  onUserMessage?: (msg: ChatMessage, threadMeta?: ChatThreadMeta) => void;
  onDelta?: (text: string) => void;
  onThinkingDelta?: (text: string) => void;
  onToolTrace?: (trace: ChatToolTrace) => void;
  onToolTraceUpdate?: (id: string, status: "done" | "error", summary?: string) => void;
  onProposedEdit?: (edit: ProposedEdit) => void;
  onProposedPost?: (post: ProposedPostCreation) => void;
  onProposedResearch?: (update: ProposedResearchUpdate) => void;
  onResearchWrite?: (write: AppliedResearchWrite) => void;
  onProposedToolCall?: (call: ProposedToolCall) => void;
  onUsage?: (usage: NonNullable<ChatMessage["usage"]>) => void;
}

export interface ProjectChatStreamResult {
  userMessage?: ChatMessage;
  assistantMessage: ChatMessage;
  messages?: ChatMessage[];
  threadMeta?: ChatThreadMeta;
  project?: ProjectBundle;
  usage?: ChatUsageInfo;
}

async function consumeProjectChatStream(
  res: Response,
  handlers: ProjectChatStreamHandlers,
): Promise<ProjectChatStreamResult> {
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  let finalResult: ProjectChatStreamResult | null = null;
  await consumeSse(res, (ev) => {
    if (ev.type === "user_message" && ev.userMessage) {
      handlers.onUserMessage?.(
        ev.userMessage as ChatMessage,
        ev.threadMeta as ChatThreadMeta | undefined,
      );
    } else if (ev.type === "delta" && typeof ev.text === "string") {
      handlers.onDelta?.(ev.text);
    } else if (ev.type === "thinking_delta" && typeof ev.text === "string") {
      handlers.onThinkingDelta?.(ev.text);
    } else if (ev.type === "tool_trace" && ev.trace) {
      handlers.onToolTrace?.(ev.trace as ChatToolTrace);
    } else if (
      ev.type === "tool_trace_update" &&
      typeof ev.id === "string" &&
      (ev.status === "done" || ev.status === "error")
    ) {
      handlers.onToolTraceUpdate?.(
        ev.id,
        ev.status,
        typeof ev.summary === "string" ? ev.summary : undefined,
      );
    } else if (ev.type === "proposed_edit" && ev.edit) {
      handlers.onProposedEdit?.(ev.edit as ProposedEdit);
    } else if (ev.type === "proposed_post" && ev.post) {
      handlers.onProposedPost?.(ev.post as ProposedPostCreation);
    } else if (ev.type === "proposed_research" && ev.update) {
      handlers.onProposedResearch?.(ev.update as ProposedResearchUpdate);
    } else if (ev.type === "research_write" && ev.write) {
      handlers.onResearchWrite?.(ev.write as AppliedResearchWrite);
    } else if (ev.type === "proposed_tool_call" && ev.call) {
      handlers.onProposedToolCall?.(ev.call as ProposedToolCall);
    } else if (ev.type === "usage" && ev.usage) {
      handlers.onUsage?.(ev.usage as NonNullable<ChatMessage["usage"]>);
    } else if (ev.type === "done" && ev.assistantMessage) {
      finalResult = {
        userMessage: ev.userMessage as ChatMessage | undefined,
        assistantMessage: ev.assistantMessage as ChatMessage,
        messages: ev.messages as ChatMessage[] | undefined,
        threadMeta: ev.threadMeta as ChatThreadMeta | undefined,
        project: ev.project as ProjectBundle | undefined,
        usage: ev.usage as ChatUsageInfo | undefined,
      };
    }
  });
  if (!finalResult) {
    throw new Error("Chat stream ended before returning a final message.");
  }
  return finalResult;
}

export async function apiStreamProjectChat(
  projectId: string,
  threadId: string,
  body: {
    content: string;
    activeDocument?: ChatActiveDocumentContext;
    attachments?: ChatAttachmentInput[];
  },
  handlers: ProjectChatStreamHandlers,
  signal: AbortSignal,
): Promise<ProjectChatStreamResult> {
  const res = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/stream`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    },
  );
  return consumeProjectChatStream(res, handlers);
}

export async function apiRetryProjectChat(
  projectId: string,
  threadId: string,
  body: {
    messageId: string;
    activeDocument?: ChatActiveDocumentContext;
  },
  handlers: ProjectChatStreamHandlers,
  signal: AbortSignal,
): Promise<ProjectChatStreamResult> {
  const res = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/retry/stream`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    },
  );
  return consumeProjectChatStream(res, handlers);
}

export async function apiCompactProjectChat(
  projectId: string,
  threadId: string,
  instructions?: string,
): Promise<{
  ok: boolean;
  compacted: boolean;
  messages: ChatMessage[];
  usage: ChatUsageInfo;
}> {
  return jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/compact`,
    {
      method: "POST",
      body: JSON.stringify({ instructions }),
    },
  );
}

export async function apiGetProjectChatUsage(
  projectId: string,
  threadId: string,
): Promise<ChatUsageInfo> {
  return jsonRequest<ChatUsageInfo>(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/usage`,
  );
}

export async function apiUpdateProjectChatProposal(
  projectId: string,
  threadId: string,
  proposalId: string,
  body: {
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
  },
): Promise<{ messages: ChatMessage[] }> {
  return jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/proposals/${encodeURIComponent(proposalId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
  );
}

export async function apiApproveProjectChatPost(
  projectId: string,
  threadId: string,
  proposalId: string,
): Promise<{ post: PostBundle; messages: ChatMessage[] }> {
  return jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/posts/${encodeURIComponent(proposalId)}/approve`,
    { method: "POST" },
  );
}

export async function apiUndoProjectChatResearchWrite(
  projectId: string,
  threadId: string,
  writeId: string,
): Promise<{
  ok: true;
  messages: ChatMessage[];
  project: ProjectBundle;
  note?: ResearchNote | null;
}> {
  return jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/research-writes/${encodeURIComponent(writeId)}/undo`,
    { method: "POST" },
  );
}

export async function apiResolveProjectChatToolCall(
  projectId: string,
  threadId: string,
  callId: string,
  decision: "approve" | "reject",
): Promise<{
  ok?: boolean;
  live?: boolean;
  messages: ChatMessage[];
  result?: { text: string; isError: boolean };
}> {
  return jsonRequest(
    `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(threadId)}/tool-calls/${encodeURIComponent(callId)}/resolve`,
    {
      method: "POST",
      body: JSON.stringify({ decision }),
    },
  );
}

// ---------------------------------------------------------------------------
// Pi-native Providers & Models API
// ---------------------------------------------------------------------------

export async function apiListProviders(): Promise<{
  providers: ConnectProviderInfo[];
}> {
  return jsonRequest<{ providers: ConnectProviderInfo[] }>("/api/providers");
}

export async function apiListModels(opts?: {
  configuredOnly?: boolean;
  provider?: string;
}): Promise<{ models: CatalogModelInfo[] }> {
  const params = new URLSearchParams();
  if (opts?.configuredOnly) params.set("configuredOnly", "1");
  if (opts?.provider) params.set("provider", opts.provider);
  const qs = params.toString();
  return jsonRequest<{ models: CatalogModelInfo[] }>(
    `/api/models${qs ? `?${qs}` : ""}`,
  );
}

export async function apiConnectProvider(
  providerId: string,
  body: {
    apiKey?: string;
    env?: Record<string, string>;
    baseUrl?: string;
    model?: string;
    verify?: boolean;
  },
): Promise<{
  provider: ConnectProviderInfo | null;
  providers: ConnectProviderInfo[];
  models: CatalogModelInfo[];
  settings: WorkspaceSettings;
  secretStatus: SettingsEnvelope["secretStatus"];
}> {
  return jsonRequest(
    `/api/providers/${encodeURIComponent(providerId)}/connect`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export async function apiDisconnectProvider(
  providerId: string,
): Promise<{
  providers: ConnectProviderInfo[];
  models: CatalogModelInfo[];
  secretStatus: SettingsEnvelope["secretStatus"];
}> {
  return jsonRequest(
    `/api/providers/${encodeURIComponent(providerId)}/disconnect`,
    { method: "POST" },
  );
}

export async function apiVerifyProvider(
  providerId: string,
  opts?: { model?: string },
): Promise<{
  ok: boolean;
  error?: string;
  providers: ConnectProviderInfo[];
}> {
  return jsonRequest(
    `/api/providers/${encodeURIComponent(providerId)}/verify`,
    {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    },
  );
}

export async function apiStartProviderSignIn(
  providerId: string,
  opts?: { enterpriseDomain?: string },
): Promise<ProviderSignInStartResponse> {
  return jsonRequest(
    `/api/providers/${encodeURIComponent(providerId)}/signin`,
    {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    },
  );
}

export async function apiCancelProviderSignIn(
  providerId: string,
): Promise<{ ok: boolean }> {
  return jsonRequest(
    `/api/providers/${encodeURIComponent(providerId)}/signin/cancel`,
    { method: "POST" },
  );
}

export async function apiFinishProviderSignIn(
  providerId: string,
  code: string,
): Promise<{ ok: boolean }> {
  return jsonRequest(
    `/api/providers/${encodeURIComponent(providerId)}/signin/finish`,
    {
      method: "POST",
      body: JSON.stringify({ code }),
    },
  );
}

export async function apiProviderSignInStatus(
  providerId: string,
): Promise<{
  status: "idle" | "waiting" | "done" | "error";
  error?: string;
  connected: boolean;
}> {
  return jsonRequest(
    `/api/providers/${encodeURIComponent(providerId)}/signin/status`,
  );
}

export async function apiRefreshProviders(
  providerId?: string,
): Promise<{ models: CatalogModelInfo[]; errors: Record<string, string> }> {
  return jsonRequest("/api/providers/refresh", {
    method: "POST",
    body: JSON.stringify(providerId ? { providerId } : {}),
  });
}

// ---------------------------------------------------------------------------
// Anvil-Managed Local MLX Server API
// ---------------------------------------------------------------------------

export async function apiGetMlxStatus(): Promise<MlxServerStatus> {
  return jsonRequest<MlxServerStatus>("/api/mlx/status");
}

export async function apiStartMlxServer(body?: {
  model?: string;
  baseUrl?: string;
}): Promise<{ status: MlxServerStatus; models: CatalogModelInfo[] }> {
  return jsonRequest("/api/mlx/start", {
    method: "POST",
    body: JSON.stringify(body ?? {}),
  });
}

export async function apiStopMlxServer(): Promise<{ status: MlxServerStatus }> {
  return jsonRequest("/api/mlx/stop", {
    method: "POST",
  });
}

export async function apiWarmMlxPrefix(
  body: {
    postId: string;
    contextPack?: string;
    projectContextPack?: string;
    prefix?: string;
    suffix?: string;
  },
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  tokens?: number;
  source?: string;
  prefillMs?: number;
  skipped?: string;
  error?: string;
}> {
  return jsonRequest("/api/mlx/warm", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
}

export async function apiUpdateChatProposalStatus(
  postId: string,
  proposalId: string,
  body: {
    status: "pending" | "accepted" | "rejected" | "applied" | "dismissed";
    appliedTarget?: { projectId: string; noteId?: string };
  },
): Promise<{ chatMessages: ChatMessage[] }> {
  return jsonRequest(
    `/api/posts/${encodeURIComponent(postId)}/chat/proposals/${encodeURIComponent(proposalId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
  );
}

export async function apiResolveChatToolCall(
  postId: string,
  callId: string,
  decision: "approve" | "reject",
): Promise<{
  ok?: boolean;
  live?: boolean;
  chatMessages: ChatMessage[];
  result?: { text: string; isError: boolean };
}> {
  return jsonRequest(
    `/api/posts/${encodeURIComponent(postId)}/chat/tool-calls/${encodeURIComponent(callId)}/resolve`,
    {
      method: "POST",
      body: JSON.stringify({ decision }),
    },
  );
}

export async function apiUploadAsset(
  postId: string,
  filename: string,
  base64: string,
): Promise<{ filename: string; url: string }> {
  return jsonRequest(`/api/posts/${encodeURIComponent(postId)}/assets`, {
    method: "POST",
    body: JSON.stringify({ filename, base64 }),
  });
}

export async function apiUploadProjectAsset(
  projectId: string,
  filename: string,
  base64: string,
): Promise<{ filename: string; url: string }> {
  return jsonRequest(`/api/projects/${encodeURIComponent(projectId)}/assets`, {
    method: "POST",
    body: JSON.stringify({ filename, base64 }),
  });
}

export async function apiGetSettings(): Promise<SettingsEnvelope> {
  return jsonRequest<SettingsEnvelope>("/api/settings");
}

export async function apiSaveSettings(
  next: Partial<WorkspaceSettings>,
  clearSecrets?: ClearSecretsInput,
): Promise<SettingsEnvelope> {
  return jsonRequest<SettingsEnvelope>("/api/settings", {
    method: "PUT",
    body: JSON.stringify({
      ...next,
      ...(clearSecrets ? { clearSecrets } : {}),
    }),
  });
}

export async function apiCompleteTab(
  req: TabCompletionRequest & { overrideSettings?: WorkspaceSettings },
  signal: AbortSignal,
): Promise<TabCompletionResponse> {
  return jsonRequest<TabCompletionResponse>("/api/tab/complete", {
    method: "POST",
    body: JSON.stringify(req),
    signal,
  });
}

export async function apiStreamTabCompletion(
  req: TabCompletionRequest & { overrideSettings?: WorkspaceSettings },
  onDelta: (partialSuggestion: string) => void,
  signal: AbortSignal,
): Promise<TabCompletionResponse> {
  const res = await fetch("/api/tab/complete/stream", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(req),
    signal,
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  let finalResponse: TabCompletionResponse | null = null;
  let streamError: string | null = null;
  await consumeSse(res, (ev) => {
    if (ev.type === "delta" && typeof ev.suggestion === "string") {
      onDelta(ev.suggestion);
    } else if (ev.type === "done") {
      finalResponse = {
        suggestion: typeof ev.suggestion === "string" ? ev.suggestion : "",
        provider: ev.provider as TabCompletionResponse["provider"],
        model: typeof ev.model === "string" ? ev.model : "",
        latencyMs: typeof ev.latencyMs === "number" ? ev.latencyMs : 0,
        cachedInputTokens:
          typeof ev.cachedInputTokens === "number"
            ? ev.cachedInputTokens
            : undefined,
        skippedReason:
          typeof ev.skippedReason === "string" ? ev.skippedReason : undefined,
      };
    } else if (ev.type === "error" && typeof ev.error === "string") {
      streamError = ev.error;
    }
  });
  if (streamError) throw new Error(streamError);
  return (
    finalResponse ?? {
      suggestion: "",
      provider: "anthropic",
      model: "",
      latencyMs: 0,
    }
  );
}

export async function apiPredictNextEdit(
  req: NextEditRequest,
  signal: AbortSignal,
): Promise<NextEditResponse> {
  return jsonRequest<NextEditResponse>("/api/tab/next-edit", {
    method: "POST",
    body: JSON.stringify(req),
    signal,
  });
}

export async function apiRunCmdK(
  req: CmdKRequest,
  signal?: AbortSignal,
): Promise<CmdKResponse> {
  return jsonRequest<CmdKResponse>("/api/edit/cmd-k", {
    method: "POST",
    body: JSON.stringify(req),
    signal,
  });
}

export async function apiLogTrajectoryEvent(
  event: TrajectoryEventInput,
): Promise<void> {
  await jsonRequest("/api/trajectories/event", {
    method: "POST",
    body: JSON.stringify(event),
  }).catch(() => {
    // Non-fatal logging failure
  });
}

export async function apiLogTrajectorySettle(
  settle: TrajectorySettleInput,
): Promise<void> {
  await jsonRequest("/api/trajectories/settle", {
    method: "POST",
    body: JSON.stringify(settle),
  }).catch(() => {
    // Non-fatal logging failure
  });
}

export async function apiGetTrajectoryStats(): Promise<TabTelemetryStats> {
  return jsonRequest<TabTelemetryStats>("/api/trajectories/stats");
}

// ---------------------------------------------------------------------------
// Multi-Mac Tailscale Peering API
// ---------------------------------------------------------------------------

export async function apiGetPeersStatus(
  refresh = false,
): Promise<PeersStatusResponse> {
  const qs = refresh ? "?refresh=1" : "";
  return jsonRequest<PeersStatusResponse>(`/api/peers/status${qs}`);
}

export async function apiStartPeerPairing(): Promise<PairingCodeInfo> {
  const data = await jsonRequest<{ code: PairingCodeInfo }>(
    "/api/peers/pair/start",
    { method: "POST" },
  );
  return data.code;
}

export async function apiCancelPeerPairing(): Promise<void> {
  await jsonRequest("/api/peers/pair/cancel", { method: "POST" });
}

export async function apiJoinPeer(
  host: string,
  code: string,
): Promise<PeerSummary> {
  const data = await jsonRequest<{ peer: PeerSummary }>(
    "/api/peers/pair/join",
    {
      method: "POST",
      body: JSON.stringify({ host, code }),
    },
  );
  return data.peer;
}

export async function apiUnpairPeer(macId: string): Promise<void> {
  await jsonRequest(`/api/peers/${encodeURIComponent(macId)}`, {
    method: "DELETE",
  });
}

export async function apiTriggerPeerSync(): Promise<void> {
  await jsonRequest("/api/peers/sync", { method: "POST" });
}

export async function apiListSyncConflicts(): Promise<SyncConflict[]> {
  const data = await jsonRequest<{ conflicts: SyncConflict[] }>(
    "/api/sync/conflicts",
  );
  return data.conflicts;
}

export async function apiResolveSyncConflict(
  id: string,
  resolution: "keep_local" | "use_remote",
): Promise<SyncConflict[]> {
  const data = await jsonRequest<{ conflicts: SyncConflict[] }>(
    `/api/sync/conflicts/${encodeURIComponent(id)}/resolve`,
    {
      method: "POST",
      body: JSON.stringify({ resolution }),
    },
  );
  return data.conflicts;
}

export function apiSubscribeWorkspaceEvents(
  onEvent: (event: WorkspaceEvent) => void,
): () => void {
  const controller = new AbortController();
  let stopped = false;

  const run = async () => {
    let delayMs = 1_000;
    while (!stopped && !controller.signal.aborted) {
      try {
        const res = await fetch("/api/events", {
          headers: { accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        delayMs = 1_000;
        await consumeSse(res, (raw) => {
          if (raw.type === "workspace_changed" || raw.type === "peers_changed") {
            onEvent(raw as unknown as WorkspaceEvent);
          }
        });
      } catch {
        // Reconnect with backoff unless aborted.
      }
      if (stopped || controller.signal.aborted) break;
      await new Promise((r) => setTimeout(r, delayMs));
      delayMs = Math.min(delayMs * 2, 15_000);
    }
  };

  void run();
  return () => {
    stopped = true;
    controller.abort();
  };
}
