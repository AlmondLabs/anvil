import { useCallback, useEffect, useRef, useState } from "react";
import {
  SaveConflictError,
  apiApplyResearchUpdate,
  apiApproveProjectChatPost,
  apiCompactProjectChat,
  apiCreatePost,
  apiCreateProject,
  apiCreateProjectChat,
  apiCreateResearchNote,
  apiCreateSnapshot,
  apiDeletePost,
  apiDeleteProject,
  apiDeleteProjectChat,
  apiDeleteResearchNote,
  apiGetMlxStatus,
  apiGetPost,
  apiGetProject,
  apiGetProjectChat,
  apiGetProjectChatUsage,
  apiGetResearchNote,
  apiGetSettings,
  apiListModels,
  apiListPosts,
  apiListProjects,
  apiListProviders,
  apiListSyncConflicts,
  apiMoveProjectChat,
  apiRenameProjectChat,
  apiResolveProjectChatToolCall,
  apiResolveSyncConflict,
  apiRestoreSnapshot,
  apiRetryProjectChat,
  apiSaveDraft,
  apiSaveResearchNote,
  apiSaveSettings,
  apiStartMlxServer,
  apiStopMlxServer,
  apiStreamProjectChat,
  apiSubscribeWorkspaceEvents,
  apiUndoProjectChatResearchWrite,
  apiUpdateProject,
  apiUpdateProjectChatProposal,
  apiVerifyProvider,
  apiWarmMlxPrefix,
} from "../api.ts";
import type { WorkspaceView } from "../components/LeftBinder.tsx";
import { toast } from "../components/ui/sonner.tsx";
import { EntitySaveQueue } from "../saveQueue.ts";
import { DEFAULT_SETTINGS } from "../../../shared/defaults.ts";
import { estimateResearchNoteTokens } from "../../../shared/research-context.ts";
import {
  INBOX_PROJECT_ID,
  type AppliedResearchWrite,
  type CatalogModelInfo,
  type ChatActiveDocumentContext,
  type ChatAttachmentInput,
  type ChatThreadBundle,
  type ChatThreadMeta,
  type ChatToolTrace,
  type ChatUsageInfo,
  type ClearSecretsInput,
  type ConnectProviderInfo,
  type MlxServerStatus,
  type ModelSlot,
  type ModelSlotRole,
  type PostBundle,
  type PostMeta,
  type ProjectBundle,
  type ProjectMeta,
  type ProposedEdit,
  type ProposedPostCreation,
  type ProposedResearchUpdate,
  type ProposedToolCall,
  type ResearchNote,
  type SecretStatus,
  type SyncConflict,
  type WorkspaceSettings,
} from "../../../shared/types.ts";

export interface ActiveDocConflict {
  kind: "post" | "research";
  title: string;
  projectId?: string;
  noteId?: string;
  postId?: string;
  remotePost?: PostBundle;
  remoteNote?: ResearchNote;
}

export interface StreamingChatReply {
  threadId: string;
  content: string;
  thinking: string;
  toolTraces: ChatToolTrace[];
  proposedEdits: ProposedEdit[];
  proposedPostCreations: ProposedPostCreation[];
  proposedResearchUpdates: ProposedResearchUpdate[];
  appliedResearchWrites: AppliedResearchWrite[];
  proposedToolCalls: ProposedToolCall[];
}

function readStoredActiveChatMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem("anvil.activeChatByProject");
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

function writeStoredActiveChatMap(map: Record<string, string>): void {
  try {
    localStorage.setItem("anvil.activeChatByProject", JSON.stringify(map));
  } catch {}
}

