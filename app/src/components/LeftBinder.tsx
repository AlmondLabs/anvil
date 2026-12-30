import { useEffect, useState } from "react";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  ChevronsLeft,
  FileText,
  Folder,
  FolderOpen,
  Layers,
  Pencil,
  Plus,
  Search,
  Settings,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import type {
  OutlineHeading,
  PostMeta,
  PostType,
  ProjectBundle,
  ProjectMeta,
} from "../../../shared/types.ts";
import { cn } from "../lib/utils.ts";
import type { SettingsSection } from "./SettingsModal.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select.tsx";
import { SimpleTooltip } from "./ui/tooltip.tsx";

export type WorkspaceView =
  | { kind: "post"; postId: string }
  | { kind: "research"; projectId: string; noteId: string }
  | { kind: "project-context"; projectId: string };

interface LeftBinderProps {
  projects: ProjectMeta[];
  projectBundles: Record<string, ProjectBundle>;
  posts: PostMeta[];
  activeView: WorkspaceView;
  headings: OutlineHeading[];
  hasProviderKey: boolean;
  macDesktop: boolean;
  onCollapse: () => void;
  onSelectPost: (postId: string) => void;
  onCreatePost: (title: string, postType: PostType, projectId?: string) => void;
  onDeletePost: (postId: string) => void;
  onCreateProject: (name: string) => Promise<void>;
  onRenameProject: (projectId: string, name: string) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onSelectProjectContext: (projectId: string) => void;
  onSelectResearchNote: (projectId: string, noteId: string) => void;
  onCreateResearchNote: (projectId: string, title: string) => Promise<void>;
  onJumpToHeading: (pos: number) => void;
  onOpenSettings: (section?: SettingsSection) => void;
}

type PendingDelete =
  | { kind: "post"; id: string; name: string }
  | { kind: "project"; id: string; name: string };

