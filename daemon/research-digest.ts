import type { Models } from "@earendil-works/pi-ai";
import type { WorkspaceSettings } from "../shared/types.ts";
import {
  completeProviderText,
  hasSlotCredentialsAsync,
  resolveModelSlot,
} from "./llm.ts";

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
      "You distill research notes into a compact, cache-stable research digest for a human writer.",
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

export function extractLegacyManualContextText(raw: string): string {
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

export function formatProjectResearchDigest(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  return `### Project Research Digest\n${trimmed}\n`;
}