function emptyStreamingReply(threadId: string): StreamingChatReply {
  return {
    threadId,
    content: "",
    thinking: "",
    toolTraces: [],
    proposedEdits: [],
    proposedPostCreations: [],
    proposedResearchUpdates: [],
    appliedResearchWrites: [],
    proposedToolCalls: [],
  };
}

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

  const [settings, setSettings] = useState<WorkspaceSettings>(DEFAULT_SETTINGS);
  const [secretStatus, setSecretStatus] = useState<SecretStatus>(DEFAULT_SECRET_STATUS);
  const [providers, setProviders] = useState<ConnectProviderInfo[]>([]);
  const [catalogModels, setCatalogModels] = useState<CatalogModelInfo[]>([]);
  const [mlxStatus, setMlxStatus] = useState<MlxServerStatus | null>(null);
  const prevMlxStateRef = useRef<MlxServerStatus["state"] | null>(null);
  const lastWarmedKeyRef = useRef<string | null>(null);
  const [chatUsage, setChatUsage] = useState<ChatUsageInfo | null>(null);
  const [activeChatThread, setActiveChatThread] = useState<ChatThreadBundle | null>(null);
  const [activeChatByProject, setActiveChatByProject] = useState<Record<string, string>>(
    readStoredActiveChatMap,
  );
  const [sendingChat, setSendingChat] = useState(false);
  const [movingChat, setMovingChat] = useState(false);
  const [streamingReply, setStreamingReply] = useState<StreamingChatReply | null>(null);
  const [syncConflicts, setSyncConflicts] = useState<SyncConflict[]>([]);
  const [activeDocConflict, setActiveDocConflict] = useState<ActiveDocConflict | null>(null);
  const [externalDocRevision, setExternalDocRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const chatAbortRef = useRef<AbortController | null>(null);
  const activeStreamIdRef = useRef(0);
  const activeChatByProjectRef = useRef(activeChatByProject);
  activeChatByProjectRef.current = activeChatByProject;
  const projectBundlesRef = useRef(projectBundles);
  projectBundlesRef.current = projectBundles;
  const loadedChatProjectRef = useRef<string | null>(null);
  const activePostRef = useRef<PostBundle | null>(null);
  activePostRef.current = activePost;
  const activeNoteRef = useRef<ResearchNote | null>(null);
  activeNoteRef.current = activeNote;
  const activeChatThreadRef = useRef<ChatThreadBundle | null>(null);
  activeChatThreadRef.current = activeChatThread;
  const activeViewRef = useRef<WorkspaceView>(activeView);
  activeViewRef.current = activeView;
  const postUpdatedAtRef = useRef<Record<string, string>>({});
  const noteUpdatedAtRef = useRef<Record<string, string>>({});

  const showToast = useCallback((message: string, isError = false) => {
    if (isError) {
      toast.error(message, { duration: 3600 });
    } else {
      toast.success(message, { duration: 2200 });
    }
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
    };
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
  // when switching drafts, titles, models, voice excerpts, or research note selection (never on typing).
  const activePostId = activePost?.meta.id ?? "";
  const activePostTitle = activePost?.meta.title ?? "";
  const activePostProjectId = activePost?.meta.projectId ?? "";
  const activePostResearchIds = activePost?.meta.tabResearchNoteIds ?? null;
  const activePostResearchIdsKey = JSON.stringify(activePostResearchIds);
  const activeProjectNotesKey = activePostProjectId
    ? (projectBundles[activePostProjectId]?.researchNotes ?? [])
        .map((n) => `${n.id}:${n.updatedAt}`)
        .join("|")
    : "";
  const activeVoiceExcerpts = settings.voiceProfile.excerpts ?? "";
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
      activePostTitle,
      activePostProjectId,
      inlineModel,
      activePostResearchIdsKey,
      activeProjectNotesKey,
      activeVoiceExcerpts,
    ].join("\u0000");

    if (warmKey === lastWarmedKeyRef.current) return;

    const controller = new AbortController();
    const timer = setTimeout(() => {
      lastWarmedKeyRef.current = warmKey;
      void apiWarmMlxPrefix(
        {
          postId: activePostId,
          postTitle: activePostTitle,
          researchNoteIds: activePostResearchIds,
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
    activePostTitle,
    activePostProjectId,
    activePostResearchIdsKey,
    activeProjectNotesKey,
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

  const rememberActiveChat = useCallback((projectId: string, threadId: string | null) => {
    setActiveChatByProject((prev) => {
      const next = { ...prev };
      if (threadId) next[projectId] = threadId;
      else delete next[projectId];
      writeStoredActiveChatMap(next);
      return next;
    });
  }, []);

  const upsertProjectChatMeta = useCallback((projectId: string, meta: ChatThreadMeta) => {
    setProjectBundles((prev) => {
      const cur = prev[projectId];
      if (!cur) return prev;
      const exists = cur.chatThreads.some((t) => t.id === meta.id);
      const nextThreads = exists
        ? cur.chatThreads.map((t) => (t.id === meta.id ? meta : t))
        : [meta, ...cur.chatThreads];
      nextThreads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return {
        ...prev,
        [projectId]: { ...cur, chatThreads: nextThreads },
      };
    });
  }, []);

  const refreshChatUsage = useCallback(
    async (projectId?: string, threadId?: string) => {
      if (!projectId || !threadId) {
        setChatUsage(null);
        return;
      }
      try {
        const usage = await apiGetProjectChatUsage(projectId, threadId);
        setChatUsage(usage);
      } catch {
        // Ignore usage read errors.
      }
    },
    [],
  );

  const loadProjectActiveChat = useCallback(
    async (projectId: string, bundleHint?: ProjectBundle | null) => {
      const bundle =
        bundleHint ??
        projectBundlesRef.current[projectId] ??
        (await refreshProjectBundle(projectId));
      const threads = bundle?.chatThreads ?? [];
      if (threads.length === 0) {
        setActiveChatThread(null);
        setChatUsage(null);
        return;
      }
      const rememberedId = activeChatByProjectRef.current[projectId];
      const targetId =
        rememberedId && threads.some((t) => t.id === rememberedId)
          ? rememberedId
          : threads[0].id;
      try {
        const { thread, usage } = await apiGetProjectChat(projectId, targetId);
        setActiveChatThread(thread);
        setChatUsage(usage);
        rememberActiveChat(projectId, thread.meta.id);
      } catch {
        setActiveChatThread(null);
        setChatUsage(null);
      }
    },
    [refreshProjectBundle, rememberActiveChat],
  );

  const currentProjectId =
    activeView.kind === "research" || activeView.kind === "empty-project"
      ? activeView.projectId
      : activePost?.meta.projectId ?? INBOX_PROJECT_ID;

  useEffect(() => {
    if (loading || !currentProjectId) return;
    if (loadedChatProjectRef.current === currentProjectId) return;
    loadedChatProjectRef.current = currentProjectId;
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    activeStreamIdRef.current += 1;
    setStreamingReply(null);
    setSendingChat(false);
    void loadProjectActiveChat(currentProjectId);
  }, [loading, currentProjectId, loadProjectActiveChat]);

  const loadWorkspace = useCallback(async () => {
    try {
      const [postList, projectList, settingsEnv, conflicts] = await Promise.all([
        apiListPosts(),
        apiListProjects(),
        apiGetSettings(),
        apiListSyncConflicts().catch(() => [] as SyncConflict[]),
      ]);
      setSettings(settingsEnv.settings);
      setSecretStatus(settingsEnv.secretStatus);
      setPosts(postList);
      setProjects(projectList);
      setSyncConflicts(conflicts);
      void refreshProviderCatalog();

      const bundles = await Promise.all(
        projectList.map((p) => apiGetProject(p.id).catch(() => null)),
      );
      const bundleMap: Record<string, ProjectBundle> = {};
      for (const b of bundles) {
        if (b) bundleMap[b.meta.id] = b;
      }
      setProjectBundles(bundleMap);

      let initialProjectId = INBOX_PROJECT_ID;
      if (postList.length > 0) {
        const bundle = await apiGetPost(postList[0].id);
        postUpdatedAtRef.current[bundle.meta.id] = bundle.meta.updatedAt;
        setActivePost(bundle);
        setActiveView({ kind: "post", postId: bundle.meta.id });
        initialProjectId = bundle.meta.projectId ?? INBOX_PROJECT_ID;
      } else {
        const created = await apiCreatePost({
          title: "Untitled",
          projectId: INBOX_PROJECT_ID,
        });
        postUpdatedAtRef.current[created.meta.id] = created.meta.updatedAt;
        setPosts([created.meta]);
        setActivePost(created);
        setActiveView({ kind: "post", postId: created.meta.id });
        initialProjectId = created.meta.projectId ?? INBOX_PROJECT_ID;
      }
      loadedChatProjectRef.current = initialProjectId;
      const initialBundle = bundleMap[initialProjectId];
      if (initialBundle && initialBundle.chatThreads.length > 0) {
        const rememberedId = activeChatByProjectRef.current[initialProjectId];
        const targetId =
          rememberedId && initialBundle.chatThreads.some((t) => t.id === rememberedId)
            ? rememberedId
            : initialBundle.chatThreads[0].id;
        try {
          const { thread, usage } = await apiGetProjectChat(initialProjectId, targetId);
          setActiveChatThread(thread);
          setChatUsage(usage);
          rememberActiveChat(initialProjectId, thread.meta.id);
        } catch {
          setActiveChatThread(null);
          setChatUsage(null);
        }
      } else {
        setActiveChatThread(null);
        setChatUsage(null);
      }
      setError(null);
    } catch (err) {
      setError(
        `Could not connect to Anvil daemon: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setLoading(false);
    }
  }, [refreshProviderCatalog, rememberActiveChat]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  // Live workspace SSE refresh from daemon (e.g. incoming Tailscale peer sync).
  useEffect(() => {
    if (loading) return;
    return apiSubscribeWorkspaceEvents((ev) => {
      if (ev.type !== "workspace_changed" && ev.type !== "peers_changed") return;
      void (async () => {
        try {
          if (ev.type === "workspace_changed" && ev.settings) {
            const env = await apiGetSettings();
            setSettings(env.settings);
            setSecretStatus(env.secretStatus);
          }
          const [nextPosts, nextProjects, nextConflicts] = await Promise.all([
            apiListPosts(),
            apiListProjects(),
            apiListSyncConflicts().catch(() => [] as SyncConflict[]),
          ]);
          setPosts(nextPosts);
          setProjects(nextProjects);
          setSyncConflicts(nextConflicts);

          const bundles = await Promise.all(
            nextProjects.map((p) => apiGetProject(p.id).catch(() => null)),
          );
          const bundleMap: Record<string, ProjectBundle> = {};
          for (const b of bundles) {
            if (b) bundleMap[b.meta.id] = b;
          }
          setProjectBundles(bundleMap);

          if (ev.type === "peers_changed" || ev.chats) {
            const curChat = activeChatThreadRef.current;
            if (curChat) {
              const refreshed = await apiGetProjectChat(
                curChat.meta.projectId,
                curChat.meta.id,
              ).catch(() => null);
              if (refreshed) {
                setActiveChatThread(refreshed.thread);
                setChatUsage(refreshed.usage);
              }
            }
          }

          if (ev.type !== "workspace_changed") return;
          const view = activeViewRef.current;
          if (ev.docs && view.kind === "post") {
            const cur = activePostRef.current;
            if (cur && cur.meta.id === view.postId) {
              const remote = await apiGetPost(cur.meta.id).catch(() => null);
              if (remote && remote.meta.updatedAt !== cur.meta.updatedAt) {
                if (saveQueueRef.current?.hasPendingKey(`draft:${cur.meta.id}`)) {
                  setActiveDocConflict({
                    kind: "post",
                    title: remote.meta.title,
                    postId: remote.meta.id,
                    remotePost: remote,
                  });
                } else {
                  postUpdatedAtRef.current[remote.meta.id] = remote.meta.updatedAt;
                  setActivePost(remote);
                  setExternalDocRevision((n) => n + 1);
                  setActiveDocConflict(null);
                }
              }
            }
          } else if (ev.docs && view.kind === "research") {
            const cur = activeNoteRef.current;
            if (cur && cur.id === view.noteId) {
              const remote = await apiGetResearchNote(
                view.projectId,
                view.noteId,
              ).catch(() => null);
              if (remote && remote.updatedAt !== cur.updatedAt) {
                const key = `note:${view.projectId}:${view.noteId}`;
                if (saveQueueRef.current?.hasPendingKey(key)) {
                  setActiveDocConflict({
                    kind: "research",
                    title: remote.title,
                    projectId: view.projectId,
                    noteId: remote.id,
                    remoteNote: remote,
                  });
                } else {
                  noteUpdatedAtRef.current[key] = remote.updatedAt;
                  setActiveNote(remote);
                  setExternalDocRevision((n) => n + 1);
                  setActiveDocConflict(null);
                }
              }
            }
          }
        } catch {
          // Ignore transient SSE refresh errors.
        }
      })();
    });
  }, [loading]);

  const flushAllSaves = useCallback(async () => {
    await saveQueueRef.current?.flushAll();
  }, []);

  const handleSelectPost = async (postId: string) => {
    try {
      await flushAllSaves();
      const bundle = await apiGetPost(postId);
      postUpdatedAtRef.current[bundle.meta.id] = bundle.meta.updatedAt;
      setActiveDocConflict(null);
      setActivePost(bundle);
      setActiveNote(null);
      setActiveView({ kind: "post", postId: bundle.meta.id });
      if (bundle.meta.projectId) {
        void refreshProjectBundle(bundle.meta.projectId);
      }
    } catch (err) {
      reportError("Could not open post", err);
    }
  };

  const handleEnterProject = async (projectId: string) => {
    try {
      await flushAllSaves();
      void refreshProjectBundle(projectId);
      const projectPosts = posts
        .filter((p) => (p.projectId ?? INBOX_PROJECT_ID) === projectId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (projectPosts.length > 0) {
        const bundle = await apiGetPost(projectPosts[0].id);
        setActivePost(bundle);
        setActiveNote(null);
        setActiveView({ kind: "post", postId: bundle.meta.id });
      } else {
        setActiveNote(null);
        setActiveView({ kind: "empty-project", projectId });
      }
    } catch (err) {
      reportError("Could not open project", err);
    }
  };

  const handleCreatePost = async (
    title: string,
    projectId: string = INBOX_PROJECT_ID,
  ): Promise<PostBundle | null> => {
    try {
      await flushAllSaves();
      const created = await apiCreatePost({ title, projectId });
      postUpdatedAtRef.current[created.meta.id] = created.meta.updatedAt;
      const updatedList = await apiListPosts();
      setPosts(updatedList);
      setActivePost(created);
      setActiveNote(null);
      setActiveView({ kind: "post", postId: created.meta.id });
      void refreshProjectBundle(created.meta.projectId ?? projectId);
      return created;
    } catch (err) {
      reportError("Could not create post", err);
      return null;
    }
  };

  const handleDeletePost = async (postId: string) => {
    try {
      const deleting = posts.find((p) => p.id === postId);
      const deletingProjectId = deleting?.projectId ?? INBOX_PROJECT_ID;
      saveQueueRef.current?.cancelKey(`draft:${postId}`);
      await apiDeletePost(postId);
      const updatedList = await apiListPosts();
      setPosts(updatedList);
      if (activePost?.meta.id === postId) {
        const nextInProject = updatedList.find(
          (p) => (p.projectId ?? INBOX_PROJECT_ID) === deletingProjectId,
        );
        if (nextInProject) {
          const next = await apiGetPost(nextInProject.id);
          setActivePost(next);
          setActiveView({ kind: "post", postId: next.meta.id });
        } else if (updatedList.length > 0) {
          const fallback = await apiGetPost(updatedList[0].id);
          setActivePost(fallback);
          setActiveView({ kind: "empty-project", projectId: deletingProjectId });
        }
      }
      showToast("Post deleted");
    } catch (err) {
      reportError("Could not delete post", err);
    }
  };

  const handleCreateProject = async (name: string): Promise<string | null> => {
    try {
      await flushAllSaves();
      const bundle = await apiCreateProject({ name });
      setProjects((prev) => [bundle.meta, ...prev]);
      setProjectBundles((prev) => ({ ...prev, [bundle.meta.id]: bundle }));
      setActiveNote(null);
      setActiveView({ kind: "empty-project", projectId: bundle.meta.id });
      return bundle.meta.id;
    } catch (err) {
      reportError("Could not create project", err);
      return null;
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

  const handleDeleteProject = async (projectId: string): Promise<boolean> => {
    if (projectId === INBOX_PROJECT_ID) return false;
    try {
      saveQueueRef.current?.cancelPrefix(`note:${projectId}:`);
      await apiDeleteProject(projectId);
      setProjects((prev) => prev.filter((p) => p.id !== projectId));
      setProjectBundles((prev) => {
        const next = { ...prev };
        delete next[projectId];
        return next;
      });
      rememberActiveChat(projectId, null);
      if (loadedChatProjectRef.current === projectId) {
        loadedChatProjectRef.current = null;
      }
      if (activeChatThread?.meta.projectId === projectId) {
        chatAbortRef.current?.abort();
        chatAbortRef.current = null;
        activeStreamIdRef.current += 1;
        setActiveChatThread(null);
        setStreamingReply(null);
        setSendingChat(false);
        setChatUsage(null);
      }
      const updatedList = await apiListPosts();
      setPosts(updatedList);
      void refreshProjectBundle(INBOX_PROJECT_ID);
      if (activePost?.meta.projectId === projectId) {
        setActivePost((prev) =>
          prev
            ? { ...prev, meta: { ...prev.meta, projectId: INBOX_PROJECT_ID } }
            : prev,
        );
      }
      if (
        (activeView.kind === "research" ||
          activeView.kind === "empty-project") &&
        activeView.projectId === projectId
      ) {
        const inboxPosts = updatedList.filter(
          (p) => (p.projectId ?? INBOX_PROJECT_ID) === INBOX_PROJECT_ID,
        );
        if (inboxPosts.length > 0) {
          const next = await apiGetPost(inboxPosts[0].id);
          setActivePost(next);
          setActiveNote(null);
          setActiveView({ kind: "post", postId: next.meta.id });
        } else {
          setActiveNote(null);
          setActiveView({ kind: "empty-project", projectId: INBOX_PROJECT_ID });
        }
      }
      showToast("Project deleted (posts moved to Inbox)");
      return true;
    } catch (err) {
      reportError("Could not delete project", err);
      return false;
    }
  };

  const handleSelectResearchNote = async (projectId: string, noteId: string) => {
    try {
      await flushAllSaves();
      const [note] = await Promise.all([
        apiGetResearchNote(projectId, noteId),
        projectBundles[projectId] ? Promise.resolve(null) : refreshProjectBundle(projectId),
      ]);
      noteUpdatedAtRef.current[`note:${projectId}:${noteId}`] = note.updatedAt;
      setActiveDocConflict(null);
      setActiveNote(note);
      setActiveView({ kind: "research", projectId, noteId: note.id });
    } catch (err) {
      reportError("Could not open research note", err);
    }
  };

  const handleCreateResearchNote = async (
    projectId: string,
    title: string,
  ): Promise<ResearchNote | null> => {
    try {
      await flushAllSaves();
      const note = await apiCreateResearchNote(projectId, { title, markdown: "" });
      noteUpdatedAtRef.current[`note:${projectId}:${note.id}`] = note.updatedAt;
      await refreshProjectBundle(projectId);
      setActiveNote(note);
      setActiveView({ kind: "research", projectId, noteId: note.id });
      return note;
    } catch (err) {
      reportError("Could not create note", err);
      return null;
    }
  };

  const handleChangeResearchNote = (
    projectId: string,
    noteId: string,
    patch: { title?: string; markdown?: string },
  ) => {
    const prevNote = activeNoteRef.current?.id === noteId ? activeNoteRef.current : null;
    const optimisticTitle = patch.title ?? prevNote?.title ?? "";
    const optimisticMarkdown = patch.markdown ?? prevNote?.markdown ?? "";
    const optimisticTokens = prevNote
      ? estimateResearchNoteTokens(optimisticTitle, optimisticMarkdown)
      : undefined;
    setActiveNote((prev) =>
      prev
        ? {
            ...prev,
            ...patch,
            ...(optimisticTokens !== undefined
              ? { estimatedTokens: optimisticTokens }
              : {}),
          }
        : prev,
    );
    if (patch.title !== undefined || optimisticTokens !== undefined) {
      setProjectBundles((prev) => {
        const cur = prev[projectId];
        if (!cur) return prev;
        return {
          ...prev,
          [projectId]: {
            ...cur,
            researchNotes: cur.researchNotes.map((n) =>
              n.id === noteId
                ? {
                    ...n,
                    title: patch.title ?? n.title,
                    ...(optimisticTokens !== undefined
                      ? { estimatedTokens: optimisticTokens }
                      : {}),
                  }
                : n,
            ),
          },
        };
      });
    }
    const noteKey = `note:${projectId}:${noteId}`;
    saveQueueRef.current?.enqueue(
      noteKey,
      patch,
      async (merged, keepalive) => {
        const expectedUpdatedAt = noteUpdatedAtRef.current[noteKey];
        try {
          const saved = await apiSaveResearchNote(
            projectId,
            noteId,
            { ...merged, ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}) },
            { keepalive },
          );
          const nextTokens =
            saved.estimatedTokens ??
            estimateResearchNoteTokens(saved.title, saved.markdown);
          noteUpdatedAtRef.current[noteKey] = saved.updatedAt;
          setProjectBundles((prev) => {
            const cur = prev[projectId];
            if (!cur) return prev;
            return {
              ...prev,
              [projectId]: {
                ...cur,
                researchNotes: cur.researchNotes.map((n) =>
                  n.id === noteId
                    ? {
                        ...n,
                        title: saved.title,
                        updatedAt: saved.updatedAt,
                        estimatedTokens: nextTokens,
                      }
                    : n,
                ),
              },
            };
          });
          setActiveNote((prev) =>
            prev && prev.id === noteId
              ? {
                  ...prev,
                  updatedAt: saved.updatedAt,
                  estimatedTokens: nextTokens,
                }
              : prev,
          );
        } catch (err) {
          if (err instanceof SaveConflictError) {
            setActiveDocConflict({
              kind: "research",
              title: err.note?.title ?? activeNoteRef.current?.title ?? "Research note",
              projectId,
              noteId,
              remoteNote: err.note,
            });
            return;
          }
          throw err;
        }
      },
      350,
    );
  };

  const handleRenameResearchNote = async (
    projectId: string,
    noteId: string,
    title: string,
  ) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      saveQueueRef.current?.cancelKey(`note:${projectId}:${noteId}`);
      const saved = await apiSaveResearchNote(projectId, noteId, {
        title: trimmed,
      });
      const nextTokens =
        saved.estimatedTokens ??
        estimateResearchNoteTokens(saved.title, saved.markdown);
      setProjectBundles((prev) => {
        const cur = prev[projectId];
        if (!cur) return prev;
        return {
          ...prev,
          [projectId]: {
            ...cur,
            researchNotes: cur.researchNotes.map((n) =>
              n.id === noteId
                ? {
                    ...n,
                    title: saved.title,
                    updatedAt: saved.updatedAt,
                    estimatedTokens: nextTokens,
                  }
                : n,
            ),
          },
        };
      });
      setActiveNote((prev) =>
        prev && prev.id === noteId
          ? {
              ...prev,
              title: saved.title,
              updatedAt: saved.updatedAt,
              estimatedTokens: nextTokens,
            }
          : prev,
      );
      showToast("Note renamed");
    } catch (err) {
      reportError("Could not rename note", err);
    }
  };

  const handleDeleteResearchNote = async (projectId: string, noteId: string) => {
    try {
      saveQueueRef.current?.cancelKey(`note:${projectId}:${noteId}`);
      await apiDeleteResearchNote(projectId, noteId);
      await refreshProjectBundle(projectId);
      if (
        activeView.kind === "research" &&
        activeView.projectId === projectId &&
        activeView.noteId === noteId
      ) {
        await handleEnterProject(projectId);
      }
      showToast("Research note deleted");
    } catch (err) {
      reportError("Could not delete note", err);
    }
  };

  const scheduleDraftSave = (
    postId: string,
    update: {
      title?: string;
      projectId?: string | null;
      markdown?: string;
      tabResearchNoteIds?: string[] | null;
    },
  ) => {
    saveQueueRef.current?.enqueue(
      `draft:${postId}`,
      update,
      async (merged, keepalive) => {
        const expectedUpdatedAt = postUpdatedAtRef.current[postId];
        try {
          const saved = await apiSaveDraft(
            postId,
            { ...merged, ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}) },
            { keepalive },
          );
          postUpdatedAtRef.current[saved.meta.id] = saved.meta.updatedAt;
          setPosts((prev) =>
            prev.map((p) => (p.id === saved.meta.id ? saved.meta : p)),
          );
          setActivePost((prev) =>
            prev && prev.meta.id === saved.meta.id
              ? { ...prev, meta: { ...prev.meta, updatedAt: saved.meta.updatedAt } }
              : prev,
          );
        } catch (err) {
          if (err instanceof SaveConflictError) {
            setActiveDocConflict({
              kind: "post",
              title: err.post?.meta.title ?? activePostRef.current?.meta.title ?? "Post",
              postId,
              remotePost: err.post,
            });
            return;
          }
          throw err;
        }
      },
      350,
    );
  };

  const handleReloadRemoteDoc = useCallback(async () => {
    const conflict = activeDocConflict;
    if (!conflict) return;
    if (conflict.kind === "post" && conflict.postId) {
      saveQueueRef.current?.cancelKey(`draft:${conflict.postId}`);
      const remote =
        conflict.remotePost ?? (await apiGetPost(conflict.postId).catch(() => null));
      if (remote) {
        postUpdatedAtRef.current[remote.meta.id] = remote.meta.updatedAt;
        setActivePost(remote);
        setExternalDocRevision((n) => n + 1);
      }
    } else if (
      conflict.kind === "research" &&
      conflict.projectId &&
      conflict.noteId
    ) {
      const key = `note:${conflict.projectId}:${conflict.noteId}`;
      saveQueueRef.current?.cancelKey(key);
      const remote =
        conflict.remoteNote ??
        (await apiGetResearchNote(conflict.projectId, conflict.noteId).catch(
          () => null,
        ));
      if (remote) {
        noteUpdatedAtRef.current[key] = remote.updatedAt;
        setActiveNote(remote);
        setExternalDocRevision((n) => n + 1);
      }
    }
    setActiveDocConflict(null);
  }, [activeDocConflict]);

  const handleKeepLocalDoc = useCallback(async () => {
    const conflict = activeDocConflict;
    if (!conflict) return;
    try {
      if (conflict.kind === "post" && conflict.postId && activePostRef.current) {
        const cur = activePostRef.current;
        saveQueueRef.current?.cancelKey(`draft:${conflict.postId}`);
        const saved = await apiSaveDraft(conflict.postId, {
          title: cur.meta.title,
          markdown: cur.markdown,
        });
        postUpdatedAtRef.current[saved.meta.id] = saved.meta.updatedAt;
        setPosts((prev) =>
          prev.map((p) => (p.id === saved.meta.id ? saved.meta : p)),
        );
        setActivePost((prev) =>
          prev && prev.meta.id === saved.meta.id
            ? { ...prev, meta: { ...prev.meta, updatedAt: saved.meta.updatedAt } }
            : prev,
        );
      } else if (
        conflict.kind === "research" &&
        conflict.projectId &&
        conflict.noteId &&
        activeNoteRef.current
      ) {
        const cur = activeNoteRef.current;
        const key = `note:${conflict.projectId}:${conflict.noteId}`;
        saveQueueRef.current?.cancelKey(key);
        const saved = await apiSaveResearchNote(conflict.projectId, conflict.noteId, {
          title: cur.title,
          markdown: cur.markdown,
        });
        noteUpdatedAtRef.current[key] = saved.updatedAt;
        setActiveNote((prev) =>
          prev && prev.id === saved.id ? { ...prev, updatedAt: saved.updatedAt } : prev,
        );
      }
      setActiveDocConflict(null);
    } catch (err) {
      reportError("Could not keep local edits", err);
    }
  }, [activeDocConflict, reportError]);

  const handleResolveSyncConflict = useCallback(
    async (id: string, resolution: "keep_local" | "use_remote") => {
      try {
        const next = await apiResolveSyncConflict(id, resolution);
        setSyncConflicts(next);
        showToast(
          resolution === "use_remote"
            ? "Applied other Mac's version"
            : "Kept this Mac's version",
        );
      } catch (err) {
        reportError("Could not resolve conflict", err);
      }
    },
    [reportError, showToast],
  );

  const handleTitleChange = (title: string) => {
    if (!activePost) return;
    setActivePost((prev) =>
      prev ? { ...prev, meta: { ...prev.meta, title } } : prev,
    );
    scheduleDraftSave(activePost.meta.id, { title });
  };

  const handleRenamePost = async (postId: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      await flushAllSaves();
      const saved = await apiSaveDraft(postId, { title: trimmed });
      postUpdatedAtRef.current[saved.meta.id] = saved.meta.updatedAt;
      setPosts((prev) =>
        prev.map((p) => (p.id === saved.meta.id ? saved.meta : p)),
      );
      setActivePost((prev) =>
        prev && prev.meta.id === saved.meta.id
          ? { ...prev, meta: saved.meta }
          : prev,
      );
    } catch (err) {
      reportError("Could not rename post", err);
    }
  };

  const handleMovePostToProject = async (
    postId: string,
    projectId: string,
  ): Promise<string | null> => {
    try {
      await flushAllSaves();
      const nextProjectId = projectId.trim() || INBOX_PROJECT_ID;
      const saved = await apiSaveDraft(postId, {
        projectId: nextProjectId,
      });
      setPosts((prev) =>
        prev.map((p) => (p.id === saved.meta.id ? saved.meta : p)),
      );
      if (activePost?.meta.id === saved.meta.id) {
        setActivePost(saved);
      }
      if (!projectBundles[nextProjectId]) {
        await refreshProjectBundle(nextProjectId);
      }
      const projName =
        projectBundles[nextProjectId]?.meta.name ??
        projects.find((p) => p.id === nextProjectId)?.name ??
        "project";
      showToast(`Moved to ${projName}`);
      return nextProjectId;
    } catch (err) {
      reportError("Could not move post", err);
      return null;
    }
  };

  const handleChangePostResearchNotes = (noteIds: string[] | null) => {
    if (!activePost) return;
    const postId = activePost.meta.id;
    const applyIds = (meta: PostMeta): PostMeta => {
      if (noteIds === null) {
        const next = { ...meta };
        delete next.tabResearchNoteIds;
        return next;
      }
      return { ...meta, tabResearchNoteIds: noteIds };
    };
    setActivePost((prev) =>
      prev && prev.meta.id === postId ? { ...prev, meta: applyIds(prev.meta) } : prev,
    );
    setPosts((prev) =>
      prev.map((p) => (p.id === postId ? applyIds(p) : p)),
    );
    scheduleDraftSave(postId, { tabResearchNoteIds: noteIds });
  };

  const handleMarkdownChange = (markdown: string) => {
    if (!activePost) return;
    setActivePost((prev) => (prev ? { ...prev, markdown } : prev));
    scheduleDraftSave(activePost.meta.id, { markdown });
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

  const handleMoveChatToThisMac = useCallback(async () => {
    const cur = activeChatThreadRef.current;
    if (!cur) return;
    setMovingChat(true);
    try {
      const { thread, usage } = await apiMoveProjectChat(
        cur.meta.projectId,
        cur.meta.id,
      );
      setActiveChatThread(thread);
      setChatUsage(usage);
      upsertProjectChatMeta(thread.meta.projectId, thread.meta);
      showToast("Moved chat to this Mac");
    } catch (err) {
      reportError("Could not move chat", err);
    } finally {
      setMovingChat(false);
    }
  }, [reportError, showToast, upsertProjectChatMeta]);

  const buildActiveDocumentContext = useCallback((): ChatActiveDocumentContext => {
    if (activeView.kind === "research" && activeNote) {
      return { kind: "research", noteId: activeNote.id, title: activeNote.title };
    }
    if (activeView.kind === "empty-project") {
      return { kind: "empty-project" };
    }
    if (activePost) {
      return {
        kind: "post",
        postId: activePost.meta.id,
        title: activePost.meta.title,
      };
    }
    return { kind: "empty-project" };
  }, [activeView, activeNote, activePost]);

  const handleSelectChatThread = async (projectId: string, threadId: string) => {
    if (activeChatThread?.meta.id === threadId && activeChatThread.meta.projectId === projectId) {
      return;
    }
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    activeStreamIdRef.current += 1;
    setStreamingReply(null);
    setSendingChat(false);
    try {
      const { thread, usage } = await apiGetProjectChat(projectId, threadId);
      loadedChatProjectRef.current = projectId;
      setActiveChatThread(thread);
      setChatUsage(usage);
      rememberActiveChat(projectId, thread.meta.id);
    } catch (err) {
      reportError("Could not open chat", err);
    }
  };

  const handleCreateChatThread = async (
    projectId: string = currentProjectId,
  ): Promise<ChatThreadBundle | null> => {
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    activeStreamIdRef.current += 1;
    setStreamingReply(null);
    setSendingChat(false);
    try {
      const created = await apiCreateProjectChat(projectId);
      loadedChatProjectRef.current = projectId;
      upsertProjectChatMeta(projectId, created.meta);
      setActiveChatThread(created);
      rememberActiveChat(projectId, created.meta.id);
      setChatUsage(null);
      return created;
    } catch (err) {
      reportError("Could not create chat", err);
      return null;
    }
  };

  const handleRenameChatThread = async (
    projectId: string,
    threadId: string,
    title: string,
  ) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      const meta = await apiRenameProjectChat(projectId, threadId, trimmed);
      upsertProjectChatMeta(projectId, meta);
      setActiveChatThread((prev) =>
        prev && prev.meta.id === threadId ? { ...prev, meta } : prev,
      );
      showToast("Chat renamed");
    } catch (err) {
      reportError("Could not rename chat", err);
    }
  };

  const handleDeleteChatThread = async (projectId: string, threadId: string) => {
    try {
      if (activeChatThread?.meta.id === threadId) {
        chatAbortRef.current?.abort();
        chatAbortRef.current = null;
        activeStreamIdRef.current += 1;
        setStreamingReply(null);
        setSendingChat(false);
      }
      await apiDeleteProjectChat(projectId, threadId);
      const updatedBundle = await refreshProjectBundle(projectId);
      if (activeChatThread?.meta.id === threadId) {
        const remaining = updatedBundle?.chatThreads ?? [];
        if (remaining.length > 0) {
          const { thread, usage } = await apiGetProjectChat(projectId, remaining[0].id);
          setActiveChatThread(thread);
          setChatUsage(usage);
          rememberActiveChat(projectId, thread.meta.id);
        } else {
          setActiveChatThread(null);
          setChatUsage(null);
          rememberActiveChat(projectId, null);
        }
      }
      showToast("Chat deleted");
    } catch (err) {
      reportError("Could not delete chat", err);
    }
  };

  const applyResearchSyncAfterWrite = useCallback(
    (projectId: string, project?: ProjectBundle) => {
      if (!project) return;
      setProjectBundles((prev) => ({ ...prev, [projectId]: project }));
      setProjects((prev) =>
        prev.map((p) => (p.id === project.meta.id ? project.meta : p)),
      );
      if (activeView.kind === "research" && activeView.projectId === projectId && activeNote) {
        void apiGetResearchNote(projectId, activeNote.id)
          .then((fresh) => {
            setActiveNote((cur) => (cur && cur.id === fresh.id ? fresh : cur));
          })
          .catch(() => {});
      }
    },
    [activeView, activeNote],
  );

  const makeStreamHandlers = (
    streamId: number,
    projectId: string,
    threadId: string,
    onAddedUser?: (id: string) => void,
  ) => ({
    onUserMessage: (msg: ChatThreadBundle["messages"][number], meta?: ChatThreadMeta) => {
      if (activeStreamIdRef.current !== streamId) return;
      onAddedUser?.(msg.id);
      if (meta) upsertProjectChatMeta(projectId, meta);
      setActiveChatThread((prev) => {
        if (!prev || prev.meta.id !== threadId) return prev;
        return {
          meta: meta ?? prev.meta,
          messages: prev.messages.some((m) => m.id === msg.id)
            ? prev.messages
            : [...prev.messages, msg],
        };
      });
    },
    onDelta: (text: string) => {
      if (activeStreamIdRef.current !== streamId) return;
      setStreamingReply((prev) => {
        const base = prev ?? emptyStreamingReply(threadId);
        return { ...base, content: base.content + text };
      });
    },
    onThinkingDelta: (text: string) => {
      if (activeStreamIdRef.current !== streamId) return;
      setStreamingReply((prev) => {
        const base = prev ?? emptyStreamingReply(threadId);
        return { ...base, thinking: base.thinking + text };
      });
    },
    onToolTrace: (trace: ChatToolTrace) => {
      if (activeStreamIdRef.current !== streamId) return;
      setStreamingReply((prev) => {
        const base = prev ?? emptyStreamingReply(threadId);
        return { ...base, toolTraces: [...base.toolTraces, trace] };
      });
    },
    onToolTraceUpdate: (id: string, status: "done" | "error", summary?: string) => {
      if (activeStreamIdRef.current !== streamId) return;
      setStreamingReply((prev) => {
        const base = prev ?? emptyStreamingReply(threadId);
        return {
          ...base,
          toolTraces: base.toolTraces.map((t) =>
            t.id === id ? { ...t, status, ...(summary ? { summary } : {}) } : t,
          ),
        };
      });
    },
    onProposedEdit: (edit: ProposedEdit) => {
      if (activeStreamIdRef.current !== streamId) return;
      setStreamingReply((prev) => {
        const base = prev ?? emptyStreamingReply(threadId);
        return { ...base, proposedEdits: [...base.proposedEdits, edit] };
      });
    },
    onProposedPost: (post: ProposedPostCreation) => {
      if (activeStreamIdRef.current !== streamId) return;
      setStreamingReply((prev) => {
        const base = prev ?? emptyStreamingReply(threadId);
        return {
          ...base,
          proposedPostCreations: [...base.proposedPostCreations, post],
        };
      });
    },
    onProposedResearch: (update: ProposedResearchUpdate) => {
      if (activeStreamIdRef.current !== streamId) return;
      setStreamingReply((prev) => {
        const base = prev ?? emptyStreamingReply(threadId);
        return {
          ...base,
          proposedResearchUpdates: [...base.proposedResearchUpdates, update],
        };
      });
    },
    onResearchWrite: (write: AppliedResearchWrite) => {
      if (activeStreamIdRef.current !== streamId) return;
      setStreamingReply((prev) => {
        const base = prev ?? emptyStreamingReply(threadId);
        return {
          ...base,
          appliedResearchWrites: [...base.appliedResearchWrites, write],
        };
      });
      void refreshProjectBundle(projectId);
      if (
        activeView.kind === "research" &&
        activeView.projectId === projectId &&
        activeNote?.id === write.noteId
      ) {
        void apiGetResearchNote(projectId, write.noteId)
          .then((fresh) => setActiveNote((cur) => (cur && cur.id === fresh.id ? fresh : cur)))
          .catch(() => {});
      }
    },
    onProposedToolCall: (call: ProposedToolCall) => {
      if (activeStreamIdRef.current !== streamId) return;
      setStreamingReply((prev) => {
        const base = prev ?? emptyStreamingReply(threadId);
        return { ...base, proposedToolCalls: [...base.proposedToolCalls, call] };
      });
    },
  });

  const handleSendChat = async (
    content: string,
    attachments: ChatAttachmentInput[] = [],
  ) => {
    const projectId = currentProjectId;
    if (!projectId) return;
    await flushAllSaves();

    let thread =
      activeChatThread && activeChatThread.meta.projectId === projectId
        ? activeChatThread
        : null;
    if (!thread) {
      thread = await handleCreateChatThread(projectId);
      if (!thread) return;
    }

    const threadId = thread.meta.id;
    chatAbortRef.current?.abort();
    const controller = new AbortController();
    chatAbortRef.current = controller;
    const streamId = activeStreamIdRef.current + 1;
    activeStreamIdRef.current = streamId;

    setSendingChat(true);
    setStreamingReply(emptyStreamingReply(threadId));
    let addedUserId: string | null = null;

    try {
      const result = await apiStreamProjectChat(
        projectId,
        threadId,
        {
          content,
          activeDocument: buildActiveDocumentContext(),
          attachments,
        },
        makeStreamHandlers(streamId, projectId, threadId, (id) => {
          addedUserId = id;
        }),
        controller.signal,
      );
      if (activeStreamIdRef.current !== streamId) return;
      if (result.threadMeta) upsertProjectChatMeta(projectId, result.threadMeta);
      setActiveChatThread((prev) => {
        if (!prev || prev.meta.id !== threadId) return prev;
        const userMsg = result.userMessage;
        const withUser =
          !userMsg || addedUserId || prev.messages.some((m) => m.id === userMsg.id)
            ? prev.messages
            : [...prev.messages, userMsg];
        return {
          meta: result.threadMeta ?? prev.meta,
          messages: [...withUser, result.assistantMessage],
        };
      });
      if (result.usage) setChatUsage(result.usage);
      applyResearchSyncAfterWrite(projectId, result.project);
      for (const w of result.assistantMessage.appliedResearchWrites ?? []) {
        if (w.projectId && w.projectId !== projectId) {
          void refreshProjectBundle(w.projectId);
        }
      }
    } catch (err) {
      if ((err as { name?: string })?.name !== "AbortError" && activeStreamIdRef.current === streamId) {
        reportError("Chat request failed", err);
      }
    } finally {
      if (activeStreamIdRef.current === streamId) {
        chatAbortRef.current = null;
        setStreamingReply(null);
        setSendingChat(false);
      }
    }
  };

  const handleRetryChat = async (assistantMessageId: string) => {
    if (!activeChatThread) return;
    const projectId = activeChatThread.meta.projectId;
    const threadId = activeChatThread.meta.id;
    await flushAllSaves();

    chatAbortRef.current?.abort();
    const controller = new AbortController();
    chatAbortRef.current = controller;
    const streamId = activeStreamIdRef.current + 1;
    activeStreamIdRef.current = streamId;

    const targetIdx = activeChatThread.messages.findIndex(
      (m) => m.id === assistantMessageId,
    );
    if (targetIdx !== -1) {
      setActiveChatThread((prev) =>
        prev && prev.meta.id === threadId
          ? { ...prev, messages: prev.messages.slice(0, targetIdx) }
          : prev,
      );
    }

    setSendingChat(true);
    setStreamingReply(emptyStreamingReply(threadId));
    try {
      const result = await apiRetryProjectChat(
        projectId,
        threadId,
        {
          messageId: assistantMessageId,
          activeDocument: buildActiveDocumentContext(),
        },
        makeStreamHandlers(streamId, projectId, threadId),
        controller.signal,
      );
      if (activeStreamIdRef.current !== streamId) return;
      if (result.threadMeta) upsertProjectChatMeta(projectId, result.threadMeta);
      setActiveChatThread((prev) =>
        prev && prev.meta.id === threadId
          ? {
              meta: result.threadMeta ?? prev.meta,
              messages: result.messages ?? [...prev.messages, result.assistantMessage],
            }
          : prev,
      );
      if (result.usage) setChatUsage(result.usage);
      applyResearchSyncAfterWrite(projectId, result.project);
      for (const w of result.assistantMessage.appliedResearchWrites ?? []) {
        if (w.projectId && w.projectId !== projectId) {
          void refreshProjectBundle(w.projectId);
        }
      }
    } catch (err) {
      if ((err as { name?: string })?.name !== "AbortError" && activeStreamIdRef.current === streamId) {
        reportError("Retry failed", err);
        void loadProjectActiveChat(projectId);
      }
    } finally {
      if (activeStreamIdRef.current === streamId) {
        chatAbortRef.current = null;
        setStreamingReply(null);
        setSendingChat(false);
      }
    }
  };

  const handleCompactChat = async () => {
    if (!activeChatThread) return;
    const projectId = activeChatThread.meta.projectId;
    const threadId = activeChatThread.meta.id;
    try {
      const res = await apiCompactProjectChat(projectId, threadId);
      setActiveChatThread((prev) =>
        prev && prev.meta.id === threadId ? { ...prev, messages: res.messages } : prev,
      );
      setChatUsage(res.usage);
      showToast(res.compacted ? "Chat context compacted" : "Nothing to compact yet");
    } catch (err) {
      reportError("Compaction failed", err);
    }
  };

  const handleSelectEditorialModel = async (nextSlot: ModelSlot) => {
    setSettings((prev) => ({ ...prev, editorialModel: nextSlot }));
    try {
      const saved = await apiSaveSettings({ editorialModel: nextSlot });
      setSettings(saved.settings);
      setSecretStatus(saved.secretStatus);
      void refreshChatUsage(
        activeChatThread?.meta.projectId,
        activeChatThread?.meta.id,
      );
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
    origin?: { projectId: string; threadId: string },
  ) => {
    const projectId = origin?.projectId ?? activeChatThread?.meta.projectId;
    const threadId = origin?.threadId ?? activeChatThread?.meta.id;
    if (!projectId || !threadId) return;
    try {
      const { messages } = await apiUpdateProjectChatProposal(
        projectId,
        threadId,
        proposalId,
        { status, appliedTarget },
      );
      setActiveChatThread((prev) =>
        prev && prev.meta.id === threadId ? { ...prev, messages } : prev,
      );
    } catch (err) {
      reportError("Could not update proposal status", err);
    }
  };

  const handleApprovePostCreation = async (
    proposalId: string,
  ): Promise<PostBundle | null> => {
    if (!activeChatThread) return null;
    const projectId = activeChatThread.meta.projectId;
    const threadId = activeChatThread.meta.id;
    try {
      const { post, messages } = await apiApproveProjectChatPost(
        projectId,
        threadId,
        proposalId,
      );
      setActiveChatThread((prev) =>
        prev && prev.meta.id === threadId ? { ...prev, messages } : prev,
      );
      const updatedList = await apiListPosts();
      setPosts(updatedList);
      if (post.meta.projectId) {
        void refreshProjectBundle(post.meta.projectId);
      }
      showToast(`Created "${post.meta.title}"`);
      return post;
    } catch (err) {
      reportError("Could not create post", err);
      return null;
    }
  };

  const handleUndoResearchWrite = async (writeId: string): Promise<boolean> => {
    if (!activeChatThread) return false;
    const projectId = activeChatThread.meta.projectId;
    const threadId = activeChatThread.meta.id;
    try {
      await flushAllSaves();
      const res = await apiUndoProjectChatResearchWrite(
        projectId,
        threadId,
        writeId,
      );
      const targetProjectId = res.project.meta.id;
      setActiveChatThread((prev) =>
        prev && prev.meta.id === threadId ? { ...prev, messages: res.messages } : prev,
      );
      setProjectBundles((prev) => ({ ...prev, [targetProjectId]: res.project }));
      if (activeView.kind === "research" && activeView.projectId === targetProjectId) {
        if (res.note === null) {
          await handleEnterProject(targetProjectId);
        } else if (res.note && activeNote?.id === res.note.id) {
          setActiveNote(res.note);
        }
      }
      showToast("Research write undone");
      return true;
    } catch (err) {
      reportError("Could not undo research write", err);
      return false;
    }
  };

  const handleResolveChatToolCall = async (
    callId: string,
    decision: "approve" | "reject",
  ) => {
    if (!activeChatThread) return;
    const projectId = activeChatThread.meta.projectId;
    const threadId = activeChatThread.meta.id;
    try {
      const res = await apiResolveProjectChatToolCall(
        projectId,
        threadId,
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
      setActiveChatThread((prev) =>
        prev && prev.meta.id === threadId ? { ...prev, messages: res.messages } : prev,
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
    if (!currentProjectId) return null;
    try {
      await flushAllSaves();
      const targetProjectId = update.projectId || currentProjectId;

      const res = await apiApplyResearchUpdate(targetProjectId, {
        action: update.action,
        noteId: update.noteId,
        title: update.title,
        content: update.content,
        source: "chat",
      });
      setProjectBundles((prev) => ({ ...prev, [targetProjectId]: res.project }));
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
        void refreshChatUsage(
          activeChatThread?.meta.projectId,
          activeChatThread?.meta.id,
        );
      } catch (err) {
        reportError("Could not switch model", err);
      }
    },
    [
      activeChatThread?.meta.projectId,
      activeChatThread?.meta.id,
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
      void refreshChatUsage(
        activeChatThread?.meta.projectId,
        activeChatThread?.meta.id,
      );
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
    settings,
    secretStatus,
    providers,
    catalogModels,
    mlxStatus,
    chatUsage,
    activeChatThread,
    sendingChat,
    movingChat,
    streamingReply,
    showToast,
    loading,
    error,
    syncConflicts,
    activeDocConflict,
    externalDocRevision,
    handleReloadRemoteDoc,
    handleKeepLocalDoc,
    handleResolveSyncConflict,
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
    handleSelectChatThread,
    handleCreateChatThread,
    handleRenameChatThread,
    handleDeleteChatThread,
    handleCompactChat,
    flushAllSaves,
    handleSelectPost,
    handleEnterProject,
    handleCreatePost,
    handleDeletePost,
    handleCreateProject,
    handleRenameProject,
    handleDeleteProject,
    handleSelectResearchNote,
    handleCreateResearchNote,
    handleChangeResearchNote,
    handleRenameResearchNote,
    handleDeleteResearchNote,
    handleTitleChange,
    handleRenamePost,
    handleMovePostToProject,
    handleChangePostResearchNotes,
    handleMarkdownChange,
    handleCreateSnapshot,
    handleRestoreSnapshot,
    handleSendChat,
    handleRetryChat,
    handleCancelChat,
    handleMoveChatToThisMac,
    handleUpdateChatProposalStatus,
    handleApprovePostCreation,
    handleUndoResearchWrite,
    handleResolveChatToolCall,
    handleApplyResearchUpdate,
    handleSaveSettings,
    handleUpdateModelSlot,
  };
}
