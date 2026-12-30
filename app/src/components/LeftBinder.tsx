import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ChevronsLeft,
  FileText,
  Folder,
  FolderInput,
  Inbox,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import {
  INBOX_PROJECT_ID,
  type OutlineHeading,
  type PostMeta,
  type PostType,
  type ProjectBundle,
  type ProjectMeta,
} from "../../../shared/types.ts";
import { cn } from "../lib/utils.ts";
import type { SettingsSection } from "./SettingsModal.tsx";
import { Button } from "./ui/button.tsx";
import { SimpleTooltip } from "./ui/tooltip.tsx";

export type WorkspaceView =
  | { kind: "post"; postId: string }
  | { kind: "research"; projectId: string; noteId: string }
  | { kind: "empty-project"; projectId: string };

export type SidebarMode =
  | { kind: "projects" }
  | { kind: "project"; projectId: string };

interface LeftBinderProps {
  projects: ProjectMeta[];
  projectBundles: Record<string, ProjectBundle>;
  posts: PostMeta[];
  sidebarMode: SidebarMode;
  activeView: WorkspaceView;
  activeProjectId?: string;
  headings: OutlineHeading[];
  hasProviderKey: boolean;
  macDesktop: boolean;
  onCollapse: () => void;
  onBackToProjects: () => void;
  onEnterProject: (projectId: string) => void;
  onSelectPost: (postId: string) => void;
  onCreatePost: (title: string, postType: PostType, projectId: string) => void;
  onDeletePost: (postId: string) => void;
  onMovePostToProject: (postId: string, projectId: string) => Promise<void>;
  onCreateProject: (name: string) => Promise<void>;
  onRenameProject: (projectId: string, name: string) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onSelectResearchNote: (projectId: string, noteId: string) => void;
  onCreateResearchNote: (projectId: string, title: string) => Promise<void>;
  onRenameResearchNote: (
    projectId: string,
    noteId: string,
    title: string,
  ) => Promise<void>;
  onDeleteResearchNote: (projectId: string, noteId: string) => Promise<void>;
  onJumpToHeading: (pos: number) => void;
  onOpenSettings: (section?: SettingsSection) => void;
}

function isDefaultProject(proj: ProjectMeta): boolean {
  return Boolean(proj.isDefault) || proj.id === INBOX_PROJECT_ID;
}

const SEARCH_BOX_CLASS =
  "flex h-8 items-center gap-2 rounded-[7px] border border-transparent bg-[rgba(55,53,47,0.045)] px-2 text-[13px] text-ink-secondary transition-colors hover:bg-[rgba(55,53,47,0.065)] focus-within:border-accent/40 focus-within:bg-white";

