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
import type { SettingsSection } from "./SettingsModal.tsx";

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
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());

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

  // Two-step inline delete confirmation (keyed as `post:<id>` or `project:<id>`)
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);

  useEffect(() => {
    if (!confirmDeleteKey) return;
    const timer = setTimeout(() => setConfirmDeleteKey(null), 3000);
    return () => clearTimeout(timer);
  }, [confirmDeleteKey]);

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

  const toggleProject = (id: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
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
    onCreatePost(newProjPostTitle.trim() || "Untitled", newProjPostType, projectId);
    setNewProjPostTitle("");
    setNewProjPostType("long-form");
    setNewPostProjectId(null);
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      next.add(projectId);
      return next;
    });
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

  const renderPostRow = (post: PostMeta, indented = false) => {
    const isActive =
      activeView.kind === "post" && activeView.postId === post.id;
    return (
      <div
        key={post.id}
        className={`group flex h-7 items-center justify-between gap-1 rounded-[6px] pr-1.5 transition-colors ${
          indented ? "pl-6" : "pl-2"
        } ${
          isActive
            ? "bg-[rgba(55,53,47,0.08)] font-medium text-[#37352f]"
            : "text-[#57544d] hover:bg-[rgba(55,53,47,0.055)]"
        }`}
      >
        <button
          type="button"
          onClick={() => onSelectPost(post.id)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <FileText
            className={`h-[13.5px] w-[13.5px] shrink-0 ${
              isActive ? "text-[#37352f]" : "text-[#9b9a97]"
            }`}
          />
          <span className="truncate text-[13px]">{post.title || "Untitled"}</span>
        </button>
        <div className="flex shrink-0 items-center gap-0.5">
          <span
            className={`rounded px-1 text-[9.5px] text-[#9b9a97] ${
              posts.length > 1 ? "group-hover:hidden" : ""
            }`}
          >
            {post.postType === "long-form" ? "L" : "S"}
          </span>
          {posts.length > 1 &&
            (confirmDeleteKey === `post:${post.id}` ? (
              <button
                type="button"
                onClick={() => {
                  setConfirmDeleteKey(null);
                  onDeletePost(post.id);
                }}
                onBlur={() => setConfirmDeleteKey(null)}
                title="Click again to confirm delete"
                className="rounded bg-[#d44c47] px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-[#b83b37]"
              >
                Delete?
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDeleteKey(`post:${post.id}`)}
                title="Delete draft"
                className="hidden h-5 w-5 items-center justify-center rounded text-[#9b9a97] hover:bg-[rgba(55,53,47,0.08)] hover:text-[#d44c47] group-hover:flex"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            ))}
        </div>
      </div>
    );
  };

  return (
    <aside className="group/sidebar flex h-screen w-[256px] shrink-0 flex-col border-r border-[rgba(55,53,47,0.09)] bg-[#f8f8f7] text-[#37352f] select-none">
      {/* Top workspace switcher strip */}
      <div
        className={`anvil-drag flex h-11 shrink-0 items-center justify-between px-2.5 ${
          macDesktop ? "pl-[76px]" : ""
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-[#37352f] text-[11px] font-semibold text-white">
            A
          </span>
          <span className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-[#37352f]">
            Anvil
          </span>
        </div>

        <div className="anvil-no-drag flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => {
              setDraftsOpen(true);
              setShowNew((v) => !v);
            }}
            title="New draft"
            className="flex h-6 w-6 items-center justify-center rounded-[5px] text-[#6f6e69] transition-colors hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
          >
            <SquarePen className="h-[15px] w-[15px]" />
          </button>
          <button
            type="button"
            onClick={onCollapse}
            title="Close sidebar (⌘\)"
            className="flex h-6 w-6 items-center justify-center rounded-[5px] text-[#6f6e69] opacity-70 transition-all hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f] group-hover/sidebar:opacity-100"
          >
            <ChevronsLeft className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Search row */}
      <div className="px-2 pb-2">
        <div className="flex h-7 items-center gap-2 rounded-[6px] px-2 text-[13px] text-[#6f6e69] transition-colors focus-within:bg-[rgba(55,53,47,0.06)] hover:bg-[rgba(55,53,47,0.06)]">
          <Search className="h-3.5 w-3.5 shrink-0 text-[#9b9a97]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search drafts & notes…"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-[#37352f] placeholder:text-[#9b9a97] outline-none select-text"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="text-[#9b9a97] hover:text-[#37352f]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Notion navigation sections */}
      <div className="flex-1 space-y-3 overflow-y-auto px-2 pb-6">
        {/* Projects (1-level folders) */}
        <section>
          <div className="flex h-6 items-center justify-between px-1.5">
            <button
              type="button"
              onClick={() => setProjectsOpen((v) => !v)}
              className="flex items-center gap-1 text-[11.5px] font-medium text-[#6f6e69] transition-colors hover:text-[#37352f]"
            >
              {projectsOpen ? (
                <ChevronDown className="h-3 w-3 text-[#9b9a97]" />
              ) : (
                <ChevronRight className="h-3 w-3 text-[#9b9a97]" />
              )}
              <span>Projects</span>
              {projects.length > 0 && (
                <span className="ml-0.5 text-[10.5px] tabular-nums text-[#9b9a97]">
                  {projects.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                setProjectsOpen(true);
                setShowNewProject((v) => !v);
              }}
              title="New project"
              className="flex h-5 w-5 items-center justify-center rounded text-[#9b9a97] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          {projectsOpen && (
            <div className="mt-0.5 space-y-0.5">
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
                    className="w-full rounded px-1.5 py-1 text-[13px] text-[#37352f] placeholder:text-[#9b9a97] outline-none select-text"
                  />
                  <div className="flex justify-end gap-1">
                    <button
                      type="button"
                      onClick={() => setShowNewProject(false)}
                      className="rounded px-1.5 py-0.5 text-[11px] text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)]"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="rounded-[5px] bg-[#2383e2] px-2 py-0.5 text-[11px] font-medium text-white hover:bg-[#1b6ec2]"
                    >
                      Create
                    </button>
                  </div>
                </form>
              )}

              {projects.length === 0 && !showNewProject && (
                <p className="px-2.5 py-1 text-[11.5px] text-[#9b9a97]">
                  Group related drafts &amp; shared research.
                </p>
              )}

              {projects.map((proj) => {
                const isRenaming = renamingProjectId === proj.id;
                const bundle = projectBundles[proj.id];
                const projPosts = posts.filter((p) => {
                  if (p.projectId !== proj.id) return false;
                  if (filter !== "all" && p.postType !== filter) return false;
                  if (normalizedQuery && !p.title.toLowerCase().includes(normalizedQuery)) {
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
                  Boolean(normalizedQuery) && (projPosts.length > 0 || notes.length > 0);
                const isExpanded = expandedProjects.has(proj.id) || hasSearchMatch;
                const isCtxActive =
                  activeView.kind === "project-context" &&
                  activeView.projectId === proj.id;

                return (
                  <div key={proj.id} className="space-y-0.5">
                    <div className="group/proj flex h-7 items-center justify-between gap-1 rounded-[6px] px-1.5 hover:bg-[rgba(55,53,47,0.055)]">
                      {isRenaming ? (
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <FolderOpen className="h-[14px] w-[14px] shrink-0 text-[#6f6e69]" />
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
                            className="min-w-0 flex-1 rounded bg-white px-1.5 py-0.5 text-[13px] font-medium text-[#37352f] ring-1 ring-[#2383e2] outline-none select-text"
                          />
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => toggleProject(proj.id)}
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              startRenameProject(proj);
                            }}
                            title="Double-click to rename"
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          >
                            {isExpanded ? (
                              <ChevronDown className="h-3 w-3 shrink-0 text-[#9b9a97]" />
                            ) : (
                              <ChevronRight className="h-3 w-3 shrink-0 text-[#9b9a97]" />
                            )}
                            {isExpanded ? (
                              <FolderOpen className="h-[14px] w-[14px] shrink-0 text-[#6f6e69]" />
                            ) : (
                              <Folder className="h-[14px] w-[14px] shrink-0 text-[#6f6e69]" />
                            )}
                            <span className="truncate text-[13px] font-medium text-[#37352f]">
                              {proj.name}
                            </span>
                          </button>
                          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/proj:opacity-100">
                            <button
                              type="button"
                              onClick={() => {
                                setExpandedProjects((prev) => {
                                  const next = new Set(prev);
                                  next.add(proj.id);
                                  return next;
                                });
                                setNewPostProjectId((cur) =>
                                  cur === proj.id ? null : proj.id,
                                );
                                setNewProjPostTitle("");
                                setNewProjPostType("long-form");
                              }}
                              title="New draft in project"
                              className="flex h-5 w-5 items-center justify-center rounded text-[#9b9a97] hover:bg-[rgba(55,53,47,0.08)] hover:text-[#37352f]"
                            >
                              <Plus className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => startRenameProject(proj)}
                              title="Rename project"
                              className="flex h-5 w-5 items-center justify-center rounded text-[#9b9a97] hover:bg-[rgba(55,53,47,0.08)] hover:text-[#37352f]"
                            >
                              <Pencil className="h-2.5 w-2.5" />
                            </button>
                            {confirmDeleteKey === `project:${proj.id}` ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setConfirmDeleteKey(null);
                                  void onDeleteProject(proj.id);
                                }}
                                onBlur={() => setConfirmDeleteKey(null)}
                                title="Click again to delete project (drafts are kept)"
                                className="rounded bg-[#d44c47] px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-[#b83b37]"
                              >
                                Delete?
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteKey(`project:${proj.id}`)}
                                title="Delete project (keeps drafts)"
                                className="flex h-5 w-5 items-center justify-center rounded text-[#9b9a97] hover:bg-[rgba(55,53,47,0.08)] hover:text-[#d44c47]"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </>
                      )}
                    </div>

                    {isExpanded && (
                      <div className="space-y-0.5">
                        {/* Shared project context pack */}
                        <button
                          type="button"
                          onClick={() => onSelectProjectContext(proj.id)}
                          className={`flex h-6 w-full items-center gap-2 rounded-[5px] pl-6 pr-2 text-left text-[12px] transition-colors ${
                            isCtxActive
                              ? "bg-[rgba(55,53,47,0.08)] font-medium text-[#37352f]"
                              : "text-[#6f6e69] hover:bg-[rgba(55,53,47,0.055)] hover:text-[#37352f]"
                          }`}
                        >
                          <Layers className="h-3 w-3 shrink-0 text-[#6e56cf]" />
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
                              className="w-full rounded px-1.5 py-1 text-[12.5px] text-[#37352f] placeholder:text-[#9b9a97] outline-none select-text"
                            />
                            <div className="flex items-center justify-between gap-2">
                              <select
                                value={newProjPostType}
                                onChange={(e) =>
                                  setNewProjPostType(e.target.value as PostType)
                                }
                                className="rounded border border-[rgba(55,53,47,0.14)] bg-[#f8f8f7] px-1.5 py-0.5 text-[11px] text-[#37352f] outline-none"
                              >
                                <option value="long-form">Long-form</option>
                                <option value="short-form">Short-form</option>
                              </select>
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => setNewPostProjectId(null)}
                                  className="rounded px-1.5 py-0.5 text-[11px] text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)]"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="submit"
                                  className="rounded-[5px] bg-[#2383e2] px-2 py-0.5 text-[11px] font-medium text-white hover:bg-[#1b6ec2]"
                                >
                                  Create
                                </button>
                              </div>
                            </div>
                          </form>
                        )}

                        {/* Drafts inside project */}
                        {projPosts.map((p) => renderPostRow(p, true))}

                        {/* Research notes sub-group */}
                        <div className="group/res flex h-5 items-center justify-between pl-6 pr-1.5 pt-1">
                          <span className="text-[10.5px] font-medium text-[#9b9a97]">
                            Research
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              void onCreateResearchNote(proj.id, "New research note")
                            }
                            title="Add research note"
                            className="flex h-4 w-4 items-center justify-center rounded text-[#9b9a97] hover:bg-[rgba(55,53,47,0.08)] hover:text-[#37352f]"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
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
                              className={`flex h-6 w-full items-center gap-2 rounded-[5px] pl-6 pr-2 text-left text-[12px] transition-colors ${
                                isNoteActive
                                  ? "bg-[rgba(55,53,47,0.08)] font-medium text-[#37352f]"
                                  : "text-[#6f6e69] hover:bg-[rgba(55,53,47,0.055)] hover:text-[#37352f]"
                              }`}
                            >
                              <BookOpen className="h-3 w-3 shrink-0 text-[#9b9a97]" />
                              <span className="truncate">{note.title}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Drafts (ungrouped) */}
        <section>
          <div className="flex h-6 items-center justify-between px-1.5">
            <button
              type="button"
              onClick={() => setDraftsOpen((v) => !v)}
              className="flex items-center gap-1 text-[11.5px] font-medium text-[#6f6e69] transition-colors hover:text-[#37352f]"
            >
              {draftsOpen ? (
                <ChevronDown className="h-3 w-3 text-[#9b9a97]" />
              ) : (
                <ChevronRight className="h-3 w-3 text-[#9b9a97]" />
              )}
              <span>Drafts</span>
              <span className="ml-0.5 text-[10.5px] tabular-nums text-[#9b9a97]">
                {ungroupedPosts.length}
              </span>
            </button>
            <div className="flex items-center gap-0.5">
              {posts.length > 0 &&
                (["all", "long-form", "short-form"] as const).map((item) => (
                  <button
                    key={item}
                    type="button"
                    onClick={() => setFilter(item)}
                    className={`rounded px-1 py-0.5 text-[10px] transition-colors ${
                      filter === item
                        ? "bg-[rgba(55,53,47,0.09)] font-medium text-[#37352f]"
                        : "text-[#9b9a97] hover:bg-[rgba(55,53,47,0.05)] hover:text-[#6f6e69]"
                    }`}
                  >
                    {item === "all" ? "All" : item === "long-form" ? "Long" : "Short"}
                  </button>
                ))}
              <button
                type="button"
                onClick={() => {
                  setDraftsOpen(true);
                  setShowNew((v) => !v);
                }}
                title="Add draft"
                className="ml-0.5 flex h-5 w-5 items-center justify-center rounded text-[#9b9a97] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {draftsOpen && (
            <div className="mt-0.5 space-y-0.5">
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
                    className="w-full rounded px-1.5 py-1 text-[13px] text-[#37352f] placeholder:text-[#9b9a97] outline-none select-text"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <select
                      value={newType}
                      onChange={(e) => setNewType(e.target.value as PostType)}
                      className="rounded border border-[rgba(55,53,47,0.14)] bg-[#f8f8f7] px-1.5 py-0.5 text-[11px] text-[#37352f] outline-none"
                    >
                      <option value="long-form">Long-form</option>
                      <option value="short-form">Short-form</option>
                    </select>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setShowNew(false)}
                        className="rounded px-1.5 py-0.5 text-[11px] text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)]"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        className="rounded-[5px] bg-[#2383e2] px-2 py-0.5 text-[11px] font-medium text-white hover:bg-[#1b6ec2]"
                      >
                        Create
                      </button>
                    </div>
                  </div>
                </form>
              )}

              {ungroupedPosts.length === 0 && !showNew && (
                <p className="px-2.5 py-1 text-[11.5px] text-[#9b9a97]">
                  No ungrouped drafts.
                </p>
              )}
              {ungroupedPosts.map((post) => renderPostRow(post))}
            </div>
          )}
        </section>

        {/* Contextual Outline section (only when editing a post with headings) */}
        {activeView.kind === "post" && headings.length > 0 && (
          <section>
            <button
              type="button"
              onClick={() => setOutlineOpen((v) => !v)}
              className="flex h-6 w-full items-center gap-1 px-1.5 text-[11.5px] font-medium text-[#6f6e69] transition-colors hover:text-[#37352f]"
            >
              {outlineOpen ? (
                <ChevronDown className="h-3 w-3 text-[#9b9a97]" />
              ) : (
                <ChevronRight className="h-3 w-3 text-[#9b9a97]" />
              )}
              <span>Outline</span>
              <span className="ml-0.5 text-[10.5px] tabular-nums text-[#9b9a97]">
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
                    style={{ paddingLeft: `${10 + (h.level - 1) * 12}px` }}
                    className="block h-6 w-full truncate rounded-[5px] pr-2 text-left text-[12.5px] text-[#6f6e69] transition-colors hover:bg-[rgba(55,53,47,0.055)] hover:text-[#37352f]"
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
      <div className="mt-auto shrink-0 border-t border-[rgba(55,53,47,0.08)] p-2">
        <button
          type="button"
          onClick={() => onOpenSettings("providers")}
          className="flex h-7 w-full items-center justify-between gap-2 rounded-[6px] px-2 text-left text-[13px] font-medium text-[#6f6e69] transition-colors hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Settings className="h-3.5 w-3.5 shrink-0 text-[#9b9a97]" />
            <span className="truncate">Settings</span>
            {!hasProviderKey && (
              <span
                title="Add a model API key in Settings"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#cb912f]"
              />
            )}
          </span>
          <span className="shrink-0 font-mono text-[10.5px] font-normal text-[#9b9a97]">
            ⌘,
          </span>
        </button>
      </div>
    </aside>
  );
}
