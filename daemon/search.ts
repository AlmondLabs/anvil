import {
  INBOX_PROJECT_ID,
  type ChatThreadMeta,
  type SearchResponse,
  type SearchResultItem,
  type SearchResultKind,
} from "../shared/types.ts";
import {
  listPostsWithBodies,
  listProjectChatThreads,
  listProjects,
  listResearchNotesFull,
} from "./storage.ts";

const ALL_SEARCH_TYPES: readonly SearchResultKind[] = [
  "post",
  "research",
  "project",
  "chat",
];

export function stripMarkdownForSearch(markdown: string): string {
  if (!markdown) return "";
  return markdown
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/~~~[^\n]*\n?/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, "")
    .replace(/[*_~`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildSearchSnippet(
  plainText: string,
  query: string,
  tokens: string[],
  maxLen = 140,
): string | undefined {
  if (!plainText) return undefined;
  const lower = plainText.toLowerCase();
  const trimmedQuery = query.trim().toLowerCase();

  let matchIndex = -1;
  if (trimmedQuery) {
    matchIndex = lower.indexOf(trimmedQuery);
  }
  if (matchIndex === -1) {
    for (const token of tokens) {
      if (!token) continue;
      const idx = lower.indexOf(token);
      if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) {
        matchIndex = idx;
      }
    }
  }
  if (matchIndex === -1) return undefined;

  let start = Math.max(0, matchIndex - 36);
  let end = Math.min(plainText.length, start + maxLen);

  // If we hit the end of text, shift start backward to keep the snippet full
  if (end === plainText.length && end - start < maxLen) {
    start = Math.max(0, end - maxLen);
  }

  // Snap start forward to a nearby word boundary
  if (start > 0) {
    const prevSpace = plainText.lastIndexOf(" ", start);
    const nextSpace = plainText.indexOf(" ", start);
    if (prevSpace !== -1 && start - prevSpace <= 12) {
      start = prevSpace + 1;
    } else if (nextSpace !== -1 && nextSpace < matchIndex && nextSpace - start <= 16) {
      start = nextSpace + 1;
    }
  }

  // Snap end backward to a nearby word boundary
  if (end < plainText.length) {
    const prevSpace = plainText.lastIndexOf(" ", end);
    if (prevSpace !== -1 && prevSpace > matchIndex && end - prevSpace <= 18) {
      end = prevSpace;
    }
  }

  const slice = plainText.slice(start, end).trim();
  if (!slice) return undefined;
  const prefix = start > 0 ? "…" : "";
  const suffix = end < plainText.length ? "…" : "";
  return `${prefix}${slice}${suffix}`;
}

export interface SearchWorkspaceOptions {
  query: string;
  types?: SearchResultKind[];
  projectId?: string;
  limit?: number;
  getProjectThreads?: (projectId: string) => ChatThreadMeta[];
}

export function searchWorkspace(
  dataDir: string,
  options: SearchWorkspaceOptions,
): SearchResponse {
  const limit = Math.max(1, Math.min(100, options.limit ?? 40));
  const allowedTypes = new Set<SearchResultKind>(
    options.types && options.types.length > 0 ? options.types : ALL_SEARCH_TYPES,
  );
  const scopeProjectId = options.projectId?.trim() || undefined;

  const projects = listProjects(dataDir);
  const projectNameById = new Map<string, string>();
  projectNameById.set(INBOX_PROJECT_ID, "Inbox");
  for (const p of projects) {
    projectNameById.set(p.id, p.name);
  }

  const scopedProjects = scopeProjectId
    ? projects.filter((p) => p.id === scopeProjectId)
    : projects;

  const rawQuery = options.query.trim();
  const qLower = rawQuery.toLowerCase();
  const tokens = qLower ? qLower.split(/\s+/).filter(Boolean) : [];

  const scoreCandidate = (
    title: string,
    extraMeta: string,
    bodyPlain: string,
  ): { score: number; matchedIn: "title" | "body" | "both"; snippet?: string } | null => {
    if (tokens.length === 0) {
      const snippet = bodyPlain
        ? bodyPlain.length > 120
          ? `${bodyPlain.slice(0, 120).trim()}…`
          : bodyPlain
        : undefined;
      return { score: 0, matchedIn: "title", snippet };
    }

    const titleLower = title.toLowerCase();
    const extraMetaLower = extraMeta.toLowerCase();
    const bodyLower = bodyPlain.toLowerCase();
    const combined = `${titleLower} ${extraMetaLower} ${bodyLower}`;

    for (const token of tokens) {
      if (!combined.includes(token)) {
        return null;
      }
    }

    let titleScore = 0;
    if (titleLower === qLower) {
      titleScore = 100;
    } else if (titleLower.startsWith(qLower)) {
      titleScore = 85;
    } else if (titleLower.includes(qLower)) {
      titleScore = 72;
    } else if (tokens.every((t) => titleLower.includes(t))) {
      titleScore = 60;
    } else if (
      tokens.some((t) => titleLower.includes(t) || extraMetaLower.includes(t))
    ) {
      titleScore = 35;
    }

    let bodyScore = 0;
    if (bodyLower.includes(qLower)) {
      bodyScore = 30;
    } else if (tokens.every((t) => bodyLower.includes(t))) {
      bodyScore = 20;
    } else if (tokens.some((t) => bodyLower.includes(t))) {
      bodyScore = 10;
    }

    const matchedIn: "title" | "body" | "both" =
      titleScore > 0 && bodyScore > 0
        ? "both"
        : bodyScore > 0
          ? "body"
          : "title";

    const snippet =
      bodyScore > 0 ? buildSearchSnippet(bodyPlain, rawQuery, tokens) : undefined;

    return {
      score: titleScore + bodyScore,
      matchedIn,
      snippet,
    };
  };

  const results: SearchResultItem[] = [];

  if (allowedTypes.has("project")) {
    for (const proj of scopedProjects) {
      const bodyPlain = proj.description ?? "";
      const scored = scoreCandidate(proj.name, proj.slug, bodyPlain);
      if (!scored) continue;
      results.push({
        kind: "project",
        id: proj.id,
        title: proj.name,
        projectId: proj.id,
        projectName: proj.name,
        updatedAt: proj.updatedAt,
        ...(scored.snippet ? { snippet: scored.snippet } : {}),
        matchedIn: scored.matchedIn,
        score: scored.score,
        ...(proj.description ? { description: proj.description } : {}),
        ...(proj.isDefault || proj.id === INBOX_PROJECT_ID ? { isDefault: true } : {}),
      });
    }
  }

  if (allowedTypes.has("post")) {
    const posts = listPostsWithBodies(dataDir);
    for (const { meta, markdown } of posts) {
      const projId = meta.projectId || INBOX_PROJECT_ID;
      if (scopeProjectId && projId !== scopeProjectId) continue;
      const projName = projectNameById.get(projId) ?? "Inbox";
      const bodyPlain = stripMarkdownForSearch(markdown);
      const scored = scoreCandidate(meta.title, projName, bodyPlain);
      if (!scored) continue;
      results.push({
        kind: "post",
        id: meta.id,
        title: meta.title,
        projectId: projId,
        projectName: projName,
        updatedAt: meta.updatedAt,
        ...(scored.snippet ? { snippet: scored.snippet } : {}),
        matchedIn: scored.matchedIn,
        score: scored.score,
      });
    }
  }

  if (allowedTypes.has("research")) {
    for (const proj of scopedProjects) {
      const notes = listResearchNotesFull(dataDir, proj.id);
      for (const note of notes) {
        const bodyPlain = stripMarkdownForSearch(note.markdown);
        const scored = scoreCandidate(note.title, proj.name, bodyPlain);
        if (!scored) continue;
        results.push({
          kind: "research",
          id: note.id,
          title: note.title,
          projectId: proj.id,
          projectName: proj.name,
          updatedAt: note.updatedAt,
          ...(scored.snippet ? { snippet: scored.snippet } : {}),
          matchedIn: scored.matchedIn,
          score: scored.score,
          ...(note.source ? { source: note.source } : {}),
        });
      }
    }
  }

  if (allowedTypes.has("chat")) {
    for (const proj of scopedProjects) {
      const threads = options.getProjectThreads
        ? options.getProjectThreads(proj.id)
        : listProjectChatThreads(dataDir, proj.id);
      for (const thread of threads) {
        const extraMeta = `${proj.name} ${thread.homeMacName ?? ""}`;
        const scored = scoreCandidate(thread.title, extraMeta, "");
        if (!scored) continue;
        results.push({
          kind: "chat",
          id: thread.id,
          title: thread.title,
          projectId: proj.id,
          projectName: proj.name,
          updatedAt: thread.updatedAt,
          matchedIn: scored.matchedIn,
          score: scored.score,
          ...(thread.isRemote ? { isRemote: true } : {}),
          ...(thread.homeMacName ? { homeMacName: thread.homeMacName } : {}),
          ...(thread.reachable !== undefined ? { reachable: thread.reachable } : {}),
          messageCount: thread.messageCount,
        });
      }
    }
  }

  results.sort(
    (a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt),
  );

  return {
    query: rawQuery,
    results: results.slice(0, limit),
    total: results.length,
  };
}