export function LeftBinder({
  projects,
  projectBundles,
  posts,
  sidebarMode,
  activeView,
  activeProjectId,
  headings,
  hasProviderKey,
  macDesktop,
  onCollapse,
  onBackToProjects,
  onEnterProject,
  onSelectPost,
  onCreatePost,
  onDeletePost,
  onMovePostToProject,
  onCreateProject,
  onRenameProject,
  onDeleteProject,
  onSelectResearchNote,
  onCreateResearchNote,
  onRenameResearchNote,
  onDeleteResearchNote,
  onJumpToHeading,
  onOpenSettings,
}: LeftBinderProps) {
  // Separate search strings for Level 1 (Projects) vs Level 2 (Active Project)
  const [projectsSearch, setProjectsSearch] = useState("");
  const [projectSearch, setProjectSearch] = useState("");
  const [postFilter, setPostFilter] = useState<"all" | PostType>("all");

  // Level 1: create project
  const [showNewProject, setShowNewProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");

  // Level 2: create post / research note
  const [showNewPost, setShowNewPost] = useState(false);
  const [newPostTitle, setNewPostTitle] = useState("");
  const [newPostType, setNewPostType] = useState<PostType>("long-form");

  const [showNewNote, setShowNewNote] = useState(false);
  const [newNoteTitle, setNewNoteTitle] = useState("");

  // Section collapse state inside Level 2
  const [researchOpen, setResearchOpen] = useState(true);
  const [postsOpen, setPostsOpen] = useState(true);
  const [outlineOpen, setOutlineOpen] = useState(false);

  // Inline rename
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(
    null,
  );
  const [renameProjectValue, setRenameProjectValue] = useState("");

  const [renamingNoteId, setRenamingNoteId] = useState<string | null>(null);
  const [renameNoteValue, setRenameNoteValue] = useState("");

  // Popover menus (project row menu, active project header menu, post row menu)
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [moveSubmenuOpen, setMoveSubmenuOpen] = useState(false);
  const [confirmProjectDeleteId, setConfirmProjectDeleteId] = useState<
    string | null
  >(null);
  const [confirmInlineDeleteKey, setConfirmInlineDeleteKey] = useState<
    string | null
  >(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setShowNewPost(false);
    setShowNewNote(false);
    setProjectSearch("");
    setPostFilter("all");
    setOpenMenuKey(null);
    setMoveSubmenuOpen(false);
    setConfirmProjectDeleteId(null);
    setConfirmInlineDeleteKey(null);
    setRenamingNoteId(null);
    setRenamingProjectId(null);
  }, [sidebarMode.kind === "project" ? sidebarMode.projectId : "__projects__"]);

  useEffect(() => {
    if (!confirmInlineDeleteKey) return;
    const timer = setTimeout(() => setConfirmInlineDeleteKey(null), 3000);
    return () => clearTimeout(timer);
  }, [confirmInlineDeleteKey]);

  useEffect(() => {
    if (!openMenuKey) return;
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpenMenuKey(null);
        setMoveSubmenuOpen(false);
        setConfirmProjectDeleteId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenMenuKey(null);
        setMoveSubmenuOpen(false);
        setConfirmProjectDeleteId(null);
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenuKey]);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newProjectName.trim();
    if (!name) return;
    setNewProjectName("");
    setShowNewProject(false);
    await onCreateProject(name);
  };

  const commitRenameProject = async (proj: ProjectMeta) => {
    const trimmed = renameProjectValue.trim();
    setRenamingProjectId(null);
    if (trimmed && trimmed !== proj.name) {
      await onRenameProject(proj.id, trimmed);
    }
  };

  const commitRenameNote = async (
    projectId: string,
    noteId: string,
    originalTitle: string,
  ) => {
    const trimmed = renameNoteValue.trim();
    setRenamingNoteId(null);
    if (trimmed && trimmed !== originalTitle) {
      await onRenameResearchNote(projectId, noteId, trimmed);
    }
  };

  const countProjectItems = (projectId: string) => ({
    postCount: posts.filter((p) => p.projectId === projectId).length,
    noteCount: projectBundles[projectId]?.researchNotes.length ?? 0,
  });

  const renderProjectDeleteConfirm = (proj: ProjectMeta) => {
    const { postCount, noteCount } = countProjectItems(proj.id);
    return (
      <div className="space-y-2 p-1.5">
        <p className="text-[11.5px] leading-snug text-ink">
          Delete <strong>{proj.name}</strong>?{" "}
          <span className="text-ink-secondary">
            {postCount} post{postCount === 1 ? "" : "s"} will move to Inbox.{" "}
            {noteCount} research note{noteCount === 1 ? "" : "s"} will be
            permanently removed.
          </span>
        </p>
        <div className="flex justify-end gap-1">
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setConfirmProjectDeleteId(null)}
          >
            Cancel
          </Button>
          <Button
            variant="danger"
            size="xs"
            onClick={() => {
              setOpenMenuKey(null);
              setConfirmProjectDeleteId(null);
              void onDeleteProject(proj.id);
            }}
          >
            Delete
          </Button>
        </div>
      </div>
    );
  };

  // =========================================================================
  // LEVEL 1: Searchable Projects List
  // =========================================================================
  if (sidebarMode.kind === "projects") {
    const q = projectsSearch.trim().toLowerCase();
    const inboxProject = projects.find(isDefaultProject) ?? null;
    const regularProjects = projects.filter((p) => !isDefaultProject(p));

    const matchProject = (proj: ProjectMeta) => {
      const projPosts = posts.filter((p) => p.projectId === proj.id);
      const projNotes = projectBundles[proj.id]?.researchNotes ?? [];
      const itemCount = projPosts.length + projNotes.length;
      if (!q) {
        return { visible: true, itemCount, matchingItems: 0 };
      }
      const nameMatch = proj.name.toLowerCase().includes(q);
      const matchingPosts = projPosts.filter((p) =>
        p.title.toLowerCase().includes(q),
      ).length;
      const matchingNotes = projNotes.filter((n) =>
        n.title.toLowerCase().includes(q),
      ).length;
      const matchingItems = matchingPosts + matchingNotes;
      return {
        visible: nameMatch || matchingItems > 0,
        itemCount,
        matchingItems,
      };
    };

    const inboxMatch = inboxProject ? matchProject(inboxProject) : null;
    const filteredRegular = regularProjects
      .map((proj) => ({ proj, ...matchProject(proj) }))
      .filter((entry) => entry.visible);

    const anyVisible = Boolean(inboxMatch?.visible) || filteredRegular.length > 0;

    return (
      <aside className="group/sidebar flex h-screen w-[256px] shrink-0 flex-col border-r border-border bg-surface-sidebar text-ink select-none">
        {/* Window titlebar strip */}
        <div
          className={cn(
            "anvil-drag flex h-11 shrink-0 items-center justify-between pr-2.5",
            macDesktop ? "pl-[88px]" : "pl-2.5",
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-ink text-[11px] font-semibold text-white">
              A
            </span>
            <span className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
              Anvil
            </span>
          </div>
          <SimpleTooltip label="Close sidebar" shortcut="⌘\">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close sidebar"
              onClick={onCollapse}
              className="anvil-no-drag opacity-70 transition-opacity group-hover/sidebar:opacity-100"
            >
              <ChevronsLeft className="h-4 w-4" />
            </Button>
          </SimpleTooltip>
        </div>

        {/* Search projects, posts, notes */}
        <div className="px-2.5 pb-2.5 pt-1">
          <div className={SEARCH_BOX_CLASS}>
            <Search className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
            <input
              type="text"
              value={projectsSearch}
              onChange={(e) => setProjectsSearch(e.target.value)}
              placeholder="Search projects, posts, notes…"
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink placeholder:text-ink-muted outline-none select-text"
            />
            {projectsSearch && (
              <button
                type="button"
                onClick={() => setProjectsSearch("")}
                title="Clear search"
                className="text-ink-muted hover:text-ink"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 space-y-2.5 overflow-y-auto px-2.5 pb-6">
          {/* Pinned Inbox project (non-deletable, no rename) */}
          {inboxProject && inboxMatch?.visible && (
            <>
              <button
                type="button"
                onClick={() => onEnterProject(inboxProject.id)}
                className={cn(
                  "group/inbox flex h-8 w-full items-center justify-between gap-2 rounded-[6px] px-2 text-left transition-colors",
                  activeProjectId === inboxProject.id
                    ? "bg-active font-medium text-ink"
                    : "hover:bg-[rgba(55,53,47,0.055)]",
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Inbox
                    className={cn(
                      "h-[15px] w-[15px] shrink-0",
                      activeProjectId === inboxProject.id
                        ? "text-ink"
                        : "text-ink-secondary",
                    )}
                  />
                  <span className="truncate text-[13px] font-medium text-ink">
                    {inboxProject.name}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  {q && inboxMatch.matchingItems > 0 ? (
                    <span className="text-[10.5px] tabular-nums text-ink-muted">
                      {inboxMatch.matchingItems} match
                      {inboxMatch.matchingItems === 1 ? "" : "es"}
                    </span>
                  ) : inboxMatch.itemCount > 0 ? (
                    <span className="text-[10.5px] tabular-nums text-ink-muted group-hover/inbox:hidden">
                      {inboxMatch.itemCount}
                    </span>
                  ) : null}
                  <ChevronRight className="hidden h-3.5 w-3.5 text-ink-muted group-hover/inbox:block" />
                </span>
              </button>
              <div className="mx-2 border-t border-[rgba(55,53,47,0.08)]" />
            </>
          )}

          {/* Projects header */}
          <section className="space-y-0.5">
            <div className="flex h-6 items-center justify-between px-2">
              <span className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink-secondary">
                <span>Projects</span>
                {regularProjects.length > 0 && (
                  <span className="tabular-nums text-ink-muted">
                    {filteredRegular.length}
                  </span>
                )}
              </span>
              <SimpleTooltip label="New project">
                <button
                  type="button"
                  onClick={() => setShowNewProject((v) => !v)}
                  aria-label="New project"
                  className="flex h-5 w-5 items-center justify-center rounded text-ink-muted hover:bg-hover hover:text-ink"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </SimpleTooltip>
            </div>

            {showNewProject && (
              <form
                onSubmit={(e) => void handleCreateProject(e)}
                className="mb-1.5 space-y-1.5 rounded-[8px] border border-[rgba(55,53,47,0.12)] bg-white p-2"
              >
                <input
                  type="text"
                  value={newProjectName}
                  onChange={(e) => setNewProjectName(e.target.value)}
                  placeholder="Project name…"
                  autoFocus
                  className="w-full rounded px-1.5 py-1 text-[13px] text-ink placeholder:text-ink-muted outline-none select-text"
                />
                <div className="flex justify-end gap-1">
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setShowNewProject(false)}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" variant="primary" size="xs">
                    Create
                  </Button>
                </div>
              </form>
            )}

            {q && !anyVisible && (
              <div className="rounded-[8px] border border-border bg-white px-3 py-4 text-center">
                <p className="text-[12px] text-ink-secondary">
                  No matching projects, posts, or notes.
                </p>
                <Button
                  variant="subtle"
                  size="xs"
                  onClick={() => setProjectsSearch("")}
                  className="mt-2"
                >
                  Clear
                </Button>
              </div>
            )}

            {!q && regularProjects.length === 0 && !showNewProject && (
              <p className="px-2 py-1.5 text-[11.5px] leading-snug text-ink-muted">
                Create a project to keep related posts and research together.
              </p>
            )}

            {filteredRegular.map(({ proj, itemCount, matchingItems }) => {
              const isRenaming = renamingProjectId === proj.id;
              const isCurrent = activeProjectId === proj.id;
              const menuKey = `proj:${proj.id}`;
              const menuOpen = openMenuKey === menuKey;

              return (
                <div
                  key={proj.id}
                  className={cn(
                    "group/proj relative flex h-8 items-center justify-between gap-1 rounded-[6px] px-2 transition-colors",
                    isCurrent
                      ? "bg-active font-medium text-ink"
                      : "hover:bg-[rgba(55,53,47,0.055)]",
                  )}
                >
                  {isRenaming ? (
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <Folder className="h-[15px] w-[15px] shrink-0 text-ink-secondary" />
                      <input
                        type="text"
                        value={renameProjectValue}
                        onChange={(e) => setRenameProjectValue(e.target.value)}
                        onBlur={() => void commitRenameProject(proj)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void commitRenameProject(proj);
                          } else if (e.key === "Escape") {
                            setRenamingProjectId(null);
                          }
                        }}
                        autoFocus
                        className="min-w-0 flex-1 rounded bg-white px-1.5 py-0.5 text-[13px] font-medium text-ink ring-1 ring-accent outline-none select-text"
                      />
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => onEnterProject(proj.id)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <Folder
                          className={cn(
                            "h-[15px] w-[15px] shrink-0",
                            isCurrent ? "text-ink" : "text-ink-secondary",
                          )}
                        />
                        <span className="truncate text-[13px] font-medium text-ink">
                          {proj.name}
                        </span>
                      </button>

                      <div className="flex shrink-0 items-center gap-0.5">
                        {!menuOpen &&
                          (q && matchingItems > 0 ? (
                            <span className="pr-0.5 text-[10.5px] tabular-nums text-ink-muted group-hover/proj:hidden">
                              {matchingItems} match
                              {matchingItems === 1 ? "" : "es"}
                            </span>
                          ) : itemCount > 0 ? (
                            <span className="pr-0.5 text-[10.5px] tabular-nums text-ink-muted group-hover/proj:hidden">
                              {itemCount}
                            </span>
                          ) : null)}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmProjectDeleteId(null);
                            setOpenMenuKey((cur) =>
                              cur === menuKey ? null : menuKey,
                            );
                          }}
                          title="Project actions"
                          className={cn(
                            "h-5 w-5 items-center justify-center rounded text-ink-muted hover:bg-active hover:text-ink",
                            menuOpen
                              ? "flex bg-active text-ink"
                              : "hidden group-hover/proj:flex",
                          )}
                        >
                          <MoreHorizontal className="h-3.5 w-3.5" />
                        </button>
                        {!menuOpen && (
                          <ChevronRight className="hidden h-3.5 w-3.5 text-ink-muted group-hover/proj:block" />
                        )}
                      </div>

                      {menuOpen && (
                        <div
                          ref={menuRef}
                          onClick={(e) => e.stopPropagation()}
                          className="notion-popover absolute right-0 top-8 z-40 w-56 rounded-[10px] p-1.5"
                        >
                          {confirmProjectDeleteId === proj.id ? (
                            renderProjectDeleteConfirm(proj)
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenMenuKey(null);
                                  setRenamingProjectId(proj.id);
                                  setRenameProjectValue(proj.name);
                                }}
                                className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-ink hover:bg-hover"
                              >
                                <Pencil className="h-3.5 w-3.5 text-ink-secondary" />
                                <span>Rename</span>
                              </button>
                              <div className="my-1 border-t border-[rgba(55,53,47,0.08)]" />
                              <button
                                type="button"
                                onClick={() => setConfirmProjectDeleteId(proj.id)}
                                className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-danger hover:bg-danger-bg"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>Delete project</span>
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </section>
        </div>

        {/* Pinned bottom footer: Settings */}
        <div className="mt-auto shrink-0 border-t border-[rgba(55,53,47,0.08)] p-2.5">
          <button
            type="button"
            onClick={() => onOpenSettings("providers")}
            className="flex h-7 w-full items-center justify-between gap-2 rounded-[6px] px-2 text-left text-[13px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
          >
            <span className="flex min-w-0 items-center gap-2">
              <Settings className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
              <span className="truncate">Settings</span>
              {!hasProviderKey && (
                <span
                  title="Add a model API key in Settings"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning-dot"
                />
              )}
            </span>
            <span className="shrink-0 font-mono text-[10.5px] font-normal text-ink-muted">
              ⌘,
            </span>
          </button>
        </div>
      </aside>
    );
  }

  // =========================================================================
  // LEVEL 2: Active Project View (Flat Research + Posts, room for Chats)
  // =========================================================================
  const activeProject =
    projects.find((p) => p.id === sidebarMode.projectId) ??
    projects.find(isDefaultProject) ??
    projects[0];

  if (!activeProject) return null;

  const isInbox = isDefaultProject(activeProject);
  const projectBundle = projectBundles[activeProject.id];
  const allNotes = projectBundle?.researchNotes ?? [];
  const allProjectPosts = posts.filter((p) => p.projectId === activeProject.id);

  const q = projectSearch.trim().toLowerCase();
  const visibleNotes = allNotes.filter((n) =>
    q ? n.title.toLowerCase().includes(q) : true,
  );
  const visiblePosts = allProjectPosts.filter((p) => {
    if (postFilter !== "all" && p.postType !== postFilter) return false;
    if (q && !p.title.toLowerCase().includes(q)) return false;
    return true;
  });

  const handleCreatePostSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onCreatePost(newPostTitle.trim() || "Untitled", newPostType, activeProject.id);
    setNewPostTitle("");
    setNewPostType("long-form");
    setShowNewPost(false);
    setPostsOpen(true);
  };

  const handleCreateNoteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newNoteTitle.trim() || "Untitled note";
    setNewNoteTitle("");
    setShowNewNote(false);
    setResearchOpen(true);
    await onCreateResearchNote(activeProject.id, title);
  };

  const moveTargets = projects.filter((p) => p.id !== activeProject.id);
  const headerMenuKey = `header:${activeProject.id}`;
  const headerMenuOpen = openMenuKey === headerMenuKey;

  return (
    <aside className="group/sidebar flex h-screen w-[256px] shrink-0 flex-col border-r border-border bg-surface-sidebar text-ink select-none">
      {/* Window titlebar strip — clean drag area clear of macOS traffic lights */}
      <div className="anvil-drag flex h-11 shrink-0 items-center justify-end pr-2.5">
        <SimpleTooltip label="Close sidebar" shortcut="⌘\">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Close sidebar"
            onClick={onCollapse}
            className="anvil-no-drag opacity-70 transition-opacity group-hover/sidebar:opacity-100"
          >
            <ChevronsLeft className="h-4 w-4" />
          </Button>
        </SimpleTooltip>
      </div>

      {/* Active Project Header with ← paired cleanly on the left */}
      <div className="relative flex h-8 items-center justify-between gap-1 px-2.5 pb-1">
        {renamingProjectId === activeProject.id ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 pl-1">
            <Folder className="h-4 w-4 shrink-0 text-ink-secondary" />
            <input
              type="text"
              value={renameProjectValue}
              onChange={(e) => setRenameProjectValue(e.target.value)}
              onBlur={() => void commitRenameProject(activeProject)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitRenameProject(activeProject);
                } else if (e.key === "Escape") {
                  setRenamingProjectId(null);
                }
              }}
              autoFocus
              className="min-w-0 flex-1 rounded bg-white px-1.5 py-0.5 text-[14px] font-semibold text-ink ring-1 ring-accent outline-none select-text"
            />
          </div>
        ) : (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-1">
              <SimpleTooltip label="Back to Projects">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Back to Projects"
                  onClick={onBackToProjects}
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                </Button>
              </SimpleTooltip>
              <div
                onDoubleClick={() => {
                  if (!isInbox) {
                    setRenamingProjectId(activeProject.id);
                    setRenameProjectValue(activeProject.name);
                  }
                }}
                className="flex min-w-0 flex-1 items-center gap-1.5 pl-0.5"
              >
                {isInbox ? (
                  <Inbox className="h-4 w-4 shrink-0 text-ink-secondary" />
                ) : (
                  <Folder className="h-4 w-4 shrink-0 text-ink-secondary" />
                )}
                <span className="truncate text-[14px] font-semibold tracking-[-0.01em] text-ink">
                  {activeProject.name}
                </span>
              </div>
            </div>

            {!isInbox && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmProjectDeleteId(null);
                    setOpenMenuKey((cur) =>
                      cur === headerMenuKey ? null : headerMenuKey,
                    );
                  }}
                  title="Project options"
                  className={cn(
                    "flex h-6 w-6 shrink-0 items-center justify-center rounded-[5px] text-ink-muted transition-colors hover:bg-hover hover:text-ink",
                    headerMenuOpen && "bg-active text-ink",
                  )}
                >
                  <MoreHorizontal className="h-4 w-4" />
                </button>

                {headerMenuOpen && (
                  <div
                    ref={menuRef}
                    className="notion-popover absolute right-2.5 top-8 z-40 w-56 rounded-[10px] p-1.5"
                  >
                    {confirmProjectDeleteId === activeProject.id ? (
                      renderProjectDeleteConfirm(activeProject)
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setOpenMenuKey(null);
                            setRenamingProjectId(activeProject.id);
                            setRenameProjectValue(activeProject.name);
                          }}
                          className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-ink hover:bg-hover"
                        >
                          <Pencil className="h-3.5 w-3.5 text-ink-secondary" />
                          <span>Rename</span>
                        </button>
                        <div className="my-1 border-t border-[rgba(55,53,47,0.08)]" />
                        <button
                          type="button"
                          onClick={() =>
                            setConfirmProjectDeleteId(activeProject.id)
                          }
                          className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-danger hover:bg-danger-bg"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>Delete project</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>

      {/* Scoped search inside active project */}
      <div className="px-2.5 pb-2.5 pt-1">
        <div className={SEARCH_BOX_CLASS}>
          <Search className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
          <input
            type="text"
            value={projectSearch}
            onChange={(e) => setProjectSearch(e.target.value)}
            placeholder={`Search in ${activeProject.name}…`}
            className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink placeholder:text-ink-muted outline-none select-text"
          />
          {projectSearch && (
            <button
              type="button"
              onClick={() => setProjectSearch("")}
              title="Clear search"
              className="text-ink-muted hover:text-ink"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Flat top-level categories (Research, Posts — ready for Chats sibling later) */}
      <div className="flex-1 space-y-4 overflow-y-auto px-2.5 pb-6">
        {/* Research section */}
        <section>
          <div className="flex h-6 items-center justify-between px-2">
            <button
              type="button"
              onClick={() => setResearchOpen((v) => !v)}
              className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink-secondary transition-colors hover:text-ink"
            >
              {researchOpen ? (
                <ChevronDown className="h-3 w-3 text-ink-muted" />
              ) : (
                <ChevronRight className="h-3 w-3 text-ink-muted" />
              )}
              <span>Research</span>
              {visibleNotes.length > 0 && (
                <span className="text-[10.5px] tabular-nums text-ink-muted">
                  {visibleNotes.length}
                </span>
              )}
            </button>
            <SimpleTooltip label="New research note">
              <button
                type="button"
                onClick={() => {
                  setResearchOpen(true);
                  setShowNewNote((v) => !v);
                  setNewNoteTitle("");
                }}
                aria-label="New research note"
                className="flex h-5 w-5 items-center justify-center rounded text-ink-muted hover:bg-hover hover:text-ink"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </SimpleTooltip>
          </div>

          {researchOpen && (
            <div className="mt-0.5 space-y-0.5">
              {showNewNote && (
                <form
                  onSubmit={(e) => void handleCreateNoteSubmit(e)}
                  className="mb-1.5 space-y-1.5 rounded-[8px] border border-[rgba(55,53,47,0.12)] bg-white p-2"
                >
                  <input
                    type="text"
                    value={newNoteTitle}
                    onChange={(e) => setNewNoteTitle(e.target.value)}
                    placeholder="Note title…"
                    autoFocus
                    className="w-full rounded px-1.5 py-1 text-[12.5px] text-ink placeholder:text-ink-muted outline-none select-text"
                  />
                  <div className="flex justify-end gap-1">
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setShowNewNote(false)}
                    >
                      Cancel
                    </Button>
                    <Button type="submit" variant="primary" size="xs">
                      Create
                    </Button>
                  </div>
                </form>
              )}

              {visibleNotes.length === 0 && !showNewNote && (
                <p className="px-2 py-1 text-[11.5px] text-ink-muted">
                  {q ? "No matching notes." : "No research notes yet."}
                </p>
              )}

              {visibleNotes.map((note) => {
                const isActive =
                  activeView.kind === "research" &&
                  activeView.projectId === activeProject.id &&
                  activeView.noteId === note.id;
                const isRenaming = renamingNoteId === note.id;
                const delKey = `note:${note.id}`;

                if (isRenaming) {
                  return (
                    <div
                      key={note.id}
                      className="flex h-7 items-center gap-2 rounded-[6px] px-2"
                    >
                      <BookOpen className="h-[13.5px] w-[13.5px] shrink-0 text-ink-muted" />
                      <input
                        type="text"
                        value={renameNoteValue}
                        onChange={(e) => setRenameNoteValue(e.target.value)}
                        onBlur={() =>
                          void commitRenameNote(
                            activeProject.id,
                            note.id,
                            note.title,
                          )
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void commitRenameNote(
                              activeProject.id,
                              note.id,
                              note.title,
                            );
                          } else if (e.key === "Escape") {
                            setRenamingNoteId(null);
                          }
                        }}
                        autoFocus
                        className="min-w-0 flex-1 rounded bg-white px-1.5 py-0.5 text-[13px] text-ink ring-1 ring-accent outline-none select-text"
                      />
                    </div>
                  );
                }

                return (
                  <div
                    key={note.id}
                    className={cn(
                      "group/note flex h-7 items-center justify-between gap-1 rounded-[6px] px-2 transition-colors",
                      isActive
                        ? "bg-active font-medium text-ink"
                        : "text-[#57544d] hover:bg-[rgba(55,53,47,0.055)]",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        onSelectResearchNote(activeProject.id, note.id)
                      }
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        setRenamingNoteId(note.id);
                        setRenameNoteValue(note.title);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <BookOpen
                        className={cn(
                          "h-[13.5px] w-[13.5px] shrink-0",
                          isActive ? "text-ink" : "text-ink-muted",
                        )}
                      />
                      <span className="truncate text-[13px]">
                        {note.title || "Untitled note"}
                      </span>
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5">
                      {confirmInlineDeleteKey === delKey ? (
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmInlineDeleteKey(null);
                            void onDeleteResearchNote(activeProject.id, note.id);
                          }}
                          onBlur={() => setConfirmInlineDeleteKey(null)}
                          className="rounded bg-danger-solid px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-[#b83b37]"
                        >
                          Delete?
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setRenamingNoteId(note.id);
                              setRenameNoteValue(note.title);
                            }}
                            title="Rename note"
                            className="hidden h-5 w-5 items-center justify-center rounded text-ink-muted hover:bg-active hover:text-ink group-hover/note:flex"
                          >
                            <Pencil className="h-2.5 w-2.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmInlineDeleteKey(delKey)}
                            title="Delete note"
                            className="hidden h-5 w-5 items-center justify-center rounded text-ink-muted hover:bg-active hover:text-danger-solid group-hover/note:flex"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Posts section */}
        <section>
          <div className="flex h-6 items-center justify-between px-2">
            <button
              type="button"
              onClick={() => setPostsOpen((v) => !v)}
              className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink-secondary transition-colors hover:text-ink"
            >
              {postsOpen ? (
                <ChevronDown className="h-3 w-3 text-ink-muted" />
              ) : (
                <ChevronRight className="h-3 w-3 text-ink-muted" />
              )}
              <span>Posts</span>
              {visiblePosts.length > 0 && (
                <span className="text-[10.5px] tabular-nums text-ink-muted">
                  {visiblePosts.length}
                </span>
              )}
            </button>
            <SimpleTooltip label="New post">
              <button
                type="button"
                onClick={() => {
                  setPostsOpen(true);
                  setShowNewPost((v) => !v);
                  setNewPostTitle("");
                  setNewPostType("long-form");
                }}
                aria-label="New post"
                className="flex h-5 w-5 items-center justify-center rounded text-ink-muted hover:bg-hover hover:text-ink"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </SimpleTooltip>
          </div>

          {postsOpen && (
            <div className="mt-1 space-y-1">
              {allProjectPosts.length > 0 && (
                <div className="flex items-center gap-0.5 rounded-[6px] bg-[rgba(55,53,47,0.045)] p-0.5">
                  {(["all", "long-form", "short-form"] as const).map((item) => (
                    <button
                      key={item}
                      type="button"
                      onClick={() => setPostFilter(item)}
                      className={cn(
                        "flex-1 rounded-[4px] py-0.5 text-[11px] font-medium transition-colors",
                        postFilter === item
                          ? "bg-white text-ink shadow-[0_1px_1px_rgba(15,15,15,0.06)]"
                          : "text-ink-secondary hover:text-ink",
                      )}
                    >
                      {item === "all"
                        ? "All"
                        : item === "long-form"
                          ? "Long"
                          : "Short"}
                    </button>
                  ))}
                </div>
              )}

              {showNewPost && (
                <form
                  onSubmit={handleCreatePostSubmit}
                  className="mb-1 space-y-1.5 rounded-[8px] border border-[rgba(55,53,47,0.12)] bg-white p-2"
                >
                  <input
                    type="text"
                    value={newPostTitle}
                    onChange={(e) => setNewPostTitle(e.target.value)}
                    placeholder="Untitled…"
                    autoFocus
                    className="w-full rounded px-1.5 py-1 text-[13px] text-ink placeholder:text-ink-muted outline-none select-text"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <select
                      value={newPostType}
                      onChange={(e) =>
                        setNewPostType(e.target.value as PostType)
                      }
                      className="rounded border border-[rgba(55,53,47,0.14)] bg-surface-sidebar px-1.5 py-0.5 text-[11px] text-ink outline-none"
                    >
                      <option value="long-form">Long-form</option>
                      <option value="short-form">Short-form</option>
                    </select>
                    <div className="flex items-center gap-1">
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => setShowNewPost(false)}
                      >
                        Cancel
                      </Button>
                      <Button type="submit" variant="primary" size="xs">
                        Create
                      </Button>
                    </div>
                  </div>
                </form>
              )}

              <div className="space-y-0.5">
                {visiblePosts.length === 0 && !showNewPost && (
                  <p className="px-2 py-1 text-[11.5px] text-ink-muted">
                    {q || postFilter !== "all"
                      ? "No matching posts."
                      : "No posts yet."}
                  </p>
                )}

                {visiblePosts.map((post) => {
                  const isActive =
                    activeView.kind === "post" && activeView.postId === post.id;
                  const menuKey = `post:${post.id}`;
                  const menuOpen = openMenuKey === menuKey;
                  const delKey = `post:${post.id}`;
                  const hasMenu = moveTargets.length > 0 || posts.length > 1;

                  return (
                    <div
                      key={post.id}
                      className={cn(
                        "group/post relative flex h-7 items-center justify-between gap-1 rounded-[6px] px-2 transition-colors",
                        isActive
                          ? "bg-active font-medium text-ink"
                          : "text-[#57544d] hover:bg-[rgba(55,53,47,0.055)]",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectPost(post.id)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <FileText
                          className={cn(
                            "h-[13.5px] w-[13.5px] shrink-0",
                            isActive ? "text-ink" : "text-ink-muted",
                          )}
                        />
                        <span className="truncate text-[13px]">
                          {post.title || "Untitled"}
                        </span>
                      </button>

                      <div className="flex shrink-0 items-center gap-0.5">
                        {!menuOpen && (
                          <span
                            className={cn(
                              "rounded px-1 text-[9.5px] text-ink-muted",
                              hasMenu && "group-hover/post:hidden",
                            )}
                          >
                            {post.postType === "long-form" ? "L" : "S"}
                          </span>
                        )}
                        {hasMenu && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setMoveSubmenuOpen(false);
                              setConfirmInlineDeleteKey(null);
                              setOpenMenuKey((cur) =>
                                cur === menuKey ? null : menuKey,
                              );
                            }}
                            title="Post actions"
                            className={cn(
                              "h-5 w-5 items-center justify-center rounded text-ink-muted hover:bg-active hover:text-ink",
                              menuOpen
                                ? "flex bg-active text-ink"
                                : "hidden group-hover/post:flex",
                            )}
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>

                      {menuOpen && (
                        <div
                          ref={menuRef}
                          onClick={(e) => e.stopPropagation()}
                          className="notion-popover absolute right-0 top-7 z-40 w-52 rounded-[10px] p-1.5"
                        >
                          {moveTargets.length > 0 && (
                            <>
                              <button
                                type="button"
                                onClick={() => setMoveSubmenuOpen((v) => !v)}
                                className="flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-ink hover:bg-hover"
                              >
                                <span className="flex items-center gap-2">
                                  <FolderInput className="h-3.5 w-3.5 text-ink-secondary" />
                                  <span>Move to project…</span>
                                </span>
                                <ChevronRight
                                  className={cn(
                                    "h-3 w-3 text-ink-muted transition-transform",
                                    moveSubmenuOpen && "rotate-90",
                                  )}
                                />
                              </button>

                              {moveSubmenuOpen && (
                                <div className="my-1 max-h-40 space-y-0.5 overflow-y-auto border-y border-[rgba(55,53,47,0.08)] py-1">
                                  {moveTargets.map((target) => {
                                    const targetInbox = isDefaultProject(target);
                                    return (
                                      <button
                                        key={target.id}
                                        type="button"
                                        onClick={() => {
                                          setOpenMenuKey(null);
                                          setMoveSubmenuOpen(false);
                                          void onMovePostToProject(
                                            post.id,
                                            target.id,
                                          );
                                        }}
                                        className="flex w-full items-center gap-2 rounded-[6px] py-1.5 pl-4 pr-2 text-left text-[12px] text-ink hover:bg-hover"
                                      >
                                        {targetInbox ? (
                                          <Inbox className="h-3 w-3 shrink-0 text-ink-muted" />
                                        ) : (
                                          <Folder className="h-3 w-3 shrink-0 text-ink-muted" />
                                        )}
                                        <span className="truncate">
                                          {target.name}
                                        </span>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </>
                          )}

                          {posts.length > 1 &&
                            (confirmInlineDeleteKey === delKey ? (
                              <div className="flex items-center justify-between gap-2 px-2 py-1.5">
                                <span className="text-[11.5px] text-[#8d2c28]">
                                  Delete post?
                                </span>
                                <div className="flex gap-1">
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    onClick={() =>
                                      setConfirmInlineDeleteKey(null)
                                    }
                                  >
                                    No
                                  </Button>
                                  <Button
                                    variant="danger"
                                    size="xs"
                                    onClick={() => {
                                      setOpenMenuKey(null);
                                      setConfirmInlineDeleteKey(null);
                                      onDeletePost(post.id);
                                    }}
                                  >
                                    Delete
                                  </Button>
                                </div>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmInlineDeleteKey(delKey)}
                                className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-danger hover:bg-danger-bg"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>Delete post</span>
                              </button>
                            ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {/* Contextual Outline section */}
        {activeView.kind !== "empty-project" && headings.length > 0 && (
          <section>
            <button
              type="button"
              onClick={() => setOutlineOpen((v) => !v)}
              className="flex h-6 w-full items-center gap-1.5 px-2 text-[11.5px] font-medium text-ink-secondary transition-colors hover:text-ink"
            >
              {outlineOpen ? (
                <ChevronDown className="h-3 w-3 text-ink-muted" />
              ) : (
                <ChevronRight className="h-3 w-3 text-ink-muted" />
              )}
              <span>Outline</span>
              <span className="text-[10.5px] tabular-nums text-ink-muted">
                {headings.length}
              </span>
            </button>

            {outlineOpen && (
              <div className="mt-0.5 space-y-0.5">
                {headings.map((h) => (
                  <button
                    key={`${h.pos}-${h.text}`}
                    type="button"
                    onClick={() => onJumpToHeading(h.pos)}
                    style={{ paddingLeft: `${12 + (h.level - 1) * 12}px` }}
                    className="block h-6 w-full truncate rounded-[5px] pr-2 text-left text-[12.5px] text-ink-secondary transition-colors hover:bg-[rgba(55,53,47,0.055)] hover:text-ink"
                  >
                    {h.text}
                  </button>
                ))}
              </div>
            )}
          </section>
        )}
      </div>

      {/* Pinned bottom footer: Settings */}
      <div className="mt-auto shrink-0 border-t border-[rgba(55,53,47,0.08)] p-2.5">
        <button
          type="button"
          onClick={() => onOpenSettings("providers")}
          className="flex h-7 w-full items-center justify-between gap-2 rounded-[6px] px-2 text-left text-[13px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Settings className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
            <span className="truncate">Settings</span>
            {!hasProviderKey && (
              <span
                title="Add a model API key in Settings"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning-dot"
              />
            )}
          </span>
          <span className="shrink-0 font-mono text-[10.5px] font-normal text-ink-muted">
            ⌘,
          </span>
        </button>
      </div>
    </aside>
  );
}
