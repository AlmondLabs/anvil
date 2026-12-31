import {
  INBOX_PROJECT_ID,
  type PostMeta,
  type ProjectBundle,
  type ProjectMeta,
  type SearchResultItem,
  type SearchResultKind,
} from "../../../shared/types.ts";

export interface HighlightPart {
  text: string;
  match: boolean;
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function splitHighlightParts(
  text: string,
  query: string,
): HighlightPart[] {
  if (!text) return [];
  const rawTokens = query
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (rawTokens.length === 0) {
    return [{ text, match: false }];
  }

  // Deduplicate and sort longest-first so longer tokens match before substrings
  const uniqueTokens = Array.from(new Set(rawTokens)).sort(
    (a, b) => b.length - a.length,
  );
  const pattern = new RegExp(`(${uniqueTokens.map(escapeRegExp).join("|")})`, "gi");
  const lowerSet = new Set(uniqueTokens.map((t) => t.toLowerCase()));

  const parts: HighlightPart[] = [];
  for (const segment of text.split(pattern)) {
    if (!segment) continue;
    parts.push({
      text: segment,
      match: lowerSet.has(segment.toLowerCase()),
    });
  }
  return parts;
}

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffMs = Math.max(0, nowMs - ts);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return `${diffDays}d ago`;

  const date = new Date(ts);
  const nowYear = new Date(nowMs).getFullYear();
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== nowYear ? { year: "numeric" } : {}),
  });
}

export interface QuickActionItem {
  id: string;
  label: string;
  description?: string;
  shortcut?: string;
  keywords: string[];
}

export function filterQuickActions<T extends QuickActionItem>(
  actions: readonly T[],
  query: string,
): T[] {
  const qLower = query.trim().toLowerCase();
  if (!qLower) return [...actions];
  const tokens = qLower.split(/\s+/).filter(Boolean);

  const ranked: Array<{ item: T; score: number; index: number }> = [];
  for (let i = 0; i < actions.length; i += 1) {
    const item = actions[i];
    const labelLower = item.label.toLowerCase();
    const descLower = (item.description ?? "").toLowerCase();
    const keywordsLower = item.keywords.map((k) => k.toLowerCase());
    const haystack = `${labelLower} ${descLower} ${keywordsLower.join(" ")}`;

    if (!tokens.every((t) => haystack.includes(t))) continue;

    let score = 0;
    if (labelLower === qLower) score = 100;
    else if (labelLower.startsWith(qLower)) score = 80;
    else if (labelLower.includes(qLower)) score = 60;
    else if (keywordsLower.some((k) => k === qLower || k.startsWith(qLower))) {
      score = 45;
    } else if (tokens.every((t) => labelLower.includes(t))) {
      score = 40;
    } else {
      score = 20;
    }

    ranked.push({ item, score, index: i });
  }

  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  return ranked.map((r) => r.item);
}

export interface RecentSearchRef {
  kind: SearchResultKind;
  id: string;
  projectId: string;
  visitedAt: number;
}

const RECENT_STORAGE_KEY = "anvil.recentSearchItems";
const MAX_RECENT_ITEMS = 12;

export function readRecentSearchRefs(): RecentSearchRef[] {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is RecentSearchRef =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as RecentSearchRef).id === "string" &&
          typeof (item as RecentSearchRef).projectId === "string" &&
          typeof (item as RecentSearchRef).visitedAt === "number" &&
          ["post", "research", "project", "chat"].includes(
            (item as RecentSearchRef).kind,
          ),
      )
      .slice(0, MAX_RECENT_ITEMS);
  } catch {
    return [];
  }
}

export function recordRecentSearchRef(
  ref: Omit<RecentSearchRef, "visitedAt">,
): void {
  try {
    const existing = readRecentSearchRefs();
    const filtered = existing.filter(
      (item) =>
        !(
          item.kind === ref.kind &&
          item.id === ref.id &&
          item.projectId === ref.projectId
        ),
    );
    const next: RecentSearchRef[] = [
      { ...ref, visitedAt: Date.now() },
      ...filtered,
    ].slice(0, MAX_RECENT_ITEMS);
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors (private mode / quota)
  }
}

function recentKey(kind: SearchResultKind, projectId: string, id: string): string {
  return `${kind}:${projectId}:${id}`;
}

