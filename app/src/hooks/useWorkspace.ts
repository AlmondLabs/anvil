import { useCallback, useEffect, useRef, useState } from "react";
import {
  apiApplyResearchUpdate,
  apiCompactChat,
  apiContextPackStatus,
  apiCreatePost,
  apiCreateProject,
  apiCreateResearchNote,
  apiCreateSnapshot,
  apiDeletePost,
  apiDeleteProject,
  apiDeleteResearchNote,
  apiDistillProjectContextPack,
  apiGetChatUsage,
  apiGetMlxStatus,
  apiGetPost,
  apiGetProject,
  apiGetResearchNote,
  apiGetSettings,
  apiListModels,
  apiListPosts,
  apiListProjects,
  apiListProviders,
  apiMcpStatus,
  apiPinMcpSource,
  apiPinProjectMcpSource,
  apiProjectContextPackStatus,
  apiRefreshContextPack,
  apiRefreshProjectContextPack,
  apiResetChat,
  apiResolveChatToolCall,
  apiRestoreSnapshot,
  apiSaveContextPack,
  apiSaveDraft,
  apiSaveProjectContextPack,
  apiSaveResearchNote,
  apiSaveSettings,
  apiStartMlxServer,
  apiStopMlxServer,
  apiStreamChat,
  apiUnpinMcpSource,
  apiUnpinProjectMcpSource,
  apiUpdateChatProposalStatus,
  apiUpdateProject,
  apiVerifyProvider,
  apiWarmMlxPrefix,
} from "../api.ts";
import type { WorkspaceView } from "../components/LeftBinder.tsx";
import { EntitySaveQueue } from "../saveQueue.ts";
import { DEFAULT_SETTINGS } from "../../../shared/defaults.ts";
import type {
  CatalogModelInfo,
  ChatToolTrace,
  ChatUsageInfo,
  ClearSecretsInput,
  ConnectProviderInfo,
  ContextPackStaleStatus,
  McpServerStatus,
  MlxServerStatus,
  ModelSlot,
  ModelSlotRole,
  PostBundle,
  PostMeta,
  PostType,
  ProjectBundle,
  ProjectMeta,
  ProposedResearchUpdate,
  ProposedToolCall,
  ResearchNote,
  SecretStatus,
  WorkspaceSettings,
} from "../../../shared/types.ts";

const DEFAULT_SECRET_STATUS: SecretStatus = {
  backend: "keychain",
  providers: {
    anthropic: false,
    "openai-compatible": false,
    gemini: false,
    "mlx-local": false,
  },
  mcpServers: {},
};

export interface PinSourcePayload {
  kind: "mcp-resource" | "mcp-tool";
  title: string;
  serverId: string;
  resourceUri?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  rawText?: string;
}

