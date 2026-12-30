import { createHash } from "node:crypto";
import type { Models } from "@earendil-works/pi-ai";
import type {
  ContextPackStaleStatus,
  McpServerConfig,
  PinnedSource,
  WorkspaceSettings,
} from "../shared/types.ts";
import type { McpClientManager } from "./mcp-client.ts";
import {
  completeProviderText,
  hasSlotCredentialsAsync,
  resolveModelSlot,
} from "./llm.ts";

export function hashContent(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function sourceStartMarker(sourceId: string): string {
  return `<!-- anvil:source id="${sourceId}" start -->`;
}

function sourceEndMarker(sourceId: string): string {
  return `<!-- anvil:source id="${sourceId}" end -->`;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function deterministicDistill(
  title: string,
  sourceLabel: string,
  rawText: string,
): string {
  const cleaned = rawText.replace(/\r/g, "").trim();
  if (!cleaned) {
    return "#### Key claims\n- (Empty source)";
  }

  const lines = cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("```"));

  const claims: string[] = [];
  const quotes: string[] = [];
  const seen = new Set<string>();

  for (const line of lines) {
    const normalized = line.replace(/^[-*]\s+/, "").trim();
    if (normalized.length < 12 || seen.has(normalized)) continue;
    seen.add(normalized);

    if (
      /^["“']/.test(normalized) ||
      /"[^"]{10,}"/.test(normalized) ||
      /\b(\d+%|\$\d+|\b20\d{2}\b|\b\d{1,3}(?:,\d{3})+\b)/.test(normalized)
    ) {
      if (quotes.length < 6) {
        quotes.push(`- ${normalized.slice(0, 220)}`);
        continue;
      }
    }

    if (/^#{1,4}\s/.test(line) || claims.length < 8) {
      claims.push(`- ${normalized.replace(/^#{1,4}\s+/, "").slice(0, 220)}`);
    }
    if (claims.length >= 8 && quotes.length >= 6) break;
  }

  const sections: string[] = [];
  if (claims.length > 0) {
    sections.push("#### Key claims", ...claims);
  }
  if (quotes.length > 0) {
    if (sections.length > 0) sections.push("");
    sections.push("#### Verbatim quotes & stats", ...quotes);
  }
  if (sections.length === 0) {
    sections.push(
      `#### Key claims (${sourceLabel}: ${title})`,
      `- ${cleaned.slice(0, 400)}`,
    );
  }

  return sections.join("\n").slice(0, 1600);
}

export async function distillSourceContent(input: {
  title: string;
  sourceLabel: string;
  rawText: string;
  settings: WorkspaceSettings;
  signal?: AbortSignal;
  models?: Models;
}): Promise<string> {
  const cfg = resolveModelSlot(input.settings, "editorial");
  if (await hasSlotCredentialsAsync(cfg, input.models)) {
    const system = [
      "You distill research notes into a compact, cache-stable Context Pack for a human writer.",
      "Preserve exact statistics, dates, names, and verbatim quotes.",
      "Output concise markdown using ONLY these headings:",
      "#### Key claims",
      "#### Verbatim quotes & stats",
      "Keep total length under ~250 words. No preamble or commentary.",
    ].join("\n");

    const user = [
      `Source: ${input.title} (${input.sourceLabel})`,
      "",
      input.rawText.slice(0, 12000),
    ].join("\n");

    try {
      const { text } = await completeProviderText(cfg, {
        systemBlocks: [{ text: system, cacheControl: "ephemeral" }],
        user,
        maxTokens: 450,
        temperature: 0.1,
        signal: input.signal,
        models: input.models,
      });
      const distilled = text.trim();
      if (distilled.length > 0) return distilled;
    } catch {
      // Fall back to deterministic extraction when offline or provider fails.
    }
  }
  return deterministicDistill(input.title, input.sourceLabel, input.rawText);
}

export function upsertPinnedSection(
  existingPack: string,
  sourceId: string,
  title: string,
  sourceLabel: string,
  body: string,
): string {
  const start = sourceStartMarker(sourceId);
  const end = sourceEndMarker(sourceId);
  const block = [
    start,
    `### ${title} (${sourceLabel})`,
    body.trim(),
    end,
  ].join("\n");

  const pattern = new RegExp(
    `<!-- anvil:source id="${escapeRegExp(sourceId)}" start -->[\\s\\S]*?<!-- anvil:source id="${escapeRegExp(sourceId)}" end -->`,
    "m",
  );
  if (pattern.test(existingPack)) {
    return existingPack.replace(pattern, block);
  }
  const base = existingPack.trimEnd();
  return base.length > 0 ? `${base}\n\n${block}\n` : `${block}\n`;
}

export function removePinnedSection(
  existingPack: string,
  sourceId: string,
): string {
  const pattern = new RegExp(
    `\\n*<!-- anvil:source id="${escapeRegExp(sourceId)}" start -->[\\s\\S]*?<!-- anvil:source id="${escapeRegExp(sourceId)}" end -->\\n*`,
    "m",
  );
  if (!pattern.test(existingPack)) return existingPack;
  const cleaned = existingPack
    .replace(pattern, "\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned ? `${cleaned}\n` : "";
}

const DIGEST_START = "<!-- anvil:project-research start -->";
const DIGEST_END = "<!-- anvil:project-research end -->";

export function extractManualContextPackText(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(
      /<!-- anvil:project-research start -->[\s\S]*?<!-- anvil:project-research end -->/g,
      "",
    )
    .replace(
      /<!-- anvil:source id="([^"]+)" start -->[\s\S]*?<!-- anvil:source id="\1" end -->/g,
      "",
    )
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function buildCombinedResearchText(
  notes: Array<{ title: string; markdown: string }>,
): string {
  return notes
    .filter((n) => n.title.trim() || n.markdown.trim())
    .map((n) => `## ${n.title}\n${n.markdown}`)
    .join("\n\n");
}

export function upsertProjectResearchDigest(
  existingPack: string,
  body: string,
): string {
  const block = [
    DIGEST_START,
    "### Project Research Digest",
    body.trim(),
    DIGEST_END,
  ].join("\n");
  const pattern = new RegExp(
    `<!-- anvil:project-research start -->[\\s\\S]*?<!-- anvil:project-research end -->`,
    "m",
  );
  if (pattern.test(existingPack)) {
    return existingPack.replace(pattern, block);
  }
  const base = existingPack.trimEnd();
  return base.length > 0 ? `${base}\n\n${block}\n` : `${block}\n`;
}

export async function fetchPinnedSource(
  source: PinnedSource,
  servers: McpServerConfig[],
  mcp: McpClientManager,
): Promise<string> {
  if (!source.serverId) {
    throw new Error(`Pinned source "${source.title}" is missing serverId.`);
  }
  const server = servers.find((s) => s.id === source.serverId);
  if (!server) {
    throw new Error(`MCP server "${source.serverName ?? source.serverId}" is no longer configured.`);
  }
  if (!server.enabled) {
    throw new Error(`MCP server "${server.name}" is disabled.`);
  }

  if (source.kind === "mcp-resource") {
    if (!source.resourceUri) {
      throw new Error(`Pinned resource "${source.title}" is missing resourceUri.`);
    }
    return mcp.readResource(server, source.resourceUri);
  }

  if (source.kind === "mcp-tool") {
    if (!source.toolName) {
      throw new Error(`Pinned tool source "${source.title}" is missing toolName.`);
    }
    const res = await mcp.callTool(server, source.toolName, source.toolArgs ?? {});
    if (res.isError) {
      throw new Error(res.text || `Tool ${source.toolName} returned an error.`);
    }
    return res.text;
  }

  throw new Error(`Unsupported pinned source kind: ${source.kind}`);
}

export async function checkPinnedStaleness(
  pinnedSources: PinnedSource[],
  servers: McpServerConfig[],
  mcp: McpClientManager,
): Promise<ContextPackStaleStatus> {
  const mcpSources = pinnedSources.filter(
    (s) => s.kind === "mcp-resource" || s.kind === "mcp-tool",
  );
  if (mcpSources.length === 0) {
    return { reachable: true, staleIds: [], unreachableServerIds: [] };
  }

  const staleIds: string[] = [];
  const unreachable = new Set<string>();
  let anyReachable = false;

  const results = await Promise.all(
    mcpSources.map(async (source) => {
      try {
        const rawText = await fetchPinnedSource(source, servers, mcp);
        return { source, ok: true as const, rawText };
      } catch {
        return { source, ok: false as const };
      }
    }),
  );

  for (const r of results) {
    if (r.ok) {
      anyReachable = true;
      const latestHash = hashContent(r.rawText);
      if (!r.source.sourceHash || latestHash !== r.source.sourceHash) {
        staleIds.push(r.source.id);
      }
    } else if (r.source.serverId) {
      unreachable.add(r.source.serverId);
    }
  }

  return {
    reachable: anyReachable || unreachable.size === 0,
    staleIds,
    unreachableServerIds: Array.from(unreachable),
    error:
      !anyReachable && unreachable.size > 0
        ? "Pinned MCP server(s) are currently unreachable."
        : undefined,
  };
}