export function buildLocalQuickResults(input: {
  posts: PostMeta[];
  projects: ProjectMeta[];
  projectBundles: Record<string, ProjectBundle>;
  query: string;
  typeFilter: SearchResultKind | "all";
  projectScopeId?: string | null;
  recentRefs?: RecentSearchRef[];
  limit?: number;
}): SearchResultItem[] {
  const {
    posts,
    projects,
    projectBundles,
    typeFilter,
    projectScopeId,
    recentRefs = [],
    limit = 30,
  } = input;

  const projectNameById = new Map<string, string>();
  projectNameById.set(INBOX_PROJECT_ID, "Inbox");
  for (const p of projects) {
    projectNameById.set(p.id, p.name);
  }

  const rawQuery = input.query.trim();
  const qLower = rawQuery.toLowerCase();
  const tokens = qLower ? qLower.split(/\s+/).filter(Boolean) : [];

  const allowKind = (kind: SearchResultKind) =>
    typeFilter === "all" || typeFilter === kind;
  const allowProject = (projId: string) =>
    !projectScopeId || projId === projectScopeId;

  const candidates: SearchResultItem[] = [];

  const scoreItem = (title: string, extraMeta: string, desc = ""): number | null => {
    if (tokens.length === 0) return 0;
    const titleLower = title.toLowerCase();
    const extraLower = extraMeta.toLowerCase();
    const descLower = desc.toLowerCase();
    const combined = `${titleLower} ${extraLower} ${descLower}`;
    if (!tokens.every((t) => combined.includes(t))) return null;

    if (titleLower === qLower) return 100;
    if (titleLower.startsWith(qLower)) return 85;
    if (titleLower.includes(qLower)) return 72;
    if (tokens.every((t) => titleLower.includes(t))) return 60;
    if (tokens.some((t) => titleLower.includes(t) || extraLower.includes(t))) {
      return 35;
    }
    return 15;
  };

  if (allowKind("project")) {
    for (const proj of projects) {
      if (!allowProject(proj.id)) continue;
      const score = scoreItem(proj.name, proj.slug, proj.description ?? "");
      if (score === null) continue;
      candidates.push({
        kind: "project",
        id: proj.id,
        title: proj.name,
        projectId: proj.id,
        projectName: proj.name,
        updatedAt: proj.updatedAt,
        matchedIn: "title",
        score,
        ...(proj.description ? { description: proj.description } : {}),
        ...(proj.isDefault || proj.id === INBOX_PROJECT_ID
          ? { isDefault: true }
          : {}),
      });
    }
  }

  if (allowKind("post")) {
    for (const post of posts) {
      const projId = post.projectId || INBOX_PROJECT_ID;
      if (!allowProject(projId)) continue;
      const projName = projectNameById.get(projId) ?? "Inbox";
      const score = scoreItem(post.title, projName);
      if (score === null) continue;
      candidates.push({
        kind: "post",
        id: post.id,
        title: post.title,
        projectId: projId,
        projectName: projName,
        updatedAt: post.updatedAt,
        matchedIn: "title",
        score,
      });
    }
  }

  if (allowKind("research")) {
    for (const proj of projects) {
      if (!allowProject(proj.id)) continue;
      const notes = projectBundles[proj.id]?.researchNotes ?? [];
      for (const note of notes) {
        const score = scoreItem(note.title, proj.name);
        if (score === null) continue;
        candidates.push({
          kind: "research",
          id: note.id,
          title: note.title,
          projectId: proj.id,
          projectName: proj.name,
          updatedAt: note.updatedAt,
          matchedIn: "title",
          score,
          ...(note.source ? { source: note.source } : {}),
        });
      }
    }
  }

  if (allowKind("chat")) {
    for (const proj of projects) {
      if (!allowProject(proj.id)) continue;
      const threads = projectBundles[proj.id]?.chatThreads ?? [];
      for (const thread of threads) {
        const score = scoreItem(
          thread.title,
          `${proj.name} ${thread.homeMacName ?? ""}`,
        );
        if (score === null) continue;
        candidates.push({
          kind: "chat",
          id: thread.id,
          title: thread.title,
          projectId: proj.id,
          projectName: proj.name,
          updatedAt: thread.updatedAt,
          matchedIn: "title",
          score,
          ...(thread.isRemote ? { isRemote: true } : {}),
          ...(thread.homeMacName ? { homeMacName: thread.homeMacName } : {}),
          ...(thread.reachable !== undefined ? { reachable: thread.reachable } : {}),
          messageCount: thread.messageCount,
        });
      }
    }
  }

  if (tokens.length === 0) {
    const visitedMap = new Map<string, number>();
    for (const ref of recentRefs) {
      visitedMap.set(recentKey(ref.kind, ref.projectId, ref.id), ref.visitedAt);
    }
    candidates.sort((a, b) => {
      const aVisited = visitedMap.get(recentKey(a.kind, a.projectId, a.id)) ?? 0;
      const bVisited = visitedMap.get(recentKey(b.kind, b.projectId, b.id)) ?? 0;
      if (aVisited !== bVisited) return bVisited - aVisited;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  } else {
    candidates.sort(
      (a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  return candidates.slice(0, limit);
}
