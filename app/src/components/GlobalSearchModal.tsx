import { useEffect, useMemo, useRef, useState } from "react";
import { Command as CommandPrimitive } from "cmdk";
import {
  BookOpen,
  Camera,
  Cpu,
  Download,
  FileText,
  FlaskConical,
  Folder,
  Gauge,
  Inbox,
  KeyRound,
  Laptop,
  Loader2,
  MessageSquare,
  MessageSquareText,
  PanelLeft,
  Plug,
  Plus,
  Search,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import {
  INBOX_PROJECT_ID,
  type CadenceMode,
  type PostMeta,
  type ProjectBundle,
  type ProjectMeta,
  type SearchResultItem,
  type SearchResultKind,
} from "../../../shared/types.ts";
import { apiSearchWorkspace } from "../api.ts";
import {
  buildLocalQuickResults,
  filterQuickActions,
  formatRelativeTime,
  readRecentSearchRefs,
  recordRecentSearchRef,
  splitHighlightParts,
  type QuickActionItem,
  type RecentSearchRef,
} from "../lib/globalSearch.ts";
import { cn } from "../lib/utils.ts";
import type { WorkspaceView } from "./LeftBinder.tsx";
import type { SettingsSection } from "./SettingsModal.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./ui/dialog.tsx";

type TypeFilter = SearchResultKind | "all";

const FILTER_OPTIONS: Array<{ value: TypeFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "post", label: "Posts" },
  { value: "research", label: "Research" },
  { value: "project", label: "Projects" },
  { value: "chat", label: "Chats" },
];

interface ActionDef extends QuickActionItem {
  icon: typeof Plus;
  run: () => void;
}

interface GlobalSearchModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  posts: PostMeta[];
  projects: ProjectMeta[];
  projectBundles: Record<string, ProjectBundle>;
  activeProjectId: string;
  activeView: WorkspaceView;
  cadence: CadenceMode;
  leftOpen: boolean;
  chatOpen: boolean;
  onSelectPost: (postId: string, projectId?: string) => void;
  onSelectResearchNote: (projectId: string, noteId: string) => void;
  onSelectProject: (projectId: string) => void;
  onSelectChatThread: (projectId: string, threadId: string) => void;
  onCreatePost: (title?: string) => void;
  onCreateResearchNote: () => void;
  onCreateChat: () => void;
  onToggleLeft: () => void;
  onToggleChat: () => void;
  onCycleCadence: () => void;
  onSaveSnapshot: () => void;
  onExportMarkdown: () => void;
  onOpenSettings: (section?: SettingsSection) => void;
}

