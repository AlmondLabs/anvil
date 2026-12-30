import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown, FileText, Folder, Layers } from "lucide-react";
import { ContextPanel } from "./components/ContextPanel.tsx";
import { LeftBinder } from "./components/LeftBinder.tsx";
import { ResearchCanvas } from "./components/ResearchCanvas.tsx";
import { RightChat } from "./components/RightChat.tsx";
import {
  SettingsModal,
  type SettingsSection,
} from "./components/SettingsModal.tsx";
import { TopBar } from "./components/TopBar.tsx";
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
import type {
  CadenceMode,
  OutlineHeading,
  PostType,
  ProposedEdit,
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
  const [rightPanel, setRightPanel] = useState<"none" | "chat" | "context">("none");
  const [contextPreferredScope, setContextPreferredScope] = useState<"project" | "draft" | null>(null);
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
  const [daemonStatus, setDaemonStatus] = useState<AnvilDesktopDaemonStatus | null>(null);

  const editorRef = useRef<RichEditorHandle | null>(null);
  const titleRef = useRef<HTMLTextAreaElement | null>(null);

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
  }, [ws.activePost?.meta.id, ws.activePost?.meta.title, ws.activeView.kind, fullWidth, pageFont]);

  useEffect(() => {
    if (!isDesktop()) return;
    let label = "Anvil";
    if (ws.activeView.kind === "research" && ws.activeNote) {
      label = `${ws.activeNote.title} — Anvil`;
    } else if (ws.activeView.kind === "project-context") {
      const p = ws.projectBundles[ws.activeView.projectId];
      if (p) label = `${p.meta.name} Context Pack — Anvil`;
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

  // Skip web keydown bindings for the 4 shortcuts already bound in Electron's native macOS menu.
  useEffect(() => {
    if (isMacDesktop()) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      if (e.shiftKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        cycleCadence();
      } else if (!e.shiftKey && e.key === ",") {
        e.preventDefault();
        openSettings("providers");
      } else if (e.shiftKey && (e.key === "\\" || e.key === "|")) {
        e.preventDefault();
        setRightPanel((prev) => (prev === "chat" ? "none" : "chat"));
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
    if (ws.activeView.kind !== "post" && ws.activePost) {
      ws.setActiveView({ kind: "post", postId: ws.activePost.meta.id });
      setTimeout(() => {
        editorRef.current?.previewProposedEdit(edit);
      }, 60);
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

  const menuActionsRef = useRef({
    openSettings: () => openSettings("providers"),
    revealDataDir: () => void invokeDesktop("reveal_data_dir"),
    newLongForm: () => void ws.handleCreatePost("Untitled essay", "long-form"),
    newShortForm: () => void ws.handleCreatePost("Untitled post", "short-form"),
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
    toggleRight: () =>
      setRightPanel((prev) => (prev === "chat" ? "none" : "chat")),
    cycleCadence: () => cycleCadence(),
  });
  menuActionsRef.current = {
    openSettings: () => openSettings("providers"),
    revealDataDir: () => void invokeDesktop("reveal_data_dir"),
    newLongForm: () => void ws.handleCreatePost("Untitled essay", "long-form"),
    newShortForm: () => void ws.handleCreatePost("Untitled post", "short-form"),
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
    toggleRight: () =>
      setRightPanel((prev) => (prev === "chat" ? "none" : "chat")),
    cycleCadence: () => cycleCadence(),
  };

  useEffect(() => {
    if (!isDesktop()) return;
    return onDesktopEvent("anvil:menu", (action) => {
      if (typeof action !== "string") return;
      const actions = menuActionsRef.current;
      if (action === "open-settings") actions.openSettings();
      else if (action === "reveal-data-dir") actions.revealDataDir();
      else if (action === "new-long-form") actions.newLongForm();
      else if (action === "new-short-form") actions.newShortForm();
      else if (action === "save-snapshot") actions.saveSnapshot();
      else if (action === "export-markdown") actions.exportMarkdown();
      else if (action === "toggle-left") actions.toggleLeft();
      else if (action === "toggle-right") actions.toggleRight();
      else if (action === "cycle-cadence") actions.cycleCadence();
    });
  }, []);

  if (ws.loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-white text-[13px] text-[#9b9a97]">
        Loading Anvil…
      </div>
    );
  }

  if (ws.error || !ws.activePost) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-white p-6 text-center">
        <p className="text-[13.5px] font-medium text-[#37352f]">
          {ws.error ?? "No post loaded."}
        </p>
        <button
          type="button"
          onClick={() => void ws.loadWorkspace()}
          className="rounded-[6px] bg-[#2383e2] px-3.5 py-1.5 text-[12.5px] font-medium text-white hover:bg-[#1b6ec2]"
        >
          Retry
        </button>
      </div>
    );
  }

  const macDesktop = isMacDesktop();
  const activePost = ws.activePost;
  const activeProject = activePost.meta.projectId
    ? ws.projectBundles[activePost.meta.projectId] ?? null
    : null;
  const viewProject =
    ws.activeView.kind === "research" || ws.activeView.kind === "project-context"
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
  const hasInlineKey = isProviderReady(inlineProviderId);
  const hasEditorialKey = isProviderReady(ws.settings.editorialModel.provider);
  const hasProviderKey = hasInlineKey && hasEditorialKey;
  const staleCount =
    (ws.staleStatus?.staleIds.length ?? 0) +
    (ws.projectStaleStatus?.staleIds.length ?? 0);

  return (
    <div className="flex h-screen overflow-hidden bg-white text-[#37352f]">
      {leftOpen && (
        <LeftBinder
          projects={ws.projects}
          projectBundles={ws.projectBundles}
          posts={ws.posts}
          activeView={ws.activeView}
          headings={headings}
          hasProviderKey={hasProviderKey}
          macDesktop={macDesktop}
          onCollapse={() => setLeftOpen(false)}
          onSelectPost={(id) => void ws.handleSelectPost(id)}
          onCreatePost={(title, type, projId) =>
            void ws.handleCreatePost(title, type, projId)
          }
          onDeletePost={(id) => void ws.handleDeletePost(id)}
          onCreateProject={ws.handleCreateProject}
          onRenameProject={ws.handleRenameProject}
          onDeleteProject={ws.handleDeleteProject}
          onSelectProjectContext={(id) => void ws.handleSelectProjectContext(id)}
          onSelectResearchNote={(pid, nid) =>
            void ws.handleSelectResearchNote(pid, nid)
          }
          onCreateResearchNote={ws.handleCreateResearchNote}
          onJumpToHeading={(pos) => editorRef.current?.focusHeading(pos)}
          onOpenSettings={openSettings}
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
          rightPanel={rightPanel}
          cadence={cadence}
          mlxStatus={ws.mlxStatus}
          inlineProvider={ws.settings.inlineModel.provider}
          inlineError={inlineProviderInfo?.lastError ?? null}
          staleCount={staleCount}
          pageFont={pageFont}
          fullWidth={fullWidth}
          hasProviderKey={hasProviderKey}
          stats={stats}
          tabMetrics={tabMetrics}
          copiedLabel={copiedLabel}
          onOpenLeft={() => setLeftOpen(true)}
          onBackToDraft={() =>
            ws.setActiveView({ kind: "post", postId: activePost.meta.id })
          }
          onCycleCadence={cycleCadence}
          onToggleRightPanel={(panel) => {
            setContextPreferredScope(null);
            setRightPanel((prev) => (prev === panel ? "none" : panel));
          }}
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
        />

        {daemonStatus?.state === "error" && (
          <div className="flex items-center justify-between gap-3 border-b border-[rgba(212,76,71,0.2)] bg-[#fdebeb] px-4 py-1.5 text-[12px] text-[#c2413c]">
            <span className="truncate">{daemonStatus.error}</span>
            <button
              type="button"
              onClick={() => void invokeDesktop("retry_daemon")}
              className="shrink-0 rounded-[5px] border border-[rgba(212,76,71,0.35)] bg-white px-2 py-0.5 text-[11px] font-medium text-[#c2413c] hover:bg-[#fff5f5]"
            >
              Retry
            </button>
          </div>
        )}

        <main className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex-1 overflow-y-auto bg-white">
            {ws.activeView.kind === "research" &&
            ws.activeNote &&
            ws.projectBundles[ws.activeView.projectId] ? (
              <ResearchCanvas
                mode="note"
                project={ws.projectBundles[ws.activeView.projectId]}
                note={ws.activeNote}
                fullWidth={fullWidth}
                distilling={ws.distillingProject}
                onChangeTitle={(title) =>
                  ws.handleChangeResearchNote(
                    ws.activeView.kind === "research" ? ws.activeView.projectId : "",
                    ws.activeNote!.id,
                    { title },
                  )
                }
                onChangeMarkdown={(markdown) =>
                  ws.handleChangeResearchNote(
                    ws.activeView.kind === "research" ? ws.activeView.projectId : "",
                    ws.activeNote!.id,
                    { markdown },
                  )
                }
                onDeleteNote={() =>
                  void ws.handleDeleteResearchNote(
                    ws.activeView.kind === "research" ? ws.activeView.projectId : "",
                    ws.activeNote!.id,
                  )
                }
                onDistillProject={() =>
                  void ws.handleDistillProject(
                    ws.activeView.kind === "research" ? ws.activeView.projectId : "",
                  )
                }
              />
            ) : ws.activeView.kind === "project-context" &&
              ws.projectBundles[ws.activeView.projectId] ? (
              <ResearchCanvas
                mode="context"
                project={ws.projectBundles[ws.activeView.projectId]}
                fullWidth={fullWidth}
                distilling={ws.distillingProject}
                refreshing={ws.refreshingPack}
                onChangeContextPack={(pack) =>
                  ws.handleChangeProjectContextPack(
                    ws.activeView.kind === "project-context" ? ws.activeView.projectId : "",
                    pack,
                  )
                }
                onDistillProject={() =>
                  void ws.handleDistillProject(
                    ws.activeView.kind === "project-context" ? ws.activeView.projectId : "",
                  )
                }
                onRefreshPinned={() =>
                  void ws.handleRefreshProjectPinned(
                    ws.activeView.kind === "project-context" ? ws.activeView.projectId : "",
                  )
                }
                onUnpinSource={(srcId) =>
                  void ws.handleUnpinProjectSource(
                    ws.activeView.kind === "project-context" ? ws.activeView.projectId : "",
                    srcId,
                  )
                }
                onRenameProject={(name) =>
                  void ws.handleRenameProject(
                    ws.activeView.kind === "project-context" ? ws.activeView.projectId : "",
                    name,
                  )
                }
                onOpenMcpBrowser={() => {
                  setContextPreferredScope("project");
                  setRightPanel("context");
                }}
              />
            ) : (
              <div
                className={`mx-auto px-12 pb-40 pt-14 transition-[max-width] duration-150 ${
                  fullWidth ? "max-w-[980px]" : "max-w-[740px]"
                }`}
              >
                <div className="mb-3 flex flex-wrap items-center gap-2 text-[11.5px]">
                  <label
                    title="Post Type auto-selects its matching Voice Profile"
                    className="relative inline-flex cursor-pointer items-center rounded-[5px] bg-[#f7f6f3] text-[#6f6e69] transition-colors hover:bg-[rgba(55,53,47,0.08)] hover:text-[#37352f]"
                  >
                    <FileText className="pointer-events-none ml-2 h-3 w-3 shrink-0 text-[#9b9a97]" />
                    <select
                      value={activePost.meta.postType}
                      onChange={(e) =>
                        ws.handlePostTypeChange(e.target.value as PostType)
                      }
                      className="cursor-pointer appearance-none bg-transparent py-0.5 pl-1.5 pr-6 text-[11.5px] font-medium outline-none"
                    >
                      <option value="long-form">Long-form</option>
                      <option value="short-form">Short-form</option>
                    </select>
                    <ChevronDown className="pointer-events-none absolute right-1.5 h-3 w-3 text-[#9b9a97]" />
                  </label>

                  <label
                    title="Assign draft to a Project to inherit its research & Context Pack"
                    className="relative inline-flex cursor-pointer items-center rounded-[5px] bg-[#f7f6f3] text-[#6f6e69] transition-colors hover:bg-[rgba(55,53,47,0.08)] hover:text-[#37352f]"
                  >
                    <Folder className="pointer-events-none ml-2 h-3 w-3 shrink-0 text-[#9b9a97]" />
                    <select
                      value={activePost.meta.projectId ?? ""}
                      onChange={(e) =>
                        void ws.handleMovePostToProject(e.target.value)
                      }
                      className="cursor-pointer appearance-none bg-transparent py-0.5 pl-1.5 pr-6 text-[11.5px] font-medium outline-none"
                    >
                      <option value="">No project</option>
                      {ws.projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="pointer-events-none absolute right-1.5 h-3 w-3 text-[#9b9a97]" />
                  </label>

                  {activeProject && activeProject.contextPack.trim().length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        void ws.handleSelectProjectContext(activeProject.meta.id)
                      }
                      className="inline-flex items-center gap-1 rounded-[5px] bg-[rgba(110,86,207,0.08)] px-2 py-0.5 text-[11px] font-medium text-[#6e56cf] hover:bg-[rgba(110,86,207,0.14)]"
                    >
                      <Layers className="h-3 w-3" />
                      Project context active
                    </button>
                  )}

                  {activePost.meta.pinnedSources.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setContextPreferredScope("draft");
                        setRightPanel("context");
                      }}
                      className="inline-flex items-center gap-1 rounded-[5px] bg-[#f7f6f3] px-2 py-0.5 text-[11.5px] text-[#6f6e69] hover:bg-[rgba(55,53,47,0.08)] hover:text-[#37352f]"
                    >
                      {activePost.meta.pinnedSources.length} pinned
                      {staleCount > 0 && (
                        <span
                          title={`${staleCount} source(s) changed`}
                          className="h-1.5 w-1.5 rounded-full bg-[#cb912f]"
                        />
                      )}
                    </button>
                  )}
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
                      e.currentTarget.selectionStart === e.currentTarget.value.length &&
                      e.currentTarget.selectionEnd === e.currentTarget.value.length
                    ) {
                      e.preventDefault();
                      editorRef.current?.focusStart();
                    }
                  }}
                  placeholder="Untitled"
                  className={`mb-4 w-full resize-none overflow-hidden bg-transparent text-[40px] font-bold leading-[1.18] tracking-[-0.025em] text-[#37352f] placeholder:text-[rgba(55,53,47,0.2)] outline-none ${
                    pageFont === "serif"
                      ? "font-serif"
                      : pageFont === "mono"
                        ? "font-mono text-[32px]"
                        : ""
                  }`}
                />

                <RichEditor
                  key={activePost.meta.id}
                  ref={editorRef}
                  postId={activePost.meta.id}
                  postType={activePost.meta.postType}
                  initialMarkdown={activePost.markdown}
                  projectName={activeProject?.meta.name}
                  projectContextPack={activeProject?.contextPack}
                  contextPack={activePost.contextPack}
                  recentChatTurns={activePost.chatMessages}
                  cadence={cadence}
                  pageFont={pageFont}
                  onMarkdownChange={ws.handleMarkdownChange}
                  onOutlineChange={setHeadings}
                  onStatsChange={setStats}
                  onTabMetrics={setTabMetrics}
                  onMlxStarting={() => void ws.refreshMlxStatus()}
                  onTabError={ws.handleTabError}
                  onTabSuccess={ws.handleTabSuccess}
                  onChatEditResolved={(chatEditId, status) =>
                    void ws.handleUpdateChatProposalStatus(chatEditId, status)
                  }
                />
              </div>
            )}
          </div>

          {rightPanel === "context" && (
            <ContextPanel
              hasProject={Boolean(viewProject)}
              projectName={viewProject?.meta.name}
              projectNoteCount={viewProject?.researchNotes.length ?? 0}
              distillingProject={ws.distillingProject}
              defaultScope={
                contextPreferredScope ?? (viewProject ? "project" : "draft")
              }
              showDraftScope={ws.activeView.kind === "post"}
              projectContextPack={viewProject?.contextPack ?? ""}
              projectPinnedSources={viewProject?.meta.pinnedSources ?? []}
              projectStaleStatus={ws.projectStaleStatus}
              draftContextPack={activePost.contextPack}
              draftPinnedSources={activePost.meta.pinnedSources}
              draftStaleStatus={ws.staleStatus}
              mcpStatuses={ws.mcpStatuses}
              refreshingPack={ws.refreshingPack}
              onChangeProjectContextPack={(val) => {
                if (viewProject) {
                  ws.handleChangeProjectContextPack(viewProject.meta.id, val);
                }
              }}
              onChangeDraftContextPack={ws.handleContextPackChange}
              onPinProjectSource={(input) =>
                viewProject
                  ? ws.handlePinProjectSource(viewProject.meta.id, input)
                  : Promise.resolve()
              }
              onUnpinProjectSource={(srcId) =>
                viewProject
                  ? ws.handleUnpinProjectSource(viewProject.meta.id, srcId)
                  : Promise.resolve()
              }
              onRefreshProjectContextPack={() =>
                viewProject
                  ? ws.handleRefreshProjectPinned(viewProject.meta.id)
                  : Promise.resolve()
              }
              onDistillProject={() =>
                viewProject
                  ? ws.handleDistillProject(viewProject.meta.id)
                  : Promise.resolve()
              }
              onOpenProjectContextCanvas={() => {
                if (viewProject) {
                  void ws.handleSelectProjectContext(viewProject.meta.id);
                }
              }}
              onPinDraftSource={ws.handlePinSource}
              onUnpinDraftSource={ws.handleUnpinSource}
              onRefreshDraftContextPack={ws.handleRefreshContextPack}
              onOpenMcpSettings={() => openSettings("mcp")}
              onClose={() => setRightPanel("none")}
            />
          )}

          {rightPanel === "chat" && (
            <RightChat
              messages={activePost.chatMessages}
              sending={ws.sendingChat}
              streamingReply={ws.streamingReply}
              editorialModel={ws.settings.editorialModel}
              catalogModels={ws.catalogModels}
              providers={ws.providers}
              chatUsage={ws.chatUsage}
              projectName={activeProject?.meta.name}
              draftInput={chatDraftInput}
              onChangeDraftInput={setChatDraftInput}
              onChangeEditorialModel={(next) =>
                void ws.handleSelectEditorialModel(next)
              }
              onCompactChat={() => void ws.handleCompactChat()}
              onResetChat={() => void ws.handleResetChat()}
              onSend={(content) => void ws.handleSendChat(content)}
              onCancel={ws.handleCancelChat}
              onPreviewEdit={handlePreviewChatEdit}
              onDismissProposal={(id) =>
                void ws.handleUpdateChatProposalStatus(id, "dismissed")
              }
              onApplyResearchUpdate={ws.handleApplyResearchUpdate}
              onResolveToolCall={ws.handleResolveChatToolCall}
              onOpenResearchTarget={(projectId, noteId) => {
                if (noteId) {
                  void ws.handleSelectResearchNote(projectId, noteId);
                } else {
                  void ws.handleSelectProjectContext(projectId);
                }
              }}
              onClose={() => setRightPanel("none")}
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

      {ws.toast && (
        <div
          role="status"
          aria-live="polite"
          className={`notion-popover pointer-events-none fixed bottom-5 right-5 z-50 flex items-center gap-1.5 rounded-[8px] px-3 py-1.5 text-[12px] font-medium ${
            ws.toast.isError ? "text-[#c2413c]" : "text-[#37352f]"
          }`}
        >
          {!ws.toast.isError && (
            <Check className="h-3.5 w-3.5 text-[#448361]" />
          )}
          <span>{ws.toast.message}</span>
        </div>
      )}
    </div>
  );
}
