import { createHash } from "node:crypto";
import type {
  ContextPackStaleStatus,
  McpServerConfig,
  PinnedSource,
  WorkspaceSettings,
} from "../shared/types.ts";
import type { McpClientManager } from "./mcp-client.ts";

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

async function callDistillProvider(
  settings: WorkspaceSettings,
  title: string,
  sourceLabel: string,
  rawText: string,
): Promise<string> {
  const provider = settings.activeProvider;
  const config = settings.providerConfigs[provider];
  if (provider !== "mlx-local" && !config.apiKey?.trim()) {
    throw new Error("no_api_key");
  }

  const system = [
    "You distill research notes into a compact, cache-stable Context Pack for a human writer.",
    "Preserve exact statistics, dates, names, and verbatim quotes.",
    "Output concise markdown using ONLY these headings:",
    "#### Key claims",
    "#### Verbatim quotes & stats",
    "Keep total length under ~250 words. No preamble or commentary.",
  ].join("\n");

  const user = [
    `Source: ${title} (${sourceLabel})`,
    "",
    rawText.slice(0, 12000),
  ].join("\n");

  if (provider === "anthropic") {
    const res = await fetch(`${config.baseUrl.replace(/\/$/, "")}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": config.apiKey ?? "",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: 450,
        temperature: 0.1,
        system,
        messages: [{ role: "user", content: user }],
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
    };
    return data.content?.find((c) => c.type === "text")?.text?.trim() ?? "";
  }

  if (provider === "gemini") {
    const url = `${config.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.apiKey ?? "")}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 450 },
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? "";
  }

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
  const res = await fetch(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: config.model,
      max_tokens: 450,
      temperature: 0.1,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content?.trim() ?? "";
}

export async function distillSourceContent(input: {
  title: string;
  sourceLabel: string;
  rawText: string;
  settings: WorkspaceSettings;
}): Promise<string> {
  try {
    const distilled = await callDistillProvider(
      input.settings,
      input.title,
      input.sourceLabel,
      input.rawText,
    );
    if (distilled.length > 0) return distilled;
  } catch {
    // Fall back to deterministic extraction when no provider key is configured or offline.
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
    `<!-- (?:anvil|quill):source id="${escapeRegExp(sourceId)}" start -->[\\s\\S]*?<!-- (?:anvil|quill):source id="${escapeRegExp(sourceId)}" end -->`,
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
    `\\n*<!-- (?:anvil|quill):source id="${escapeRegExp(sourceId)}" start -->[\\s\\S]*?<!-- (?:anvil|quill):source id="${escapeRegExp(sourceId)}" end -->\\n*`,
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
    `<!-- (?:anvil|quill):project-research start -->[\\s\\S]*?<!-- (?:anvil|quill):project-research end -->`,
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