function HighlightedText({
  text,
  query,
  className,
}: {
  text: string;
  query: string;
  className?: string;
}) {
  const parts = splitHighlightParts(text, query);
  return (
    <span className={className}>
      {parts.map((part, i) =>
        part.match ? (
          <mark
            key={i}
            className="rounded-[2px] bg-[#fbf3db] px-0.5 font-semibold text-ink"
          >
            {part.text}
          </mark>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </span>
  );
}

function ResultIcon({ item }: { item: SearchResultItem }) {
  const cls = "h-4 w-4 shrink-0 text-ink-secondary";
  if (item.kind === "post") return <FileText className={cls} />;
  if (item.kind === "research") return <BookOpen className={cls} />;
  if (item.kind === "chat") return <MessageSquare className={cls} />;
  if (item.isDefault || item.id === INBOX_PROJECT_ID) {
    return <Inbox className={cls} />;
  }
  return <Folder className={cls} />;
}

export function GlobalSearchModal({
  open,
  onOpenChange,
  posts,
  projects,
  projectBundles,
  activeProjectId,
  activeView,
  cadence,
  leftOpen,
  chatOpen,
  onSelectPost,
  onSelectResearchNote,
  onSelectProject,
  onSelectChatThread,
  onCreatePost,
  onCreateResearchNote,
  onCreateChat,
  onToggleLeft,
  onToggleChat,
  onCycleCadence,
  onSaveSnapshot,
  onExportMarkdown,
  onOpenSettings,
}: GlobalSearchModalProps) {
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [scopeToProject, setScopeToProject] = useState(false);
  const [remoteResults, setRemoteResults] = useState<SearchResultItem[] | null>(
    null,
  );
  const [searching, setSearching] = useState(false);
  const [recentRefs, setRecentRefs] = useState<RecentSearchRef[]>([]);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const requestIdRef = useRef(0);

  const activeProject = useMemo(
    () =>
      projects.find((p) => p.id === activeProjectId) ??
      projectBundles[activeProjectId]?.meta ??
      null,
    [projects, projectBundles, activeProjectId],
  );

  // Reset modal state every time it opens
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setTypeFilter("all");
    setScopeToProject(false);
    setRemoteResults(null);
    setSearching(false);
    setRecentRefs(readRecentSearchRefs());
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const projectScopeId = scopeToProject ? activeProjectId : null;

  // Instant 0ms local results (recents when empty, title/project hits while typing)
  const localResults = useMemo(
    () =>
      buildLocalQuickResults({
        posts,
        projects,
        projectBundles,
        query,
        typeFilter,
        projectScopeId,
        recentRefs,
        limit: query.trim() ? 30 : 12,
      }),
    [posts, projects, projectBundles, query, typeFilter, projectScopeId, recentRefs],
  );

  // Debounced full-text search against daemon (/api/search)
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      requestIdRef.current += 1;
      setRemoteResults(null);
      setSearching(false);
      return;
    }

    const reqId = ++requestIdRef.current;
    const controller = new AbortController();
    setSearching(true);

    const timer = setTimeout(() => {
      void apiSearchWorkspace(
        {
          q: trimmed,
          ...(typeFilter !== "all" ? { type: typeFilter } : {}),
          ...(projectScopeId ? { projectId: projectScopeId } : {}),
          limit: 40,
        },
        controller.signal,
      )
        .then((res) => {
          if (reqId !== requestIdRef.current) return;
          setRemoteResults(res.results);
          setSearching(false);
        })
        .catch(() => {
          if (controller.signal.aborted || reqId !== requestIdRef.current) return;
          // Graceful fallback to instant local results
          setRemoteResults(null);
          setSearching(false);
        });
    }, 120);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, typeFilter, projectScopeId]);

  const displayedResults =
    query.trim().length > 0 && remoteResults !== null
      ? remoteResults
      : localResults;

  const close = () => onOpenChange(false);

  const actions = useMemo<ActionDef[]>(() => {
    const items: ActionDef[] = [
      {
        id: "new-post",
        label: "New post",
        shortcut: "⌘N",
        icon: Plus,
        keywords: ["create", "draft", "write", "article", "page"],
        run: () => {
          close();
          onCreatePost();
        },
      },
      {
        id: "new-research",
        label: "New research note",
        icon: BookOpen,
        keywords: ["create", "note", "source", "research"],
        run: () => {
          close();
          onCreateResearchNote();
        },
      },
      {
        id: "new-chat",
        label: "New chat",
        icon: MessageSquare,
        keywords: ["create", "editorial", "ai", "conversation", "thread"],
        run: () => {
          close();
          onCreateChat();
        },
      },
      {
        id: "toggle-sidebar",
        label: leftOpen ? "Hide sidebar" : "Show sidebar",
        shortcut: "⌘\\",
        icon: PanelLeft,
        keywords: ["binder", "left", "panel", "toggle"],
        run: () => {
          close();
          onToggleLeft();
        },
      },
      {
        id: "toggle-chat",
        label: chatOpen ? "Hide Editorial Chat" : "Show Editorial Chat",
        shortcut: "⌘⇧\\",
        icon: Sparkles,
        keywords: ["right", "panel", "ai", "assistant", "toggle"],
        run: () => {
          close();
          onToggleChat();
        },
      },
      {
        id: "cycle-cadence",
        label: `Cycle Tab cadence (current: ${cadence})`,
        shortcut: "⌘⇧T",
        icon: Gauge,
        keywords: ["autocomplete", "standard", "quiet", "off", "tab"],
        run: () => {
          close();
          onCycleCadence();
        },
      },
    ];

    if (activeView.kind === "post") {
      items.push(
        {
          id: "save-snapshot",
          label: "Save snapshot",
          shortcut: "⌘S",
          icon: Camera,
          keywords: ["checkpoint", "version", "history", "backup"],
          run: () => {
            close();
            onSaveSnapshot();
          },
        },
        {
          id: "export-markdown",
          label: "Export Markdown",
          shortcut: "⌘E",
          icon: Download,
          keywords: ["download", "md", "save", "file"],
          run: () => {
            close();
            onExportMarkdown();
          },
        },
      );
    }

    items.push(
      {
        id: "open-settings",
        label: "Open Settings",
        shortcut: "⌘,",
        icon: Settings,
        keywords: ["preferences", "config", "options"],
        run: () => {
          close();
          onOpenSettings("providers");
        },
      },
      {
        id: "settings-providers",
        label: "Settings: Providers",
        icon: Cpu,
        keywords: ["models", "api", "key", "mlx", "anthropic", "openai", "oauth"],
        run: () => {
          close();
          onOpenSettings("providers");
        },
      },
      {
        id: "settings-prompts",
        label: "Settings: Tab Prompts",
        icon: Sparkles,
        keywords: ["system", "prompt", "autocomplete"],
        run: () => {
          close();
          onOpenSettings("prompts");
        },
      },
      {
        id: "settings-voice",
        label: "Settings: Voice Profile",
        icon: MessageSquareText,
        keywords: ["style", "excerpts", "tone", "anti-slop"],
        run: () => {
          close();
          onOpenSettings("voice");
        },
      },
      {
        id: "settings-mcp",
        label: "Settings: MCP Servers",
        icon: Plug,
        keywords: ["tools", "connections", "servers", "model context protocol"],
        run: () => {
          close();
          onOpenSettings("mcp");
        },
      },
      {
        id: "settings-devices",
        label: "Settings: Devices",
        icon: Laptop,
        keywords: ["tailscale", "peers", "sync", "mac"],
        run: () => {
          close();
          onOpenSettings("devices");
        },
      },
      {
        id: "settings-playground",
        label: "Settings: Playground",
        icon: FlaskConical,
        keywords: ["telemetry", "stats", "latency", "evals", "keychain"],
        run: () => {
          close();
          onOpenSettings("playground");
        },
      },
    );

    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeView.kind,
    cadence,
    chatOpen,
    leftOpen,
    onCreateChat,
    onCreatePost,
    onCreateResearchNote,
    onCycleCadence,
    onExportMarkdown,
    onOpenSettings,
    onSaveSnapshot,
    onToggleChat,
    onToggleLeft,
  ]);

  const showActionsGroup = typeFilter === "all" && !scopeToProject;
  const filteredActions = useMemo(
    () => (showActionsGroup ? filterQuickActions(actions, query) : []),
    [showActionsGroup, actions, query],
  );

  const handleSelectResult = (item: SearchResultItem) => {
    recordRecentSearchRef({
      kind: item.kind,
      id: item.id,
      projectId: item.projectId,
    });
    close();
    if (item.kind === "post") {
      onSelectPost(item.id, item.projectId);
    } else if (item.kind === "research") {
      onSelectResearchNote(item.projectId, item.id);
    } else if (item.kind === "project") {
      onSelectProject(item.id);
    } else if (item.kind === "chat") {
      onSelectChatThread(item.projectId, item.id);
    }
  };

  const cycleFilter = (delta: number) => {
    const idx = FILTER_OPTIONS.findIndex((o) => o.value === typeFilter);
    const next =
      FILTER_OPTIONS[(idx + delta + FILTER_OPTIONS.length) % FILTER_OPTIONS.length];
    setTypeFilter(next.value);
  };

  const trimmedQuery = query.trim();
  const hasAnyResults =
    displayedResults.length > 0 || filteredActions.length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        className="top-[14vh] w-[620px] max-w-[calc(100vw-2rem)] translate-y-0 p-0"
      >
        <DialogTitle className="sr-only">Quick Search</DialogTitle>
        <DialogDescription className="sr-only">
          Search posts, research notes, projects, chats, and quick actions.
        </DialogDescription>

        <CommandPrimitive
          shouldFilter={false}
          loop
          onKeyDown={(e) => {
            if (e.key === "Tab") {
              e.preventDefault();
              cycleFilter(e.shiftKey ? -1 : 1);
            }
          }}
          className="flex w-full flex-col overflow-hidden bg-white text-ink"
        >
          {/* Search input bar */}
          <div className="flex items-center gap-2.5 border-b border-[rgba(55,53,47,0.08)] px-4 py-3">
            {searching ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-ink-muted" />
            ) : (
              <Search className="h-4 w-4 shrink-0 text-ink-muted" />
            )}
            <CommandPrimitive.Input
              ref={inputRef}
              value={query}
              onValueChange={setQuery}
              placeholder={
                scopeToProject && activeProject
                  ? `Search in ${activeProject.name}…`
                  : "Search posts, research, projects, chats, or actions…"
              }
              className="min-w-0 flex-1 bg-transparent text-[14.5px] text-ink placeholder:text-ink-muted outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
                aria-label="Clear search"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[5px] text-ink-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Filter pills + project scope toggle */}
          <div className="flex items-center justify-between gap-2 border-b border-[rgba(55,53,47,0.07)] bg-surface-sidebar/70 px-3 py-1.5">
            <div className="flex flex-wrap items-center gap-1">
              {FILTER_OPTIONS.map((opt) => {
                const active = typeFilter === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      setTypeFilter(opt.value);
                      inputRef.current?.focus();
                    }}
                    className={cn(
                      "rounded-[5px] px-2 py-0.5 text-[11.5px] font-medium transition-colors",
                      active
                        ? "bg-white text-ink shadow-[0_1px_2px_rgba(15,15,15,0.08)] ring-1 ring-[rgba(55,53,47,0.12)]"
                        : "text-ink-secondary hover:bg-hover hover:text-ink",
                    )}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {activeProject && (
              <button
                type="button"
                onClick={() => {
                  setScopeToProject((v) => !v);
                  inputRef.current?.focus();
                }}
                className={cn(
                  "flex max-w-[190px] shrink-0 items-center gap-1 rounded-[5px] px-2 py-0.5 text-[11.5px] font-medium transition-colors",
                  scopeToProject
                    ? "bg-accent-soft text-accent-hover ring-1 ring-accent/25"
                    : "text-ink-secondary hover:bg-hover hover:text-ink",
                )}
              >
                {activeProject.isDefault ||
                activeProject.id === INBOX_PROJECT_ID ? (
                  <Inbox className="h-3 w-3 shrink-0" />
                ) : (
                  <Folder className="h-3 w-3 shrink-0" />
                )}
                <span className="truncate">In {activeProject.name}</span>
              </button>
            )}
          </div>

          {/* Results list */}
          <CommandPrimitive.List className="max-h-[420px] min-h-[120px] overflow-y-auto overflow-x-hidden p-2">
            {displayedResults.length > 0 && (
              <CommandPrimitive.Group
                heading={trimmedQuery ? "Results" : "Recent"}
                className="mb-2 last:mb-0 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[10.5px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-ink-muted"
              >
                {displayedResults.map((item) => {
                  const valueKey = `${item.kind}:${item.projectId}:${item.id}`;
                  const countMeta =
                    item.kind === "project"
                      ? (() => {
                          const pCount = posts.filter(
                            (p) => (p.projectId || INBOX_PROJECT_ID) === item.id,
                          ).length;
                          const nCount =
                            projectBundles[item.id]?.researchNotes.length ?? 0;
                          if (item.description) return item.description;
                          const parts: string[] = [];
                          if (pCount > 0) {
                            parts.push(`${pCount} post${pCount === 1 ? "" : "s"}`);
                          }
                          if (nCount > 0) {
                            parts.push(`${nCount} note${nCount === 1 ? "" : "s"}`);
                          }
                          return parts.join(" · ") || "Empty project";
                        })()
                      : null;

                  return (
                    <CommandPrimitive.Item
                      key={valueKey}
                      value={valueKey}
                      onSelect={() => handleSelectResult(item)}
                      className="flex cursor-pointer select-none flex-col gap-0.5 rounded-[7px] px-2.5 py-2 text-left outline-none transition-colors data-[selected=true]:bg-hover"
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <ResultIcon item={item} />
                          <span className="truncate text-[13.5px] font-medium text-ink">
                            <HighlightedText
                              text={item.title || "Untitled"}
                              query={trimmedQuery}
                            />
                          </span>
                          {item.kind !== "project" && (
                            <span className="shrink-0 truncate text-[12px] text-ink-muted">
                              · {item.projectName}
                            </span>
                          )}
                          {item.kind === "chat" && item.isRemote && (
                            <span
                              className={cn(
                                "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                                item.reachable === false
                                  ? "bg-warning-bg text-warning"
                                  : "bg-surface-subtle text-ink-secondary",
                              )}
                            >
                              {item.homeMacName
                                ? `On ${item.homeMacName}`
                                : "Remote"}
                              {item.reachable === false ? " (offline)" : ""}
                            </span>
                          )}
                        </div>
                        <span className="shrink-0 text-[11px] tabular-nums text-ink-muted">
                          {formatRelativeTime(item.updatedAt)}
                        </span>
                      </div>

                      {item.snippet ? (
                        <p className="line-clamp-2 pl-6 text-[12px] leading-snug text-ink-secondary">
                          <HighlightedText
                            text={item.snippet}
                            query={trimmedQuery}
                          />
                        </p>
                      ) : countMeta ? (
                        <p className="truncate pl-6 text-[12px] text-ink-muted">
                          {countMeta}
                        </p>
                      ) : null}
                    </CommandPrimitive.Item>
                  );
                })}
              </CommandPrimitive.Group>
            )}

            {filteredActions.length > 0 && (
              <CommandPrimitive.Group
                heading="Actions"
                className="mb-1 last:mb-0 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[10.5px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-ink-muted"
              >
                {filteredActions.map((action) => {
                  const Icon = action.icon;
                  return (
                    <CommandPrimitive.Item
                      key={action.id}
                      value={`action:${action.id}`}
                      onSelect={action.run}
                      className="flex cursor-pointer select-none items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left outline-none transition-colors data-[selected=true]:bg-hover"
                    >
                      <span className="flex min-w-0 items-center gap-2 text-[13px] text-ink">
                        <Icon className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
                        <span className="truncate">{action.label}</span>
                      </span>
                      {action.shortcut && (
                        <span className="shrink-0 rounded border border-border bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] leading-none text-ink-muted">
                          {action.shortcut}
                        </span>
                      )}
                    </CommandPrimitive.Item>
                  );
                })}
              </CommandPrimitive.Group>
            )}

            {!searching && !hasAnyResults && (
              <div className="flex flex-col items-center justify-center gap-3 px-4 py-10 text-center">
                <p className="text-[13px] text-ink-secondary">
                  {trimmedQuery
                    ? `No results for “${trimmedQuery}”`
                    : "Nothing here yet."}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {(typeFilter !== "all" || scopeToProject) && (
                    <button
                      type="button"
                      onClick={() => {
                        setTypeFilter("all");
                        setScopeToProject(false);
                        inputRef.current?.focus();
                      }}
                      className="rounded-[6px] border border-border-strong bg-white px-2.5 py-1 text-[12px] font-medium text-ink transition-colors hover:bg-hover"
                    >
                      Clear filters
                    </button>
                  )}
                  {trimmedQuery && (
                    <button
                      type="button"
                      onClick={() => {
                        close();
                        onCreatePost(trimmedQuery);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-[6px] bg-accent px-2.5 py-1 text-[12px] font-medium text-white transition-colors hover:bg-accent-hover"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Create post “{trimmedQuery}”</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </CommandPrimitive.List>

          {/* Keyboard legend footer */}
          <div className="flex items-center justify-between gap-3 border-t border-[rgba(55,53,47,0.08)] bg-surface-sidebar/80 px-3.5 py-2 text-[11px] text-ink-muted">
            <div className="flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1">
                <kbd className="rounded border border-border bg-white px-1 font-mono text-[10px] leading-[16px]">
                  ↑↓
                </kbd>
                Navigate
              </span>
              <span className="inline-flex items-center gap-1">
                <kbd className="rounded border border-border bg-white px-1 font-mono text-[10px] leading-[16px]">
                  ↵
                </kbd>
                Open
              </span>
              <span className="inline-flex items-center gap-1">
                <kbd className="rounded border border-border bg-white px-1 font-mono text-[10px] leading-[16px]">
                  Tab
                </kbd>
                Filter
              </span>
              <span className="inline-flex items-center gap-1">
                <kbd className="rounded border border-border bg-white px-1 font-mono text-[10px] leading-[16px]">
                  Esc
                </kbd>
                Close
              </span>
            </div>
            <span className="hidden items-center gap-1 text-[10.5px] sm:inline-flex">
              <KeyRound className="h-3 w-3 opacity-70" />
              ⌘J for inline AI
            </span>
          </div>
        </CommandPrimitive>
      </DialogContent>
    </Dialog>
  );
}
