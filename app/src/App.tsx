import { useCallback, useEffect, useRef, useState } from "react";
import { BookOpen, Folder, Inbox, Plus } from "lucide-react";
import { GlobalSearchModal } from "./components/GlobalSearchModal.tsx";
import { LeftBinder, type SidebarMode } from "./components/LeftBinder.tsx";
import { ResearchCanvas } from "./components/ResearchCanvas.tsx";
import { ResearchContextPicker } from "./components/ResearchContextPicker.tsx";
import { RightChat } from "./components/RightChat.tsx";
import {
  SettingsModal,
  type SettingsSection,
} from "./components/SettingsModal.tsx";
import { TopBar } from "./components/TopBar.tsx";
import { Button } from "./components/ui/button.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./components/ui/select.tsx";
import { Toaster } from "./components/ui/sonner.tsx";
import { SimpleTooltip, TooltipProvider } from "./components/ui/tooltip.tsx";
import {
  RichEditor,
  type PageFontMode,
  type RichEditorHandle,
  type TabMetrics,
} from "./editor/RichEditor.tsx";
import {
  invokeDesktop,
  isDesktop,
  isMacDesktop,
  onDesktopEvent,
  type AnvilDesktopDaemonStatus,
} from "./desktop.ts";
import { useWorkspace } from "./hooks/useWorkspace.ts";
import { cn } from "./lib/utils.ts";
import {
  INBOX_PROJECT_ID,
  type CadenceMode,
  type OutlineHeading,
  type ProposedEdit,
} from "../../shared/types.ts";

const CADENCE_ORDER: CadenceMode[] = ["standard", "quiet", "off"];

function readStoredFont(): PageFontMode {
  try {
    const val = localStorage.getItem("anvil.pageFont");
    if (val === "serif" || val === "mono" || val === "default") return val;
  } catch {}
  return "default";
}

function readStoredFullWidth(): boolean {
  try {
    return localStorage.getItem("anvil.fullWidth") === "1";
  } catch {
    return false;
  }
}