export function useWorkspace() {
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [projectBundles, setProjectBundles] = useState<Record<string, ProjectBundle>>({});
  const [posts, setPosts] = useState<PostMeta[]>([]);
  const [activePost, setActivePost] = useState<PostBundle | null>(null);
  const [activeView, setActiveView] = useState<WorkspaceView>({
    kind: "post",
    postId: "",
  });
  const [activeNote, setActiveNote] = useState<ResearchNote | null>(null);
  const [distillingProject, setDistillingProject] = useState(false);

  const [settings, setSettings] = useState<WorkspaceSettings>(DEFAULT_SETTINGS);
  const [secretStatus, setSecretStatus] = useState<SecretStatus>(DEFAULT_SECRET_STATUS);
  const [providers, setProviders] = useState<ConnectProviderInfo[]>([]);
  const [catalogModels, setCatalogModels] = useState<CatalogModelInfo[]>([]);
  const [mlxStatus, setMlxStatus] = useState<MlxServerStatus | null>(null);
  const prevMlxStateRef = useRef<MlxServerStatus["state"] | null>(null);
  const lastWarmedKeyRef = useRef<string | null>(null);
  const [chatUsage, setChatUsage] = useState<ChatUsageInfo | null>(null);
  const [mcpStatuses, setMcpStatuses] = useState<McpServerStatus[]>([]);
  const [staleStatus, setStaleStatus] = useState<ContextPackStaleStatus | null>(null);
  const [projectStaleStatus, setProjectStaleStatus] =
    useState<ContextPackStaleStatus | null>(null);
  const [refreshingPack, setRefreshingPack] = useState(false);
  const [sendingChat, setSendingChat] = useState(false);
  const [streamingReply, setStreamingReply] = useState<{
    content: string;
    thinking: string;
    toolTraces: ChatToolTrace[];
    proposedToolCalls: ProposedToolCall[];
  } | null>(null);
  const [toast, setToast] = useState<{ message: string; isError?: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chatAbortRef = useRef<AbortController | null>(null);

  const showToast = useCallback((message: string, isError = false) => {
    setToast({ message, isError });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), isError ? 3600 : 2200);
  }, []);

  const reportError = useCallback(
    (label: string, err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`${label}: ${msg}`, true);
    },
    [showToast],
  );

  const saveQueueRef = useRef<EntitySaveQueue | null>(null);
  if (!saveQueueRef.current) {
    saveQueueRef.current = new EntitySaveQueue({
      onError: (_key, err) => reportError("Save failed", err),
    });
  }

  useEffect(() => {
    const queue = saveQueueRef.current!;
    const flushBestEffort = () => {
      queue.flushAllBestEffort();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushBestEffort();
      }
    };
    window.addEventListener("beforeunload", flushBestEffort);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("beforeunload", flushBestEffort);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const refreshMcpHealth = useCallback(async (postId?: string, projectId?: string) => {
    void apiMcpStatus()
      .then((res) => setMcpStatuses(res.servers))
      .catch(() => setMcpStatuses([]));
    if (postId) {
      void apiContextPackStatus(postId)
        .then(setStaleStatus)
        .catch(() => setStaleStatus(null));
    }
    if (projectId) {
      void apiProjectContextPackStatus(projectId)
        .then(setProjectStaleStatus)
        .catch(() => setProjectStaleStatus(null));
    } else {
      setProjectStaleStatus(null);
    }
  }, []);

  const refreshProjectBundle = useCallback(async (projectId: string) => {
    try {
      const bundle = await apiGetProject(projectId);
      setProjectBundles((prev) => ({ ...prev, [projectId]: bundle }));
      setProjects((prev) =>
        prev.some((p) => p.id === bundle.meta.id)
          ? prev.map((p) => (p.id === bundle.meta.id ? bundle.meta : p))
          : [bundle.meta, ...prev],
      );
      return bundle;
    } catch {
      return null;
    }
  }, []);

  const refreshMlxStatus = useCallback(async () => {
    try {
      const status = await apiGetMlxStatus();
      setMlxStatus(status);
      return status;
    } catch {
      return null;
    }
  }, []);

  const refreshProviderCatalog = useCallback(async () => {
    try {
      const [provRes, modelRes] = await Promise.all([
        apiListProviders(),
        apiListModels(),
      ]);
      setProviders(provRes.providers);
      setCatalogModels(modelRes.models);
      void refreshMlxStatus();
    } catch {
      // Non-fatal; catalog stays as last loaded.
    }
  }, [refreshMlxStatus]);

  // Poll MLX status globally while starting/downloading so TopBar & Settings stay live.
  useEffect(() => {
    if (mlxStatus?.state !== "starting") return;
    const timer = setInterval(() => {
      void refreshMlxStatus();
    }, 1500);
    return () => clearInterval(timer);
  }, [mlxStatus?.state, refreshMlxStatus]);

  // Refresh catalog and notify once when a background MLX start finishes or errors.
  useEffect(() => {
    const prev = prevMlxStateRef.current;
    const cur = mlxStatus?.state ?? null;
    prevMlxStateRef.current = cur;
    if (prev === "starting" && cur === "running") {
      void refreshProviderCatalog();
      showToast("Local MLX model ready");
    } else if (prev === "starting" && cur === "error") {
      void refreshProviderCatalog();
    }
  }, [mlxStatus?.state, refreshProviderCatalog, showToast]);

  // Background-warm the active draft's pinned prefix + Metal kernels on MLX sidecar
  // when switching drafts, models, voice excerpts, or Context Packs (never on typing).
  const activePostId = activePost?.meta.id ?? "";
  const activePostType = activePost?.meta.postType ?? "long-form";
  const activePostProjectId = activePost?.meta.projectId ?? "";
  const activePostContextPack = activePost?.contextPack ?? "";
  const activeProjectContextPack = activePostProjectId
    ? (projectBundles[activePostProjectId]?.contextPack ?? "")
    : "";
  const activeVoiceExcerpts =
    settings.voiceProfiles[activePostType]?.excerpts ?? "";
  const inlineProvider = settings.inlineModel.provider;
  const inlineModel = settings.inlineModel.model;

  useEffect(() => {
    if (
      inlineProvider !== "mlx-local" ||
      mlxStatus?.state !== "running" ||
      !activePostId
    ) {
      lastWarmedKeyRef.current = null;
      return;
    }

    const warmKey = [
      activePostId,
      activePostType,
      activePostProjectId,
      inlineModel,
      activePostContextPack,
      activeProjectContextPack,
      activeVoiceExcerpts,
    ].join("\u0000");

    if (warmKey === lastWarmedKeyRef.current) return;

    const controller = new AbortController();
    const timer = setTimeout(() => {
      lastWarmedKeyRef.current = warmKey;
      void apiWarmMlxPrefix(
        {
          postId: activePostId,
          contextPack: activePostContextPack,
          ...(activePostProjectId
            ? { projectContextPack: activeProjectContextPack }
            : {}),
        },
        controller.signal,
      ).catch(() => {});
    }, 800);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    inlineProvider,
    inlineModel,
    mlxStatus?.state,
    activePostId,
    activePostType,
    activePostProjectId,
    activePostContextPack,
    activeProjectContextPack,
    activeVoiceExcerpts,
  ]);

  const handleStartMlx = useCallback(
    async (opts?: { model?: string; baseUrl?: string }) => {
      try {
        setMlxStatus((prev) =>
          prev
            ? {
                ...prev,
                state: "starting",
                model: opts?.model ?? prev.model,
                baseUrl: opts?.baseUrl ?? prev.baseUrl,
                loadedModels: [],
                statusMessage: "Starting MLX server…",
                error: null,
              }
            : prev,
        );
        const res = await apiStartMlxServer(opts);
        setMlxStatus(res.status);
        setCatalogModels(res.models);
        void refreshProviderCatalog();
        if (res.status.state === "running") {
          showToast(
            res.status.managed
              ? "MLX server ready"
              : "Connected to existing MLX server",
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void refreshMlxStatus();
        if (!/canceled|superseded/i.test(msg)) {
          reportError("Could not start MLX server", err);
        }
      }
    },
    [refreshMlxStatus, refreshProviderCatalog, showToast, reportError],
  );

  const handleStopMlx = useCallback(async () => {
    try {
      const res = await apiStopMlxServer();
      setMlxStatus(res.status);
      void refreshProviderCatalog();
      showToast("MLX server stopped");
    } catch (err) {
      reportError("Could not stop MLX server", err);
    }
  }, [refreshProviderCatalog, showToast, reportError]);

  const refreshChatUsage = useCallback(async (postId?: string) => {
    if (!postId) {
      setChatUsage(null);
      return;
    }
    try {
      const usage = await apiGetChatUsage(postId);
      setChatUsage(usage);
    } catch {
      // Ignore usage read errors.
    }
  }, []);

  const loadWorkspace = useCallback(async () => {
    try {
      const [postList, projectList, settingsEnv] = await Promise.all([
        apiListPosts(),
        apiListProjects(),
        apiGetSettings(),
      ]);
      setSettings(settingsEnv.settings);
      setSecretStatus(settingsEnv.secretStatus);
      setPosts(postList);
      setProjects(projectList);
      void refreshProviderCatalog();

      const bundles = await Promise.all(
        projectList.map((p) => apiGetProject(p.id).catch(() => null)),
      );
      const bundleMap: Record<string, ProjectBundle> = {};
      for (const b of bundles) {
        if (b) bundleMap[b.meta.id] = b;
      }
      setProjectBundles(bundleMap);

      let activeId: string | undefined;
      let activeProjId: string | undefined;
      if (postList.length > 0) {
        const bundle = await apiGetPost(postList[0].id);
        setActivePost(bundle);
        setActiveView({ kind: "post", postId: bundle.meta.id });
        activeId = bundle.meta.id;
        activeProjId = bundle.meta.projectId;
      } else {
        const created = await apiCreatePost({
          title: "Untitled",
          postType: "long-form",
        });
        setPosts([created.meta]);
        setActivePost(created);
        setActiveView({ kind: "post", postId: created.meta.id });
        activeId = created.meta.id;
        activeProjId = created.meta.projectId;
      }
      void refreshMcpHealth(activeId, activeProjId);
      void refreshChatUsage(activeId);
      setError(null);
    } catch (err) {
      setError(
        `Could not connect to Anvil daemon: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setLoading(false);
    }
  }, [refreshMcpHealth, refreshProviderCatalog, refreshChatUsage]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  const flushAllSaves = useCallback(async () => {
    await saveQueueRef.current?.flushAll();
  }, []);

  const handleSelectPost = async (postId: string) => {
    try {
      await flushAllSaves();
      const bundle = await apiGetPost(postId);
      setActivePost(bundle);
      setActiveNote(null);
      setActiveView({ kind: "post", postId: bundle.meta.id });
      void refreshMcpHealth(bundle.meta.id, bundle.meta.projectId);
      void refreshChatUsage(bundle.meta.id);
    } catch (err) {
      reportError("Could not open draft", err);
    }
  };

  const handleCreatePost = async (
    title: string,
    postType: PostType,
    projectId?: string,
  ) => {
    try {
      await flushAllSaves();
      const created = await apiCreatePost({ title, postType, projectId });
      const updatedList = await apiListPosts();
      setPosts(updatedList);
      setActivePost(created);
      setActiveNote(null);
      setActiveView({ kind: "post", postId: created.meta.id });
      void refreshMcpHealth(created.meta.id, created.meta.projectId);
    } catch (err) {
      reportError("Could not create draft", err);
    }
  };

  const handleDeletePost = async (postId: string) => {
    try {
      saveQueueRef.current?.cancelKey(`draft:${postId}`);
      saveQueueRef.current?.cancelKey(`context:${postId}`);
      await apiDeletePost(postId);
      const updatedList = await apiListPosts();
      setPosts(updatedList);
      if (activePost?.meta.id === postId && updatedList.length > 0) {
        const next = await apiGetPost(updatedList[0].id);
        setActivePost(next);
        setActiveView({ kind: "post", postId: next.meta.id });
        void refreshMcpHealth(next.meta.id, next.meta.projectId);
      }
      showToast("Draft deleted");
    } catch (err) {
      reportError("Could not delete draft", err);
    }
  };

  const handleCreateProject = async (name: string) => {
    try {
      await flushAllSaves();
      const bundle = await apiCreateProject({ name });
      setProjects((prev) => [bundle.meta, ...prev]);
      setProjectBundles((prev) => ({ ...prev, [bundle.meta.id]: bundle }));
      setActiveView({ kind: "project-context", projectId: bundle.meta.id });
      void refreshMcpHealth(activePost?.meta.id, bundle.meta.id);
    } catch (err) {
      reportError("Could not create project", err);
    }
  };

  const handleRenameProject = async (projectId: string, name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const updated = await apiUpdateProject(projectId, { name: trimmed });
      setProjects((prev) =>
        prev.map((p) => (p.id === updated.meta.id ? updated.meta : p)),
      );
      setProjectBundles((prev) => ({ ...prev, [updated.meta.id]: updated }));
      showToast("Project renamed");
    } catch (err) {
      reportError("Could not rename project", err);
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    try {
      saveQueueRef.current?.cancelKey(`project-pack:${projectId}`);
      saveQueueRef.current?.cancelPrefix(`note:${projectId}:`);
      await apiDeleteProject(projectId);
      setProjects((prev) => prev.filter((p) => p.id !== projectId));
      setProjectBundles((prev) => {
        const next = { ...prev };
        delete next[projectId];
        return next;
      });
      const updatedList = await apiListPosts();
      setPosts(updatedList);
      if (activePost?.meta.projectId === projectId) {
        setActivePost((prev) => {
          if (!prev) return prev;
          const meta = { ...prev.meta };
          delete meta.projectId;
          return { ...prev, meta };
        });
      }
      if (
        (activeView.kind === "research" || activeView.kind === "project-context") &&
        activeView.projectId === projectId &&
        activePost
      ) {
        setActiveView({ kind: "post", postId: activePost.meta.id });
      }
      showToast("Project deleted");
    } catch (err) {
      reportError("Could not delete project", err);
    }
  };

  const handleSelectProjectContext = async (projectId: string) => {
    try {
      await flushAllSaves();
      if (!projectBundles[projectId]) {
        await refreshProjectBundle(projectId);
      }
      setActiveNote(null);
      setActiveView({ kind: "project-context", projectId });
      void refreshMcpHealth(activePost?.meta.id, projectId);
    } catch (err) {
      reportError("Could not open project context", err);
    }
  };

  const handleSelectResearchNote = async (projectId: string, noteId: string) => {
    try {
      await flushAllSaves();
      const [note] = await Promise.all([
        apiGetResearchNote(projectId, noteId),
        projectBundles[projectId] ? Promise.resolve(null) : refreshProjectBundle(projectId),
      ]);
      setActiveNote(note);
      setActiveView({ kind: "research", projectId, noteId: note.id });
      void refreshMcpHealth(activePost?.meta.id, projectId);
    } catch (err) {
      reportError("Could not open research note", err);
    }
  };

  const handleCreateResearchNote = async (projectId: string, title: string) => {
    try {
      await flushAllSaves();
      const note = await apiCreateResearchNote(projectId, { title, markdown: "" });
      await refreshProjectBundle(projectId);
      setActiveNote(note);
      setActiveView({ kind: "research", projectId, noteId: note.id });
    } catch (err) {
      reportError("Could not create note", err);
    }
  };

  const handleChangeProjectContextPack = (projectId: string, contextPack: string) => {
    setProjectBundles((prev) => {
      const cur = prev[projectId];
      if (!cur) return prev;
      return { ...prev, [projectId]: { ...cur, contextPack } };
    });
    saveQueueRef.current?.enqueue(
      `project-pack:${projectId}`,
      { contextPack },
      async (merged, keepalive) => {
        await apiSaveProjectContextPack(projectId, merged.contextPack, { keepalive });
      },
      400,
    );
  };

  const handleDistillProject = async (projectId: string) => {
    setDistillingProject(true);
    try {
      await flushAllSaves();
      const updated = await apiDistillProjectContextPack(projectId);
      setProjectBundles((prev) => ({ ...prev, [projectId]: updated }));
      setProjects((prev) =>
        prev.map((p) => (p.id === updated.meta.id ? updated.meta : p)),
      );
      showToast("Context Pack updated");
    } catch (err) {
      reportError("Distill failed", err);
    } finally {
      setDistillingProject(false);
    }
  };

  const handleChangeResearchNote = (
    projectId: string,
    noteId: string,
    patch: { title?: string; markdown?: string },
  ) => {
    setActiveNote((prev) => (prev ? { ...prev, ...patch } : prev));
    if (patch.title !== undefined) {
      setProjectBundles((prev) => {
        const cur = prev[projectId];
        if (!cur) return prev;
        return {
          ...prev,
          [projectId]: {
            ...cur,
            researchNotes: cur.researchNotes.map((n) =>
              n.id === noteId ? { ...n, title: patch.title ?? n.title } : n,
            ),
          },
        };
      });
    }
    saveQueueRef.current?.enqueue(
      `note:${projectId}:${noteId}`,
      patch,
      async (merged, keepalive) => {
        await apiSaveResearchNote(projectId, noteId, merged, { keepalive });
      },
      350,
    );
  };

  const handleDeleteResearchNote = async (projectId: string, noteId: string) => {
    try {
      saveQueueRef.current?.cancelKey(`note:${projectId}:${noteId}`);
      await apiDeleteResearchNote(projectId, noteId);
      await refreshProjectBundle(projectId);
      setActiveNote(null);
      setActiveView({ kind: "project-context", projectId });
      showToast("Research note deleted");
    } catch (err) {
      reportError("Could not delete note", err);
    }
  };

  const handlePinProjectSource = async (
    projectId: string,
    input: PinSourcePayload,
  ) => {
    try {
      await flushAllSaves();
      const { project } = await apiPinProjectMcpSource(projectId, input);
      setProjectBundles((prev) => ({ ...prev, [projectId]: project }));
      void refreshMcpHealth(activePost?.meta.id, projectId);
      showToast("Context Pack updated");
    } catch (err) {
      reportError("Could not pin source", err);
    }
  };

  const handleRefreshProjectPinned = async (projectId: string) => {
    setRefreshingPack(true);
    try {
      await flushAllSaves();
      const { project } = await apiRefreshProjectContextPack(projectId);
      setProjectBundles((prev) => ({ ...prev, [projectId]: project }));
      void refreshMcpHealth(activePost?.meta.id, projectId);
      showToast("Context Pack updated");
    } catch (err) {
      reportError("Refresh failed", err);
    } finally {
      setRefreshingPack(false);
    }
  };

  const handleUnpinProjectSource = async (projectId: string, sourceId: string) => {
    try {
      const { project } = await apiUnpinProjectMcpSource(projectId, sourceId);
      setProjectBundles((prev) => ({ ...prev, [projectId]: project }));
      void refreshMcpHealth(activePost?.meta.id, projectId);
    } catch (err) {
      reportError("Could not unpin source", err);
    }
  };

  const scheduleDraftSave = (
    postId: string,
    update: {
      title?: string;
      postType?: PostType;
      projectId?: string | null;
      markdown?: string;
    },
  ) => {
    saveQueueRef.current?.enqueue(
      `draft:${postId}`,
      update,
      async (merged, keepalive) => {
        const saved = await apiSaveDraft(postId, merged, { keepalive });
        setPosts((prev) =>
          prev.map((p) => (p.id === saved.meta.id ? saved.meta : p)),
        );
      },
      350,
    );
  };

  const handleTitleChange = (title: string) => {
    if (!activePost) return;
    setActivePost((prev) =>
      prev ? { ...prev, meta: { ...prev.meta, title } } : prev,
    );
    scheduleDraftSave(activePost.meta.id, { title });
  };

  const handlePostTypeChange = (postType: PostType) => {
    if (!activePost) return;
    setActivePost((prev) =>
      prev ? { ...prev, meta: { ...prev.meta, postType } } : prev,
    );
    scheduleDraftSave(activePost.meta.id, { postType });
  };

  const handleMovePostToProject = async (projectId: string) => {
    if (!activePost) return;
    try {
      await flushAllSaves();
      const nextProjectId = projectId || null;
      const saved = await apiSaveDraft(activePost.meta.id, {
        projectId: nextProjectId,
      });
      setActivePost(saved);
      setPosts((prev) =>
        prev.map((p) => (p.id === saved.meta.id ? saved.meta : p)),
      );
      if (nextProjectId && !projectBundles[nextProjectId]) {
        await refreshProjectBundle(nextProjectId);
      }
      void refreshMcpHealth(saved.meta.id, nextProjectId ?? undefined);
    } catch (err) {
      reportError("Could not move draft", err);
    }
  };

  const handleMarkdownChange = (markdown: string) => {
    if (!activePost) return;
    setActivePost((prev) => (prev ? { ...prev, markdown } : prev));
    scheduleDraftSave(activePost.meta.id, { markdown });
  };

  const handleContextPackChange = (contextPack: string) => {
    if (!activePost) return;
    const postId = activePost.meta.id;
    setActivePost((prev) => (prev ? { ...prev, contextPack } : prev));
    saveQueueRef.current?.enqueue(
      `context:${postId}`,
      { contextPack },
      async (merged, keepalive) => {
        await apiSaveContextPack(postId, merged.contextPack, { keepalive });
      },
      400,
    );
  };

  const handlePinSource = async (input: PinSourcePayload) => {
    if (!activePost) return;
    try {
      await flushAllSaves();
      const { post } = await apiPinMcpSource(activePost.meta.id, input);
      setActivePost(post);
      void refreshMcpHealth(post.meta.id, post.meta.projectId);
      showToast("Context Pack updated");
    } catch (err) {
      reportError("Could not pin source", err);
    }
  };

  const handleUnpinSource = async (sourceId: string) => {
    if (!activePost) return;
    try {
      const { post } = await apiUnpinMcpSource(activePost.meta.id, sourceId);
      setActivePost(post);
      void refreshMcpHealth(post.meta.id, post.meta.projectId);
    } catch (err) {
      reportError("Could not unpin source", err);
    }
  };

  const handleRefreshContextPack = async () => {
    if (!activePost) return;
    setRefreshingPack(true);
    try {
      await flushAllSaves();
      const { post } = await apiRefreshContextPack(activePost.meta.id);
      setActivePost(post);
      void refreshMcpHealth(post.meta.id, post.meta.projectId);
      showToast("Context Pack updated");
    } catch (err) {
      reportError("Refresh failed", err);
    } finally {
      setRefreshingPack(false);
    }
  };

  const handleCreateSnapshot = async (name: string, currentMd: string) => {
    if (!activePost) return;
    try {
      await flushAllSaves();
      await apiSaveDraft(activePost.meta.id, { markdown: currentMd });
      const snapshot = await apiCreateSnapshot(activePost.meta.id, name);
      setActivePost((prev) =>
        prev ? { ...prev, snapshots: [snapshot, ...prev.snapshots] } : prev,
      );
      showToast("Snapshot saved");
    } catch (err) {
      reportError("Snapshot failed", err);
    }
  };

  const handleRestoreSnapshot = async (
    snapshotId: string,
  ): Promise<PostBundle | null> => {
    if (!activePost) return null;
    try {
      saveQueueRef.current?.cancelKey(`draft:${activePost.meta.id}`);
      const restored = await apiRestoreSnapshot(activePost.meta.id, snapshotId);
      setActivePost(restored);
      setActiveView({ kind: "post", postId: restored.meta.id });
      showToast("Snapshot restored");
      return restored;
    } catch (err) {
      reportError("Restore failed", err);
      return null;
    }
  };

  const handleCancelChat = useCallback(() => {
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
  }, []);

  const handleSendChat = async (content: string) => {
    if (!activePost) return;
    const postId = activePost.meta.id;
    chatAbortRef.current?.abort();
    const controller = new AbortController();
    chatAbortRef.current = controller;

    setSendingChat(true);
    setStreamingReply({
      content: "",
      thinking: "",
      toolTraces: [],
      proposedToolCalls: [],
    });
    let addedUserId: string | null = null;
    try {
      await flushAllSaves();
      const { userMessage, assistantMessage } = await apiStreamChat(
        postId,
        content,
        {
          onUserMessage: (msg) => {
            addedUserId = msg.id;
            setActivePost((prev) =>
              prev && prev.meta.id === postId
                ? {
                    ...prev,
                    chatMessages: prev.chatMessages.some((m) => m.id === msg.id)
                      ? prev.chatMessages
                      : [...prev.chatMessages, msg],
                  }
                : prev,
            );
          },
          onDelta: (text) => {
            setStreamingReply((prev) => ({
              content: (prev?.content ?? "") + text,
              thinking: prev?.thinking ?? "",
              toolTraces: prev?.toolTraces ?? [],
              proposedToolCalls: prev?.proposedToolCalls ?? [],
            }));
          },
          onThinkingDelta: (text) => {
            setStreamingReply((prev) => ({
              content: prev?.content ?? "",
              thinking: (prev?.thinking ?? "") + text,
              toolTraces: prev?.toolTraces ?? [],
              proposedToolCalls: prev?.proposedToolCalls ?? [],
            }));
          },
          onToolTrace: (trace) => {
            setStreamingReply((prev) => ({
              content: prev?.content ?? "",
              thinking: prev?.thinking ?? "",
              toolTraces: [...(prev?.toolTraces ?? []), trace],
              proposedToolCalls: prev?.proposedToolCalls ?? [],
            }));
          },
          onProposedToolCall: (call) => {
            setStreamingReply((prev) => ({
              content: prev?.content ?? "",
              thinking: prev?.thinking ?? "",
              toolTraces: prev?.toolTraces ?? [],
              proposedToolCalls: [...(prev?.proposedToolCalls ?? []), call],
            }));
          },
        },
        controller.signal,
      );
      setActivePost((prev) => {
        if (!prev || prev.meta.id !== postId) return prev;
        const withUser =
          addedUserId || prev.chatMessages.some((m) => m.id === userMessage.id)
            ? prev.chatMessages
            : [...prev.chatMessages, userMessage];
        return {
          ...prev,
          chatMessages: [...withUser, assistantMessage],
        };
      });
      void refreshChatUsage(postId);
    } catch (err) {
      if ((err as { name?: string })?.name !== "AbortError") {
        reportError("Chat request failed", err);
      }
    } finally {
      if (chatAbortRef.current === controller) {
        chatAbortRef.current = null;
      }
      setStreamingReply(null);
      setSendingChat(false);
    }
  };

  const handleCompactChat = async () => {
    if (!activePost) return;
    try {
      const res = await apiCompactChat(activePost.meta.id);
      showToast(res.compacted ? "Chat context compacted" : "Nothing to compact yet");
      void refreshChatUsage(activePost.meta.id);
    } catch (err) {
      reportError("Compaction failed", err);
    }
  };

  const handleResetChat = async () => {
    if (!activePost) return;
    try {
      await apiResetChat(activePost.meta.id);
      showToast("Model context reset (history preserved)");
      void refreshChatUsage(activePost.meta.id);
    } catch (err) {
      reportError("Could not reset context", err);
    }
  };

  const handleSelectEditorialModel = async (nextSlot: ModelSlot) => {
    setSettings((prev) => ({ ...prev, editorialModel: nextSlot }));
    try {
      const saved = await apiSaveSettings({ editorialModel: nextSlot });
      setSettings(saved.settings);
      setSecretStatus(saved.secretStatus);
      void refreshChatUsage(activePost?.meta.id);
    } catch (err) {
      reportError("Could not switch model", err);
    }
  };

  const handleProvidersChanged = (payload: {
    providers: ConnectProviderInfo[];
    models: CatalogModelInfo[];
    settings?: WorkspaceSettings;
  }) => {
    setProviders(payload.providers);
    setCatalogModels(payload.models);
    if (payload.settings) {
      setSettings(payload.settings);
    }
  };

  const handleUpdateChatProposalStatus = async (
    proposalId: string,
    status: "pending" | "accepted" | "rejected" | "applied" | "dismissed",
    appliedTarget?: { projectId: string; noteId?: string },
  ) => {
    if (!activePost) return;
    try {
      const { chatMessages } = await apiUpdateChatProposalStatus(
        activePost.meta.id,
        proposalId,
        { status, appliedTarget },
      );
      setActivePost((prev) =>
        prev && prev.meta.id === activePost.meta.id ? { ...prev, chatMessages } : prev,
      );
    } catch (err) {
      reportError("Could not update proposal status", err);
    }
  };

  const handleResolveChatToolCall = async (
    callId: string,
    decision: "approve" | "reject",
  ) => {
    if (!activePost) return;
    try {
      const res = await apiResolveChatToolCall(
        activePost.meta.id,
        callId,
        decision,
      );
      if (res.live) {
        setStreamingReply((prev) =>
          prev
            ? {
                ...prev,
                proposedToolCalls: prev.proposedToolCalls.map((c) =>
                  c.id === callId
                    ? { ...c, status: decision === "approve" ? "approved" : "rejected" }
                    : c,
                ),
              }
            : prev,
        );
        return;
      }
      setActivePost((prev) =>
        prev && prev.meta.id === activePost.meta.id
          ? { ...prev, chatMessages: res.chatMessages }
          : prev,
      );
      if (decision === "approve") {
        showToast(res.result?.isError ? "Tool returned an error" : "Tool executed", res.result?.isError);
      }
    } catch (err) {
      reportError("Tool action failed", err);
    }
  };

  const handleApplyResearchUpdate = async (
    update: ProposedResearchUpdate,
  ): Promise<{ projectId: string; noteId?: string } | null> => {
    if (!activePost) return null;
    try {
      await flushAllSaves();
      let targetProjectId = update.projectId || activePost.meta.projectId;
      if (!targetProjectId) {
        const createdProj = await apiCreateProject({
          name: activePost.meta.title.trim() || "Research project",
        });
        targetProjectId = createdProj.meta.id;
        setProjects((prev) => [createdProj.meta, ...prev]);
        setProjectBundles((prev) => ({ ...prev, [targetProjectId!]: createdProj }));
        const updatedPost = await apiSaveDraft(activePost.meta.id, {
          projectId: targetProjectId,
        });
        setActivePost(updatedPost);
        setPosts((prev) =>
          prev.map((p) => (p.id === updatedPost.meta.id ? updatedPost.meta : p)),
        );
      }

      const res = await apiApplyResearchUpdate(targetProjectId, {
        action: update.action,
        noteId: update.noteId,
        title: update.title,
        content: update.content,
        source: "chat",
      });
      setProjectBundles((prev) => ({ ...prev, [targetProjectId!]: res.project }));
      setProjects((prev) =>
        prev.some((p) => p.id === res.project.meta.id)
          ? prev.map((p) => (p.id === res.project.meta.id ? res.project.meta : p))
          : [res.project.meta, ...prev],
      );

      if (
        res.note &&
        activeView.kind === "research" &&
        activeView.projectId === targetProjectId &&
        activeView.noteId === res.note.id
      ) {
        setActiveNote(res.note);
      }

      const appliedTarget = { projectId: targetProjectId, noteId: res.note?.id };
      await handleUpdateChatProposalStatus(update.id, "applied", appliedTarget);
      showToast("Saved to project research");
      return appliedTarget;
    } catch (err) {
      reportError("Could not apply research update", err);
      return null;
    }
  };

  const handleUpdateModelSlot = useCallback(
    async (role: ModelSlotRole, nextSlot: ModelSlot) => {
      const patch: Partial<WorkspaceSettings> =
        role === "inline"
          ? { inlineModel: nextSlot, activeProvider: nextSlot.provider }
          : { editorialModel: nextSlot };
      setSettings((prev) => ({ ...prev, ...patch }));
      try {
        const saved = await apiSaveSettings(patch);
        setSettings(saved.settings);
        setSecretStatus(saved.secretStatus);
        void refreshMlxStatus();
        void refreshProviderCatalog();
        void refreshChatUsage(activePost?.meta.id);
      } catch (err) {
        reportError("Could not switch model", err);
      }
    },
    [
      activePost?.meta.id,
      refreshChatUsage,
      refreshMlxStatus,
      refreshProviderCatalog,
      reportError,
    ],
  );

  const handleSaveSettings = async (
    next: WorkspaceSettings,
    clearSecrets?: ClearSecretsInput,
  ) => {
    try {
      const saved = await apiSaveSettings(next, clearSecrets);
      setSettings(saved.settings);
      setSecretStatus(saved.secretStatus);
      void refreshProviderCatalog();
      void refreshChatUsage(activePost?.meta.id);
      void refreshMcpHealth(activePost?.meta.id, activePost?.meta.projectId);
      showToast("Settings saved");
    } catch (err) {
      reportError("Could not save settings", err);
      throw err;
    }
  };

  const inlineProviderRef = useRef(settings.inlineModel.provider);
  inlineProviderRef.current = settings.inlineModel.provider;

  const handleTabError = useCallback((message: string) => {
    const rawId = inlineProviderRef.current;
    const normalized = rawId === "gemini" ? "google" : rawId;
    setProviders((prev) => {
      let changed = false;
      const next = prev.map((p) => {
        if (p.id !== rawId && p.id !== normalized) return p;
        if (p.lastError?.message === message && p.lastError?.source === "tab") {
          return p;
        }
        changed = true;
        return {
          ...p,
          lastError: {
            message,
            source: "tab" as const,
            at: new Date().toISOString(),
          },
        };
      });
      return changed ? next : prev;
    });
  }, []);

  const handleTabSuccess = useCallback(() => {
    const rawId = inlineProviderRef.current;
    const normalized = rawId === "gemini" ? "google" : rawId;
    setProviders((prev) => {
      let changed = false;
      const next = prev.map((p) => {
        if (p.id !== rawId && p.id !== normalized) return p;
        if (!p.lastError) return p;
        changed = true;
        return { ...p, lastError: null };
      });
      return changed ? next : prev;
    });
  }, []);

  const handleVerifyProvider = useCallback(
    async (providerId: string, modelId?: string) => {
      const res = await apiVerifyProvider(
        providerId,
        modelId ? { model: modelId } : undefined,
      );
      setProviders(res.providers);
      return { ok: res.ok, error: res.error };
    },
    [],
  );

  return {
    projects,
    projectBundles,
    posts,
    activePost,
    activeView,
    setActiveView,
    activeNote,
    distillingProject,
    settings,
    secretStatus,
    providers,
    catalogModels,
    mlxStatus,
    chatUsage,
    mcpStatuses,
    staleStatus,
    projectStaleStatus,
    refreshingPack,
    sendingChat,
    streamingReply,
    toast,
    showToast,
    loading,
    error,
    loadWorkspace,
    refreshProviderCatalog,
    refreshMlxStatus,
    handleStartMlx,
    handleStopMlx,
    handleProvidersChanged,
    handleTabError,
    handleTabSuccess,
    handleVerifyProvider,
    handleSelectEditorialModel,
    handleCompactChat,
    handleResetChat,
    flushAllSaves,
    handleSelectPost,
    handleCreatePost,
    handleDeletePost,
    handleCreateProject,
    handleRenameProject,
    handleDeleteProject,
    handleSelectProjectContext,
    handleSelectResearchNote,
    handleCreateResearchNote,
    handleChangeProjectContextPack,
    handleDistillProject,
    handleChangeResearchNote,
    handleDeleteResearchNote,
    handlePinProjectSource,
    handleRefreshProjectPinned,
    handleUnpinProjectSource,
    handleTitleChange,
    handlePostTypeChange,
    handleMovePostToProject,
    handleMarkdownChange,
    handleContextPackChange,
    handlePinSource,
    handleUnpinSource,
    handleRefreshContextPack,
    handleCreateSnapshot,
    handleRestoreSnapshot,
    handleSendChat,
    handleCancelChat,
    handleUpdateChatProposalStatus,
    handleResolveChatToolCall,
    handleApplyResearchUpdate,
    handleSaveSettings,
    handleUpdateModelSlot,
  };
}