export function LeftBinder({
  projects,
  projectBundles,
  posts,
  activeView,
  headings,
  hasProviderKey,
  macDesktop,
  onCollapse,
  onSelectPost,
  onCreatePost,
  onDeletePost,
  onCreateProject,
  onRenameProject,
  onDeleteProject,
  onSelectProjectContext,
  onSelectResearchNote,
  onCreateResearchNote,
  onJumpToHeading,
  onOpenSettings,
}: LeftBinderProps) {
  const [filter, setFilter] = useState<"all" | PostType>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newType, setNewType] = useState<PostType>("long-form");
  const [showNew, setShowNew] = useState(false);

  const [showNewProject, setShowNewProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(
    () => new Set(),
  );

  // Inline new-draft form per project
  const [newPostProjectId, setNewPostProjectId] = useState<string | null>(null);
  const [newProjPostTitle, setNewProjPostTitle] = useState("");
  const [newProjPostType, setNewProjPostType] = useState<PostType>("long-form");

  // Inline project rename
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  // Collapsible Notion sections
  const [projectsOpen, setProjectsOpen] = useState(true);
  const [draftsOpen, setDraftsOpen] = useState(true);
  const [outlineOpen, setOutlineOpen] = useState(false);

  // Controlled AlertDialog for destructive deletes
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const ungroupedPosts = posts.filter((p) => {
    if (p.projectId) return false;
    if (filter !== "all" && p.postType !== filter) return false;
    if (normalizedQuery && !p.title.toLowerCase().includes(normalizedQuery)) {
      return false;
    }
    return true;
  });

  // Auto-expand project containing the active view
  useEffect(() => {
    let targetProjId: string | undefined;
    if (activeView.kind === "research" || activeView.kind === "project-context") {
      targetProjId = activeView.projectId;
    } else {
      targetProjId = posts.find((p) => p.id === activeView.postId)?.projectId;
    }
    if (!targetProjId) return;
    setExpandedProjects((prev) => {
      if (prev.has(targetProjId!)) return prev;
      const next = new Set(prev);
      next.add(targetProjId!);
      return next;
    });
  }, [activeView, posts]);

  const setProjectExpanded = (id: string, open: boolean) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    onCreatePost(newTitle.trim() || "Untitled", newType);
    setNewTitle("");
    setShowNew(false);
    setDraftsOpen(true);
  };

  const handleCreateInProject = (e: React.FormEvent, projectId: string) => {
    e.preventDefault();
    onCreatePost(
      newProjPostTitle.trim() || "Untitled",
      newProjPostType,
      projectId,
    );
    setNewProjPostTitle("");
    setNewProjPostType("long-form");
    setNewPostProjectId(null);
    setProjectExpanded(projectId, true);
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newProjectName.trim();
    if (!name) return;
    await onCreateProject(name);
    setNewProjectName("");
    setShowNewProject(false);
    setProjectsOpen(true);
  };

  const startRenameProject = (proj: ProjectMeta) => {
    setRenamingProjectId(proj.id);
    setRenameValue(proj.name);
  };

  const commitRenameProject = async (proj: ProjectMeta) => {
    const trimmed = renameValue.trim();
    setRenamingProjectId(null);
    if (trimmed && trimmed !== proj.name) {
      await onRenameProject(proj.id, trimmed);
    }
  };

  const confirmPendingDelete = () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setPendingDelete(null);
    if (target.kind === "post") {
      onDeletePost(target.id);
    } else {
      void onDeleteProject(target.id);
    }
  };

  const renderPostRow = (post: PostMeta, indented = false) => {
    const isActive =
      activeView.kind === "post" && activeView.postId === post.id;
    return (
      <div
        key={post.id}
        className={cn(
          "group flex h-7 items-center justify-between gap-1 rounded-[6px] pr-1.5 transition-colors",
          indented ? "pl-6" : "pl-2",
          isActive
            ? "bg-active font-medium text-ink"
            : "text-[#57544d] hover:bg-[rgba(55,53,47,0.055)]",
        )}
      >
        <button
          type="button"
          onClick={() => onSelectPost(post.id)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/30 rounded-[4px]"
        >
          <FileText
            className={cn(
              "h-[13.5px] w-[13.5px] shrink-0",
              isActive ? "text-ink" : "text-ink-muted",
            )}
          />
          <span className="truncate text-[13px]">{post.title || "Untitled"}</span>
        </button>
        <div className="flex shrink-0 items-center gap-0.5">
          <span
            className={cn(
              "rounded px-1 text-[9.5px] text-ink-muted",
              posts.length > 1 && "group-hover:hidden",
            )}
          >
            {post.postType === "long-form" ? "L" : "S"}
          </span>
          {posts.length > 1 && (
            <SimpleTooltip label="Delete draft" side="right">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`Delete ${post.title || "Untitled"}`}
                onClick={() =>
                  setPendingDelete({
                    kind: "post",
                    id: post.id,
                    name: post.title || "Untitled",
                  })
                }
                className="hidden text-ink-muted hover:bg-active hover:text-danger-solid group-hover:flex"
              >
                <Trash2 className="h-3 w-3" />
              </Button>
            </SimpleTooltip>
          )}
        </div>
      </div>
    );
  };

  return (
    <aside className="group/sidebar flex h-screen w-[256px] shrink-0 select-none flex-col border-r border-border bg-surface-sidebar text-ink">
      {/* Top workspace switcher strip */}
      <div
        className={cn(
          "anvil-drag flex h-11 shrink-0 items-center justify-between px-2.5",
          macDesktop && "pl-[76px]",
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

        <div className="anvil-no-drag flex items-center gap-0.5">
          <SimpleTooltip label="New draft">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="New draft"
              onClick={() => {
                setDraftsOpen(true);
                setShowNew((v) => !v);
              }}
            >
              <SquarePen className="h-[15px] w-[15px]" />
            </Button>
          </SimpleTooltip>
          <SimpleTooltip label="Close sidebar" shortcut="⌘\">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close sidebar"
              onClick={onCollapse}
              className="opacity-70 transition-all group-hover/sidebar:opacity-100"
            >
              <ChevronsLeft className="h-4 w-4" />
            </Button>
          </SimpleTooltip>
        </div>
      </div>

      {/* Search row */}
      <div className="px-2 pb-2">
        <div className="flex h-7 items-center gap-2 rounded-[6px] px-2 text-[13px] text-ink-secondary transition-colors focus-within:bg-hover hover:bg-hover">
          <Search className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search drafts & notes…"
            className="min-w-0 flex-1 select-text bg-transparent text-[13px] text-ink placeholder:text-ink-muted outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              aria-label="Clear search"
              className="text-ink-muted hover:text-ink"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Notion navigation sections */}
      <div className="flex-1 space-y-3 overflow-y-auto px-2 pb-6">
        {/* Projects (1-level folders) */}
        <Collapsible open={projectsOpen} onOpenChange={setProjectsOpen}>
          <div className="flex h-6 items-center justify-between px-1.5">
            <CollapsibleTrigger className="flex items-center gap-1 rounded text-[11.5px] font-medium text-ink-secondary outline-none transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/30">
              {projectsOpen ? (
                <ChevronDown className="h-3 w-3 text-ink-muted" />
              ) : (
                <ChevronRight className="h-3 w-3 text-ink-muted" />
              )}
              <span>Projects</span>
              {projects.length > 0 && (
                <span className="ml-0.5 text-[10.5px] tabular-nums text-ink-muted">
                  {projects.length}
                </span>
              )}
            </CollapsibleTrigger>
            <SimpleTooltip label="New project" side="right">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="New project"
                onClick={() => {
                  setProjectsOpen(true);
                  setShowNewProject((v) => !v);
                }}
                className="text-ink-muted"
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            </SimpleTooltip>
          </div>

          <CollapsibleContent className="mt-0.5 space-y-0.5">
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
                  className="w-full select-text rounded px-1.5 py-1 text-[13px] text-ink placeholder:text-ink-muted outline-none"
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

            {projects.length === 0 && !showNewProject && (
              <p className="px-2.5 py-1 text-[11.5px] text-ink-muted">
                Group related drafts &amp; shared research.
              </p>
            )}

            {projects.map((proj) => {
              const isRenaming = renamingProjectId === proj.id;
              const bundle = projectBundles[proj.id];
              const projPosts = posts.filter((p) => {
                if (p.projectId !== proj.id) return false;
                if (filter !== "all" && p.postType !== filter) return false;
                if (
                  normalizedQuery &&
                  !p.title.toLowerCase().includes(normalizedQuery)
                ) {
                  return false;
                }
                return true;
              });
              const notes = (bundle?.researchNotes ?? []).filter((n) =>
                normalizedQuery
                  ? n.title.toLowerCase().includes(normalizedQuery)
                  : true,
              );
              const hasSearchMatch =
                Boolean(normalizedQuery) &&
                (projPosts.length > 0 || notes.length > 0);
              const isExpanded = expandedProjects.has(proj.id) || hasSearchMatch;
              const isCtxActive =
                activeView.kind === "project-context" &&
                activeView.projectId === proj.id;

              return (
                <Collapsible
                  key={proj.id}
                  open={isExpanded}
                  onOpenChange={(open) => setProjectExpanded(proj.id, open)}
                  className="space-y-0.5"
                >
                  <div className="group/proj flex h-7 items-center justify-between gap-1 rounded-[6px] px-1.5 hover:bg-[rgba(55,53,47,0.055)]">
                    {isRenaming ? (
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <FolderOpen className="h-[14px] w-[14px] shrink-0 text-ink-secondary" />
                        <input
                          type="text"
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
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
                          className="min-w-0 flex-1 select-text rounded bg-white px-1.5 py-0.5 text-[13px] font-medium text-ink ring-1 ring-accent outline-none"
                        />
                      </div>
                    ) : (
                      <>
                        <CollapsibleTrigger
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            startRenameProject(proj);
                          }}
                          title="Double-click to rename"
                          className="flex min-w-0 flex-1 items-center gap-1.5 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/30"
                        >
                          {isExpanded ? (
                            <ChevronDown className="h-3 w-3 shrink-0 text-ink-muted" />
                          ) : (
                            <ChevronRight className="h-3 w-3 shrink-0 text-ink-muted" />
                          )}
                          {isExpanded ? (
                            <FolderOpen className="h-[14px] w-[14px] shrink-0 text-ink-secondary" />
                          ) : (
                            <Folder className="h-[14px] w-[14px] shrink-0 text-ink-secondary" />
                          )}
                          <span className="truncate text-[13px] font-medium text-ink">
                            {proj.name}
                          </span>
                        </CollapsibleTrigger>
                        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/proj:opacity-100 focus-within:opacity-100">
                          <SimpleTooltip label="New draft in project">
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label="New draft in project"
                              onClick={() => {
                                setProjectExpanded(proj.id, true);
                                setNewPostProjectId((cur) =>
                                  cur === proj.id ? null : proj.id,
                                );
                                setNewProjPostTitle("");
                                setNewProjPostType("long-form");
                              }}
                              className="text-ink-muted hover:bg-active"
                            >
                              <Plus className="h-3 w-3" />
                            </Button>
                          </SimpleTooltip>
                          <SimpleTooltip label="Rename project">
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label="Rename project"
                              onClick={() => startRenameProject(proj)}
                              className="text-ink-muted hover:bg-active"
                            >
                              <Pencil className="h-2.5 w-2.5" />
                            </Button>
                          </SimpleTooltip>
                          <SimpleTooltip label="Delete project (keeps drafts)">
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`Delete project ${proj.name}`}
                              onClick={() =>
                                setPendingDelete({
                                  kind: "project",
                                  id: proj.id,
                                  name: proj.name,
                                })
                              }
                              className="text-ink-muted hover:bg-active hover:text-danger-solid"
                            >
                              <Trash2 className="h-3 w-3" />
                            </Button>
                          </SimpleTooltip>
                        </div>
                      </>
                    )}
                  </div>

                  <CollapsibleContent className="space-y-0.5">
                    {/* Shared project context pack */}
                    <button
                      type="button"
                      onClick={() => onSelectProjectContext(proj.id)}
                      className={cn(
                        "flex h-6 w-full items-center gap-2 rounded-[5px] pl-6 pr-2 text-left text-[12px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent/30",
                        isCtxActive
                          ? "bg-active font-medium text-ink"
                          : "text-ink-secondary hover:bg-[rgba(55,53,47,0.055)] hover:text-ink",
                      )}
                    >
                      <Layers className="h-3 w-3 shrink-0 text-ai" />
                      <span className="truncate">Context Pack</span>
                    </button>

                    {/* Inline new-draft form inside project */}
                    {newPostProjectId === proj.id && (
                      <form
                        onSubmit={(e) => handleCreateInProject(e, proj.id)}
                        className="my-1 ml-5 space-y-1.5 rounded-[8px] border border-[rgba(55,53,47,0.12)] bg-white p-2"
                      >
                        <input
                          type="text"
                          value={newProjPostTitle}
                          onChange={(e) => setNewProjPostTitle(e.target.value)}
                          placeholder="Untitled…"
                          autoFocus
                          className="w-full select-text rounded px-1.5 py-1 text-[12.5px] text-ink placeholder:text-ink-muted outline-none"
                        />
                        <div className="flex items-center justify-between gap-2">
                          <Select
                            value={newProjPostType}
                            onValueChange={(v) =>
                              setNewProjPostType(v as PostType)
                            }
                          >
                            <SelectTrigger
                              size="xs"
                              aria-label="Draft type"
                              className="bg-surface-sidebar"
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="long-form">Long-form</SelectItem>
                              <SelectItem value="short-form">Short-form</SelectItem>
                            </SelectContent>
                          </Select>
                          <div className="flex items-center gap-1">
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => setNewPostProjectId(null)}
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

                    {/* Drafts inside project */}
                    {projPosts.map((p) => renderPostRow(p, true))}

                    {/* Research notes sub-group */}
                    <div className="group/res flex h-5 items-center justify-between pl-6 pr-1.5 pt-1">
                      <span className="text-[10.5px] font-medium text-ink-muted">
                        Research
                      </span>
                      <SimpleTooltip label="Add research note" side="right">
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Add research note"
                          onClick={() =>
                            void onCreateResearchNote(
                              proj.id,
                              "New research note",
                            )
                          }
                          className="h-4 w-4 text-ink-muted hover:bg-active"
                        >
                          <Plus className="h-3 w-3" />
                        </Button>
                      </SimpleTooltip>
                    </div>

                    {notes.map((note) => {
                      const isNoteActive =
                        activeView.kind === "research" &&
                        activeView.projectId === proj.id &&
                        activeView.noteId === note.id;
                      return (
                        <button
                          key={note.id}
                          type="button"
                          onClick={() => onSelectResearchNote(proj.id, note.id)}
                          className={cn(
                            "flex h-6 w-full items-center gap-2 rounded-[5px] pl-6 pr-2 text-left text-[12px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent/30",
                            isNoteActive
                              ? "bg-active font-medium text-ink"
                              : "text-ink-secondary hover:bg-[rgba(55,53,47,0.055)] hover:text-ink",
                          )}
                        >
                          <BookOpen className="h-3 w-3 shrink-0 text-ink-muted" />
                          <span className="truncate">{note.title}</span>
                        </button>
                      );
                    })}
                  </CollapsibleContent>
                </Collapsible>
              );
            })}
          </CollapsibleContent>
        </Collapsible>

        {/* Drafts (ungrouped) */}
        <Collapsible open={draftsOpen} onOpenChange={setDraftsOpen}>
          <div className="flex h-6 items-center justify-between px-1.5">
            <CollapsibleTrigger className="flex items-center gap-1 rounded text-[11.5px] font-medium text-ink-secondary outline-none transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/30">
              {draftsOpen ? (
                <ChevronDown className="h-3 w-3 text-ink-muted" />
              ) : (
                <ChevronRight className="h-3 w-3 text-ink-muted" />
              )}
              <span>Drafts</span>
              <span className="ml-0.5 text-[10.5px] tabular-nums text-ink-muted">
                {ungroupedPosts.length}
              </span>
            </CollapsibleTrigger>
            <div className="flex items-center gap-0.5">
              {posts.length > 0 &&
                (["all", "long-form", "short-form"] as const).map((item) => (
                  <button
                    key={item}
                    type="button"
                    onClick={() => setFilter(item)}
                    className={cn(
                      "rounded px-1 py-0.5 text-[10px] transition-colors",
                      filter === item
                        ? "bg-[rgba(55,53,47,0.09)] font-medium text-ink"
                        : "text-ink-muted hover:bg-[rgba(55,53,47,0.05)] hover:text-ink-secondary",
                    )}
                  >
                    {item === "all"
                      ? "All"
                      : item === "long-form"
                        ? "Long"
                        : "Short"}
                  </button>
                ))}
              <SimpleTooltip label="Add draft" side="right">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Add draft"
                  onClick={() => {
                    setDraftsOpen(true);
                    setShowNew((v) => !v);
                  }}
                  className="ml-0.5 text-ink-muted"
                >
                  <Plus className="h-3.5 w-3.5" />
                </Button>
              </SimpleTooltip>
            </div>
          </div>

          <CollapsibleContent className="mt-0.5 space-y-0.5">
            {showNew && (
              <form
                onSubmit={handleCreate}
                className="mb-1.5 space-y-1.5 rounded-[8px] border border-[rgba(55,53,47,0.12)] bg-white p-2"
              >
                <input
                  type="text"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="Untitled…"
                  autoFocus
                  className="w-full select-text rounded px-1.5 py-1 text-[13px] text-ink placeholder:text-ink-muted outline-none"
                />
                <div className="flex items-center justify-between gap-2">
                  <Select
                    value={newType}
                    onValueChange={(v) => setNewType(v as PostType)}
                  >
                    <SelectTrigger
                      size="xs"
                      aria-label="Draft type"
                      className="bg-surface-sidebar"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="long-form">Long-form</SelectItem>
                      <SelectItem value="short-form">Short-form</SelectItem>
                    </SelectContent>
                  </Select>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setShowNew(false)}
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

            {ungroupedPosts.length === 0 && !showNew && (
              <p className="px-2.5 py-1 text-[11.5px] text-ink-muted">
                No ungrouped drafts.
              </p>
            )}
            {ungroupedPosts.map((post) => renderPostRow(post))}
          </CollapsibleContent>
        </Collapsible>

        {/* Contextual Outline section (only when editing a post with headings) */}
        {activeView.kind === "post" && headings.length > 0 && (
          <Collapsible open={outlineOpen} onOpenChange={setOutlineOpen}>
            <CollapsibleTrigger className="flex h-6 w-full items-center gap-1 rounded px-1.5 text-[11.5px] font-medium text-ink-secondary outline-none transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/30">
              {outlineOpen ? (
                <ChevronDown className="h-3 w-3 text-ink-muted" />
              ) : (
                <ChevronRight className="h-3 w-3 text-ink-muted" />
              )}
              <span>Outline</span>
              <span className="ml-0.5 text-[10.5px] tabular-nums text-ink-muted">
                {headings.length}
              </span>
            </CollapsibleTrigger>

            <CollapsibleContent className="mt-0.5 space-y-0.5">
              {headings.map((h) => (
                <button
                  key={`${h.pos}-${h.text}`}
                  type="button"
                  onClick={() => onJumpToHeading(h.pos)}
                  style={{ paddingLeft: `${10 + (h.level - 1) * 12}px` }}
                  className="block h-6 w-full truncate rounded-[5px] pr-2 text-left text-[12.5px] text-ink-secondary outline-none transition-colors hover:bg-[rgba(55,53,47,0.055)] hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/30"
                >
                  {h.text}
                </button>
              ))}
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>

      {/* Pinned bottom footer: Settings */}
      <div className="mt-auto shrink-0 border-t border-[rgba(55,53,47,0.08)] p-2">
        <button
          type="button"
          onClick={() => onOpenSettings("providers")}
          className="flex h-7 w-full items-center justify-between gap-2 rounded-[6px] px-2 text-left text-[13px] font-medium text-ink-secondary outline-none transition-colors hover:bg-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/30"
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

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingDelete?.kind === "project"
                ? `Delete project “${pendingDelete.name}”?`
                : `Delete draft “${pendingDelete?.name ?? ""}”?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete?.kind === "project"
                ? "The project and its research notes will be removed. Drafts inside this project will be kept in Drafts."
                : "This draft and its saved snapshots will be permanently deleted."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="danger" onClick={confirmPendingDelete}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}