export function App() {
  const ws = useWorkspace();
  const [leftOpen, setLeftOpen] = useState(true);
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>({
    kind: "projects",
  });
  const sidebarInitializedRef = useRef(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection>("providers");
  const [pageFont, setPageFont] = useState<PageFontMode>(readStoredFont);
  const [fullWidth, setFullWidth] = useState<boolean>(readStoredFullWidth);
  const [cadence, setCadence] = useState<CadenceMode>("standard");
  const [headings, setHeadings] = useState<OutlineHeading[]>([]);
  const [stats, setStats] = useState({ words: 0, chars: 0 });
  const [tabMetrics, setTabMetrics] = useState<TabMetrics | null>(null);
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null);
  const [chatDraftInput, setChatDraftInput] = useState("");
  const [daemonStatus, setDaemonStatus] =
    useState<AnvilDesktopDaemonStatus | null>(null);

  const editorRef = useRef<RichEditorHandle | null>(null);
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const proposalOriginRef = useRef<Map<string, { projectId: string; threadId: string }>>(new Map());
  const lastExternalRevisionRef = useRef(ws.externalDocRevision);
  const pendingFocusPostIdRef = useRef<string | null>(null);
  const [focusResearchNoteId, setFocusResearchNoteId] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (ws.activeView.kind !== "post" || !ws.activePost) return;
    if (ws.activePost.meta.id !== pendingFocusPostIdRef.current) return;
    pendingFocusPostIdRef.current = null;
    const raf = requestAnimationFrame(() => {
      titleRef.current?.focus();
      titleRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [ws.activeView.kind, ws.activePost?.meta.id]);

  const createAndFocusPost = useCallback(
    async (title: string, projectId: string) => {
      const created = await ws.handleCreatePost(title, projectId);
      if (created) {
        pendingFocusPostIdRef.current = created.meta.id;
      }
    },
    [ws.handleCreatePost],
  );

  const createAndFocusResearchNote = useCallback(
    async (projectId: string, title = "Untitled") => {
      const note = await ws.handleCreateResearchNote(projectId, title);
      if (note) {
        setFocusResearchNoteId(note.id);
      }
    },
    [ws.handleCreateResearchNote],
  );

  useEffect(() => {
    if (ws.externalDocRevision === lastExternalRevisionRef.current) return;
    lastExternalRevisionRef.current = ws.externalDocRevision;
    if (ws.activeView.kind === "post" && ws.activePost) {
      editorRef.current?.resetDocument(ws.activePost.markdown, false);
    }
  }, [ws.externalDocRevision, ws.activeView.kind, ws.activePost]);

  // Drill into the initial active post's project once workspace finishes loading.
  useEffect(() => {
    if (ws.loading || sidebarInitializedRef.current || !ws.activePost) return;
    sidebarInitializedRef.current = true;
    setSidebarMode({
      kind: "project",
      projectId: ws.activePost.meta.projectId ?? INBOX_PROJECT_ID,
    });
  }, [ws.loading, ws.activePost]);

  const openSettings = useCallback((section: SettingsSection = "providers") => {
    setSettingsSection(section);
    setSettingsOpen(true);
  }, []);

  const cycleCadence = useCallback(() => {
    setCadence((prev) => {
      const idx = CADENCE_ORDER.indexOf(prev);
      return CADENCE_ORDER[(idx + 1) % CADENCE_ORDER.length];
    });
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("anvil.pageFont", pageFont);
    } catch {}
  }, [pageFont]);

  useEffect(() => {
    try {
      localStorage.setItem("anvil.fullWidth", fullWidth ? "1" : "0");
    } catch {}
  }, [fullWidth]);

  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [
    ws.activePost?.meta.id,
    ws.activePost?.meta.title,
    ws.activeView.kind,
    fullWidth,
    pageFont,
  ]);

  useEffect(() => {
    if (!isDesktop()) return;
    let label = "Anvil";
    if (ws.activeView.kind === "research" && ws.activeNote) {
      label = `${ws.activeNote.title} — Anvil`;
    } else if (ws.activeView.kind === "empty-project") {
      const p = ws.projectBundles[ws.activeView.projectId];
      if (p) label = `${p.meta.name} — Anvil`;
    } else if (ws.activePost?.meta.title?.trim()) {
      label = `${ws.activePost.meta.title.trim()} — Anvil`;
    }
    void invokeDesktop("window_set_title", { title: label });
  }, [ws.activeView, ws.activeNote, ws.activePost?.meta.title, ws.projectBundles]);

  useEffect(() => {
    if (!isDesktop()) return;
    void invokeDesktop<AnvilDesktopDaemonStatus>("daemon_status").then(
      (status) => {
        if (status) setDaemonStatus(status);
      },
    );
    return onDesktopEvent("anvil:daemon-status", (payload) => {
      if (payload && typeof payload === "object") {
        const next = payload as AnvilDesktopDaemonStatus;
        setDaemonStatus(next);
        if (next.state === "ready" || next.state === "reused") {
          void ws.loadWorkspace();
        }
      }
    });
  }, [ws.loadWorkspace]);

  // Skip web keydown bindings for shortcuts already bound in Electron's native macOS menu.
  useEffect(() => {
    if (isMacDesktop()) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      if (e.shiftKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        cycleCadence();
      } else if (!e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((v) => !v);
      } else if (!e.shiftKey && e.key === ",") {
        e.preventDefault();
        openSettings("providers");
      } else if (e.shiftKey && (e.key === "\\" || e.key === "|")) {
        e.preventDefault();
        setChatOpen((v) => !v);
      } else if (!e.shiftKey && e.key === "\\") {
        e.preventDefault();
        setLeftOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openSettings, cycleCadence]);

  const flashCopied = (label: string) => {
    setCopiedLabel(label);
    setTimeout(() => setCopiedLabel(null), 1600);
  };

  const handlePreviewChatEdit = (edit: ProposedEdit): boolean => {
    const targetPostId = edit.postId || ws.activePost?.meta.id;
    if (!targetPostId) return false;
    if (ws.activeChatThread) {
      proposalOriginRef.current.set(edit.id, {
        projectId: ws.activeChatThread.meta.projectId,
        threadId: ws.activeChatThread.meta.id,
      });
    }
    if (ws.activeView.kind !== "post" || ws.activePost?.meta.id !== targetPostId) {
      void ws.handleSelectPost(targetPostId).then(() => {
        setTimeout(() => {
          editorRef.current?.previewProposedEdit(edit);
        }, 80);
      });
      return true;
    }
    return editorRef.current?.previewProposedEdit(edit) ?? false;
  };

  const handleCopyRichHtml = async () => {
    if (!editorRef.current) return;
    const html = editorRef.current.getHtml();
    const plain = editorRef.current.getPlainText();
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([plain], { type: "text/plain" }),
        }),
      ]);
    } else {
      await navigator.clipboard.writeText(plain);
    }
    flashCopied("HTML");
    ws.showToast("Copied rich HTML");
  };

  const handleCopyPlainText = async () => {
    if (!editorRef.current) return;
    await navigator.clipboard.writeText(editorRef.current.getPlainText());
    flashCopied("Text");
    ws.showToast("Copied plain text");
  };

  const handleDownloadMarkdown = () => {
    if (!editorRef.current || !ws.activePost) return;
    const postId = ws.activePost.meta.id;
    const rawMd = editorRef.current.getMarkdown();
    const encodedPrefix = `/api/posts/${encodeURIComponent(postId)}/assets/`;
    const plainPrefix = `/api/posts/${postId}/assets/`;
    const md = rawMd
      .replaceAll(encodedPrefix, "./assets/")
      .replaceAll(plainPrefix, "./assets/");
    const filename = `${ws.activePost.meta.slug}.md`;
    if (isDesktop()) {
      void invokeDesktop("save_markdown", { filename, content: md });
      return;
    }
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleRestoreSnapshot = async (snapshotId: string) => {
    const restored = await ws.handleRestoreSnapshot(snapshotId);
    if (restored) {
      editorRef.current?.resetDocument(restored.markdown, true);
    }
  };

  const activeProjectId =
    ws.activeView.kind === "research" || ws.activeView.kind === "empty-project"
      ? ws.activeView.projectId
      : ws.activePost?.meta.projectId ?? INBOX_PROJECT_ID;

  const menuActionsRef = useRef({
    openSettings: () => openSettings("providers"),
    toggleSearch: () => setSearchOpen((v) => !v),
    revealDataDir: () => void invokeDesktop("reveal_data_dir"),
    newPost: () => void createAndFocusPost("Untitled", activeProjectId),
    saveSnapshot: () => {
      if (!ws.activePost) return;
      const md = editorRef.current?.getMarkdown() ?? ws.activePost.markdown;
      const label = `Checkpoint ${new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })}`;
      void ws.handleCreateSnapshot(label, md);
    },
    exportMarkdown: () => handleDownloadMarkdown(),
    toggleLeft: () => setLeftOpen((v) => !v),
    toggleRight: () => setChatOpen((v) => !v),
    cycleCadence: () => cycleCadence(),
  });
  menuActionsRef.current = {
    openSettings: () => openSettings("providers"),
    toggleSearch: () => setSearchOpen((v) => !v),
    revealDataDir: () => void invokeDesktop("reveal_data_dir"),
    newPost: () => void createAndFocusPost("Untitled", activeProjectId),
    saveSnapshot: () => {
      if (!ws.activePost) return;
      const md = editorRef.current?.getMarkdown() ?? ws.activePost.markdown;
      const label = `Checkpoint ${new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })}`;
      void ws.handleCreateSnapshot(label, md);
    },
    exportMarkdown: () => handleDownloadMarkdown(),
    toggleLeft: () => setLeftOpen((v) => !v),
    toggleRight: () => setChatOpen((v) => !v),
    cycleCadence: () => cycleCadence(),
  };

  useEffect(() => {
    if (!isDesktop()) return;
    return onDesktopEvent("anvil:menu", (action) => {
      if (typeof action !== "string") return;
      const actions = menuActionsRef.current;
      if (action === "open-settings") actions.openSettings();
      else if (action === "open-search") actions.toggleSearch();
      else if (action === "reveal-data-dir") actions.revealDataDir();
      else if (action === "new-post") actions.newPost();
      else if (action === "save-snapshot") actions.saveSnapshot();
      else if (action === "export-markdown") actions.exportMarkdown();
      else if (action === "toggle-left") actions.toggleLeft();
      else if (action === "toggle-right") actions.toggleRight();
      else if (action === "cycle-cadence") actions.cycleCadence();
    });
  }, []);

  if (ws.loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-white text-[13px] text-ink-muted">
        Loading Anvil…
      </div>
    );
  }

  if (ws.error || !ws.activePost) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-white p-6 text-center">
        <p className="text-[13.5px] font-medium text-ink">
          {ws.error ?? "No post loaded."}
        </p>
        <Button
          variant="primary"
          size="md"
          onClick={() => void ws.loadWorkspace()}
        >
          Retry
        </Button>
      </div>
    );
  }

  const macDesktop = isMacDesktop();
  const activePost = ws.activePost;
  const activeProject =
    ws.projectBundles[activePost.meta.projectId ?? INBOX_PROJECT_ID] ?? null;
  const viewProject =
    ws.activeView.kind === "research" || ws.activeView.kind === "empty-project"
      ? ws.projectBundles[ws.activeView.projectId] ?? null
      : activeProject;

  const isProviderReady = (providerId: string) => {
    if (providerId === "mlx-local") {
      if (!ws.mlxStatus) return true;
      return (
        ws.mlxStatus.state === "running" ||
        ws.mlxStatus.state === "stopped" ||
        ws.mlxStatus.state === "starting"
      );
    }
    const normalized = providerId === "gemini" ? "google" : providerId;
    if (
      ws.providers.some(
        (p) => (p.id === providerId || p.id === normalized) && p.connected,
      )
    ) {
      return true;
    }
    return Boolean(
      ws.secretStatus.providers[providerId] ||
        ws.secretStatus.providers[normalized],
    );
  };
  const inlineProviderId = ws.settings.inlineModel.provider;
  const normalizedInlineProviderId =
    inlineProviderId === "gemini" ? "google" : inlineProviderId;
  const inlineProviderInfo = ws.providers.find(
    (p) => p.id === inlineProviderId || p.id === normalizedInlineProviderId,
  );
  const inlineContextWindow = ws.catalogModels.find(
    (m) =>
      (m.provider === inlineProviderId ||
        m.provider === normalizedInlineProviderId) &&
      m.id === ws.settings.inlineModel.model,
  )?.contextWindow;
  const hasInlineKey = isProviderReady(inlineProviderId);
  const hasEditorialKey = isProviderReady(ws.settings.editorialModel.provider);
  const hasProviderKey = hasInlineKey && hasEditorialKey;

  const handleEnterProject = (projectId: string) => {
    setSidebarMode({ kind: "project", projectId });
    void ws.handleEnterProject(projectId);
  };

  const handleCreateProject = async (name: string) => {
    const newId = await ws.handleCreateProject(name);
    if (newId) {
      setSidebarMode({ kind: "project", projectId: newId });
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    const deleted = await ws.handleDeleteProject(projectId);
    if (
      deleted &&
      sidebarMode.kind === "project" &&
      sidebarMode.projectId === projectId
    ) {
      setSidebarMode({ kind: "projects" });
    }
  };

  const handleMovePost = async (postId: string, projectId: string) => {
    const targetId = await ws.handleMovePostToProject(postId, projectId);
    if (
      targetId &&
      activePost.meta.id === postId &&
      ws.activeView.kind === "post"
    ) {
      setSidebarMode({ kind: "project", projectId: targetId });
    }
  };

  const isActiveInbox =
    Boolean(activeProject?.meta.isDefault) ||
    activeProject?.meta.id === INBOX_PROJECT_ID;

  return (
    <TooltipProvider delayDuration={350} skipDelayDuration={120}>
      <div className="flex h-screen overflow-hidden bg-white text-ink">
        {leftOpen && (
          <LeftBinder
            projects={ws.projects}
            projectBundles={ws.projectBundles}
            posts={ws.posts}
            sidebarMode={sidebarMode}
            activeView={ws.activeView}
            activeProjectId={activeProjectId}
            activeChatThreadId={ws.activeChatThread?.meta.id}
            chatOpen={chatOpen}
            headings={headings}
            hasProviderKey={hasProviderKey}
            macDesktop={macDesktop}
            onCollapse={() => setLeftOpen(false)}
            onBackToProjects={() => setSidebarMode({ kind: "projects" })}
            onEnterProject={handleEnterProject}
            onSelectPost={(id) => void ws.handleSelectPost(id)}
            onCreatePost={(title, projId) => {
              setSidebarMode({ kind: "project", projectId: projId });
              void createAndFocusPost(title, projId);
            }}
            onRenamePost={ws.handleRenamePost}
            onDeletePost={(id) => void ws.handleDeletePost(id)}
            onMovePostToProject={handleMovePost}
            onCreateProject={handleCreateProject}
            onRenameProject={ws.handleRenameProject}
            onDeleteProject={handleDeleteProject}
            onSelectResearchNote={(pid, nid) =>
              void ws.handleSelectResearchNote(pid, nid)
            }
            onCreateResearchNote={createAndFocusResearchNote}
            onRenameResearchNote={ws.handleRenameResearchNote}
            onDeleteResearchNote={ws.handleDeleteResearchNote}
            onSelectChatThread={(pid, tid) => {
              setChatOpen(true);
              void ws.handleSelectChatThread(pid, tid);
            }}
            onCreateChatThread={async (pid) => {
              setChatOpen(true);
              await ws.handleCreateChatThread(pid);
            }}
            onRenameChatThread={ws.handleRenameChatThread}
            onDeleteChatThread={ws.handleDeleteChatThread}
            onJumpToHeading={(pos) => editorRef.current?.focusHeading(pos)}
            onOpenSettings={openSettings}
            onOpenSearch={() => setSearchOpen(true)}
          />
        )}

        <div className="flex min-w-0 flex-1 flex-col bg-white">
          <TopBar
            leftOpen={leftOpen}
            macDesktop={macDesktop}
            activeView={ws.activeView}
            activePost={activePost}
            activeNote={ws.activeNote}
            viewProject={viewProject}
            chatOpen={chatOpen}
            cadence={cadence}
            mlxStatus={ws.mlxStatus}
            inlineProvider={ws.settings.inlineModel.provider}
            inlineError={inlineProviderInfo?.lastError ?? null}
            pageFont={pageFont}
            fullWidth={fullWidth}
            hasProviderKey={hasProviderKey}
            stats={stats}
            tabMetrics={tabMetrics}
            copiedLabel={copiedLabel}
            onOpenLeft={() => setLeftOpen(true)}
            onOpenProjectInSidebar={(projectId) => {
              setLeftOpen(true);
              setSidebarMode({ kind: "project", projectId });
            }}
            onBackToDraft={() => {
              setSidebarMode({
                kind: "project",
                projectId: activePost.meta.projectId ?? INBOX_PROJECT_ID,
              });
              ws.setActiveView({ kind: "post", postId: activePost.meta.id });
            }}
            onCycleCadence={cycleCadence}
            onToggleChat={() => setChatOpen((v) => !v)}
            onCreateSnapshot={(name) => {
              const currentMd =
                editorRef.current?.getMarkdown() ?? activePost.markdown;
              void ws.handleCreateSnapshot(name, currentMd);
            }}
            onRestoreSnapshot={(id) => void handleRestoreSnapshot(id)}
            onCopyRichHtml={() => void handleCopyRichHtml()}
            onCopyPlainText={() => void handleCopyPlainText()}
            onDownloadMarkdown={handleDownloadMarkdown}
            onChangePageFont={setPageFont}
            onToggleFullWidth={() => setFullWidth((v) => !v)}
            onOpenSettings={() => openSettings("providers")}
            onOpenSearch={() => setSearchOpen(true)}
          />

          {daemonStatus?.state === "error" && (
            <div className="flex items-center justify-between gap-3 border-b border-[rgba(212,76,71,0.2)] bg-danger-bg px-4 py-1.5 text-[12px] text-danger">
              <span className="truncate">{daemonStatus.error}</span>
              <Button
                variant="secondary"
                size="xs"
                onClick={() => void invokeDesktop("retry_daemon")}
                className="border-[rgba(212,76,71,0.35)] text-danger hover:bg-[#fff5f5]"
              >
                Retry
              </Button>
            </div>
          )}

          {ws.activeDocConflict && (
            <div className="flex items-center justify-between gap-3 border-b border-[rgba(202,138,4,0.25)] bg-warning-bg px-4 py-1.5 text-[12px] text-warning">
              <span className="truncate">
                “{ws.activeDocConflict.title}” was updated on another Mac while
                you had unsaved edits.
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => void ws.handleReloadRemoteDoc()}
                >
                  Reload synced version
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => void ws.handleKeepLocalDoc()}
                >
                  Keep mine
                </Button>
              </div>
            </div>
          )}

          {ws.syncConflicts.length > 0 && !ws.activeDocConflict && (
            <div className="flex items-center justify-between gap-3 border-b border-[rgba(202,138,4,0.25)] bg-warning-bg px-4 py-1.5 text-[12px] text-warning">
              <span className="truncate">
                Sync conflict on “{ws.syncConflicts[0].title}” (from{" "}
                {ws.syncConflicts[0].fromMacName})
                {ws.syncConflicts.length > 1
                  ? ` +${ws.syncConflicts.length - 1} more`
                  : ""}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() =>
                    void ws.handleResolveSyncConflict(
                      ws.syncConflicts[0].id,
                      "keep_local",
                    )
                  }
                >
                  Keep mine
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() =>
                    void ws.handleResolveSyncConflict(
                      ws.syncConflicts[0].id,
                      "use_remote",
                    )
                  }
                >
                  Use other Mac’s
                </Button>
              </div>
            </div>
          )}

          <main className="flex min-h-0 flex-1 overflow-hidden">
            <div className="flex-1 overflow-y-auto bg-white">
              {ws.activeView.kind === "empty-project" &&
              ws.projectBundles[ws.activeView.projectId] ? (
                (() => {
                  const proj = ws.projectBundles[ws.activeView.projectId];
                  const isInbox =
                    Boolean(proj.meta.isDefault) ||
                    proj.meta.id === INBOX_PROJECT_ID;
                  return (
                    <div className="mx-auto flex min-h-[70vh] max-w-[460px] flex-col items-center justify-center px-8 text-center">
                      <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-[12px] bg-surface-subtle text-ink-secondary">
                        {isInbox ? (
                          <Inbox className="h-5 w-5" />
                        ) : (
                          <Folder className="h-5 w-5" />
                        )}
                      </div>
                      <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-ink">
                        {proj.meta.name}
                      </h1>
                      <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-secondary">
                        No posts in this project yet. Start a new post or add
                        research notes — Anvil keeps them ready for Tab and Chat
                        automatically.
                      </p>
                      <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
                        <Button
                          variant="primary"
                          size="md"
                          onClick={() =>
                            void createAndFocusPost("Untitled", proj.meta.id)
                          }
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>New post</span>
                        </Button>
                        <Button
                          variant="secondary"
                          size="md"
                          onClick={() =>
                            void createAndFocusResearchNote(
                              proj.meta.id,
                              "Untitled",
                            )
                          }
                        >
                          <BookOpen className="h-3.5 w-3.5 text-ink-secondary" />
                          <span>New research</span>
                        </Button>
                      </div>
                    </div>
                  );
                })()
              ) : ws.activeView.kind === "research" &&
                ws.activeNote &&
                ws.projectBundles[ws.activeView.projectId] ? (
                <ResearchCanvas
                  project={ws.projectBundles[ws.activeView.projectId]}
                  note={ws.activeNote}
                  fullWidth={fullWidth}
                  pageFont={pageFont}
                  externalRevision={ws.externalDocRevision}
                  autoFocusTitle={ws.activeNote.id === focusResearchNoteId}
                  onDidAutoFocusTitle={() => setFocusResearchNoteId(null)}
                  onChangeTitle={(title) =>
                    ws.handleChangeResearchNote(
                      ws.activeView.kind === "research"
                        ? ws.activeView.projectId
                        : "",
                      ws.activeNote!.id,
                      { title },
                    )
                  }
                  onChangeMarkdown={(markdown) =>
                    ws.handleChangeResearchNote(
                      ws.activeView.kind === "research"
                        ? ws.activeView.projectId
                        : "",
                      ws.activeNote!.id,
                      { markdown },
                    )
                  }
                  onOutlineChange={setHeadings}
                  onStatsChange={setStats}
                  onDeleteNote={() =>
                    void ws.handleDeleteResearchNote(
                      ws.activeView.kind === "research"
                        ? ws.activeView.projectId
                        : "",
                      ws.activeNote!.id,
                    )
                  }
                  onOpenProjectInSidebar={() => {
                    if (ws.activeView.kind === "research") {
                      setLeftOpen(true);
                      setSidebarMode({
                        kind: "project",
                        projectId: ws.activeView.projectId,
                      });
                    }
                  }}
                />
              ) : (
                <div
                  className={cn(
                    "mx-auto px-12 pb-40 pt-14 transition-[max-width] duration-150",
                    fullWidth ? "max-w-[980px]" : "max-w-[740px]",
                  )}
                >
                  <div className="mb-3 flex flex-wrap items-center gap-2 text-[11.5px]">
                    <SimpleTooltip label="Move post to another project">
                      <div>
                        <Select
                          value={activePost.meta.projectId ?? INBOX_PROJECT_ID}
                          onValueChange={(v) =>
                            void handleMovePost(activePost.meta.id, v)
                          }
                        >
                          <SelectTrigger
                            variant="subtle"
                            size="xs"
                            aria-label="Project"
                            icon={
                              isActiveInbox ? (
                                <Inbox className="h-3 w-3" />
                              ) : (
                                <Folder className="h-3 w-3" />
                              )
                            }
                            className="text-[11.5px]"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {ws.projects.map((p) => (
                              <SelectItem key={p.id} value={p.id}>
                                {p.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </SimpleTooltip>
                    <ResearchContextPicker
                      notes={activeProject?.researchNotes ?? []}
                      selectedNoteIds={activePost.meta.tabResearchNoteIds}
                      inlineProvider={ws.settings.inlineModel.provider}
                      inlineContextWindow={inlineContextWindow}
                      onChangeSelectedNoteIds={ws.handleChangePostResearchNotes}
                    />
                  </div>

                  <textarea
                    ref={titleRef}
                    rows={1}
                    value={activePost.meta.title}
                    onChange={(e) => ws.handleTitleChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        editorRef.current?.focusStart();
                      } else if (
                        e.key === "ArrowDown" &&
                        e.currentTarget.selectionStart ===
                          e.currentTarget.value.length &&
                        e.currentTarget.selectionEnd ===
                          e.currentTarget.value.length
                      ) {
                        e.preventDefault();
                        editorRef.current?.focusStart();
                      }
                    }}
                    placeholder="Untitled"
                    className={cn(
                      "mb-4 w-full resize-none overflow-hidden bg-transparent text-[40px] font-bold leading-[1.18] tracking-[-0.025em] text-ink placeholder:text-[rgba(55,53,47,0.2)] outline-none",
                      pageFont === "serif" && "font-serif",
                      pageFont === "mono" && "font-mono text-[32px]",
                    )}
                  />

                  <RichEditor
                    key={activePost.meta.id}
                    ref={editorRef}
                    postId={activePost.meta.id}
                    postTitle={activePost.meta.title}
                    initialMarkdown={activePost.markdown}
                    projectName={activeProject?.meta.name}
                    researchNoteIds={activePost.meta.tabResearchNoteIds ?? null}
                    cadence={cadence}
                    pageFont={pageFont}
                    onMarkdownChange={ws.handleMarkdownChange}
                    onOutlineChange={setHeadings}
                    onStatsChange={setStats}
                    onTabMetrics={setTabMetrics}
                    onMlxStarting={() => void ws.refreshMlxStatus()}
                    onTabError={ws.handleTabError}
                    onTabSuccess={ws.handleTabSuccess}
                    onChatEditResolved={(chatEditId, status) => {
                      const origin = proposalOriginRef.current.get(chatEditId);
                      proposalOriginRef.current.delete(chatEditId);
                      void ws.handleUpdateChatProposalStatus(
                        chatEditId,
                        status,
                        undefined,
                        origin,
                      );
                    }}
                  />
                </div>
              )}
            </div>

            {chatOpen && (
              <RightChat
                projectId={activeProjectId}
                projectName={viewProject?.meta.name ?? "Inbox"}
                isInboxProject={
                  Boolean(viewProject?.meta.isDefault) ||
                  activeProjectId === INBOX_PROJECT_ID
                }
                projectThreads={viewProject?.chatThreads ?? []}
                activeThreadId={ws.activeChatThread?.meta.id}
                activeThreadTitle={ws.activeChatThread?.meta.title}
                activeThreadMeta={ws.activeChatThread?.meta}
                movingChat={ws.movingChat}
                onMoveThreadToThisMac={() => void ws.handleMoveChatToThisMac()}
                activeDocument={
                  ws.activeView.kind === "research" && ws.activeNote
                    ? {
                        kind: "research",
                        noteId: ws.activeNote.id,
                        title: ws.activeNote.title,
                      }
                    : ws.activeView.kind === "empty-project"
                      ? { kind: "empty-project" }
                      : {
                          kind: "post",
                          postId: activePost.meta.id,
                          title: activePost.meta.title,
                        }
                }
                projectResearchNotes={viewProject?.researchNotes ?? []}
                projects={ws.projects}
                projectBundles={ws.projectBundles}
                messages={ws.activeChatThread?.messages ?? []}
                sending={ws.sendingChat}
                streamingReply={ws.streamingReply}
                editorialModel={ws.settings.editorialModel}
                catalogModels={ws.catalogModels}
                providers={ws.providers}
                chatUsage={ws.chatUsage}
                draftInput={chatDraftInput}
                onChangeDraftInput={setChatDraftInput}
                onChangeEditorialModel={(next) =>
                  void ws.handleSelectEditorialModel(next)
                }
                onSelectThread={(threadId) =>
                  void ws.handleSelectChatThread(activeProjectId, threadId)
                }
                onCreateThread={() => void ws.handleCreateChatThread(activeProjectId)}
                onCompactChat={() => void ws.handleCompactChat()}
                onSend={(content, attachments) =>
                  void ws.handleSendChat(content, attachments)
                }
                onRetry={(messageId) => void ws.handleRetryChat(messageId)}
                onCancel={ws.handleCancelChat}
                onPreviewEdit={handlePreviewChatEdit}
                onDismissProposal={(id) =>
                  void ws.handleUpdateChatProposalStatus(id, "dismissed")
                }
                onApprovePostCreation={ws.handleApprovePostCreation}
                onOpenPost={(postId) => void ws.handleSelectPost(postId)}
                onApplyResearchUpdate={ws.handleApplyResearchUpdate}
                onUndoResearchWrite={ws.handleUndoResearchWrite}
                onResolveToolCall={ws.handleResolveChatToolCall}
                onOpenResearchTarget={(projectId, noteId) => {
                  setLeftOpen(true);
                  setSidebarMode({ kind: "project", projectId });
                  if (noteId) {
                    void ws.handleSelectResearchNote(projectId, noteId);
                  } else {
                    void ws.handleEnterProject(projectId);
                  }
                }}
                onClose={() => setChatOpen(false)}
              />
            )}
          </main>
        </div>

        {settingsOpen && (
          <SettingsModal
            initialSettings={ws.settings}
            secretStatus={ws.secretStatus}
            providers={ws.providers}
            models={ws.catalogModels}
            mlxStatus={ws.mlxStatus}
            initialSection={settingsSection}
            onSave={ws.handleSaveSettings}
            onUpdateModelSlot={ws.handleUpdateModelSlot}
            onProvidersChanged={ws.handleProvidersChanged}
            onRefreshCatalog={ws.refreshProviderCatalog}
            onRefreshMlx={ws.refreshMlxStatus}
            onStartMlx={ws.handleStartMlx}
            onStopMlx={ws.handleStopMlx}
            onVerifyProvider={ws.handleVerifyProvider}
            onClose={() => setSettingsOpen(false)}
          />
        )}

        <GlobalSearchModal
          open={searchOpen}
          onOpenChange={setSearchOpen}
          posts={ws.posts}
          projects={ws.projects}
          projectBundles={ws.projectBundles}
          activeProjectId={activeProjectId}
          activeView={ws.activeView}
          cadence={cadence}
          leftOpen={leftOpen}
          chatOpen={chatOpen}
          onSelectPost={(postId, projectId) => {
            const targetProjectId =
              projectId ??
              ws.posts.find((p) => p.id === postId)?.projectId ??
              INBOX_PROJECT_ID;
            setSidebarMode({ kind: "project", projectId: targetProjectId });
            void ws.handleSelectPost(postId);
          }}
          onSelectResearchNote={(projectId, noteId) => {
            setSidebarMode({ kind: "project", projectId });
            void ws.handleSelectResearchNote(projectId, noteId);
          }}
          onSelectProject={(projectId) => handleEnterProject(projectId)}
          onSelectChatThread={(projectId, threadId) => {
            setSidebarMode({ kind: "project", projectId });
            setChatOpen(true);
            void (async () => {
              await ws.handleSelectChatThread(projectId, threadId);
              if (projectId !== activeProjectId) {
                await ws.handleEnterProject(projectId);
              }
            })();
          }}
          onCreatePost={(title) => {
            setSidebarMode({ kind: "project", projectId: activeProjectId });
            void ws.handleCreatePost(title || "Untitled", activeProjectId);
          }}
          onCreateResearchNote={() => {
            setSidebarMode({ kind: "project", projectId: activeProjectId });
            void ws.handleCreateResearchNote(activeProjectId, "Untitled note");
          }}
          onCreateChat={() => {
            setChatOpen(true);
            void ws.handleCreateChatThread(activeProjectId);
          }}
          onToggleLeft={() => setLeftOpen((v) => !v)}
          onToggleChat={() => setChatOpen((v) => !v)}
          onCycleCadence={cycleCadence}
          onSaveSnapshot={() => menuActionsRef.current.saveSnapshot()}
          onExportMarkdown={handleDownloadMarkdown}
          onOpenSettings={openSettings}
        />

        <Toaster />
      </div>
    </TooltipProvider>
  );
}
