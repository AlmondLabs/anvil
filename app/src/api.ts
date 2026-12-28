import type {
  ChatMessage,
  ClearSecretsInput,
  CmdKRequest,
  CmdKResponse,
  ContextPackStaleStatus,
  McpServerStatus,
  NextEditRequest,
  NextEditResponse,
  PinnedSource,
  PostBundle,
  PostMeta,
  PostType,
  ProjectBundle,
  ProjectMeta,
  ResearchNote,
  ResearchNoteMeta,
  ResearchUpdateAction,
  SettingsEnvelope,
  SnapshotMeta,
  TabCompletionRequest,
  TabCompletionResponse,
  TabTelemetryStats,
  TrajectoryEventInput,
  TrajectorySettleInput,
  WorkspaceSettings,
} from "../../shared/types.ts";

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

export async function apiCreatePost(input: {
  title: string;
  postType: PostType;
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
  update: { title?: string; postType?: PostType; projectId?: string | null; markdown?: string },
  options?: { keepalive?: boolean },
): Promise<PostBundle> {
  const data = await jsonRequest<{ post: PostBundle }>(
    `/api/posts/${encodeURIComponent(postId)}/draft`,
    {
      method: "PUT",
      body: JSON.stringify(update),
      ...(options?.keepalive ? { keepalive: true } : {}),
    },
  );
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
  update: { title?: string; markdown?: string },
  options?: { keepalive?: boolean },
): Promise<ResearchNote> {
  const data = await jsonRequest<{ note: ResearchNote }>(
    `/api/projects/${encodeURIComponent(projectId)}/research/${encodeURIComponent(noteId)}`,
    {
      method: "PUT",
      body: JSON.stringify(update),
      ...(options?.keepalive ? { keepalive: true } : {}),
    },
  );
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
