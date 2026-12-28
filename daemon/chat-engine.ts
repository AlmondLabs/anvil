import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
  section,
  type LiveState,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import type {
  ChatMessage,
  ChatToolTrace,
  McpServerConfig,
  PostType,
  ProposedEdit,
  ProposedResearchUpdate,
  ProposedToolCall,
  ResearchNote,
  ResearchUpdateAction,
  WorkspaceSettings,
} from "../shared/types.ts";
import { hasSlotCredentials, resolveModelSlot } from "./llm.ts";
import type { McpClientManager, NamespacedMcpTool } from "./mcp-client.ts";
import { createPiModelsForSlot, type PiModelsBundle } from "./pi-models.ts";

const VALID_RESEARCH_ACTIONS = new Set<ResearchUpdateAction>([
  "create_note",
  "append_note",
  "replace_note",
  "update_context_pack",
]);

export interface ChatProjectContext {
  id: string;
  name: string;
  contextPack: string;
  researchNotes: ResearchNote[];
  siblingDrafts: Array<{ id: string; title: string; postType: PostType }>;
}

export type ChatStreamEvent =
  | { type: "delta"; text: string }
  | { type: "tool_trace"; trace: ChatToolTrace }
  | { type: "proposed_edit"; edit: ProposedEdit }
  | { type: "proposed_research"; update: ProposedResearchUpdate }
  | { type: "proposed_tool_call"; call: ProposedToolCall };

export interface CritiqueChatResult {
  content: string;
  proposedEdits: ProposedEdit[];
  proposedResearchUpdates: ProposedResearchUpdate[];
  proposedToolCalls: ProposedToolCall[];
  toolTraces: ChatToolTrace[];
}

export function parseChatProposals(raw: string): {
  content: string;
  proposedEdits: ProposedEdit[];
  proposedResearchUpdates: ProposedResearchUpdate[];
} {
  const proposedEdits: ProposedEdit[] = [];
  const proposedResearchUpdates: ProposedResearchUpdate[] = [];

  let content = raw.replace(
    /```(?:anvil|quill)-edit\s*([\s\S]*?)\s*```/gi,
    (_match, jsonBody: string) => {
      try {
        const parsed = JSON.parse(jsonBody.trim()) as {
          targetText?: string;
          replacementText?: string;
          rationale?: string;
        };
        if (
          typeof parsed.targetText === "string" &&
          parsed.targetText.trim().length > 0 &&
          typeof parsed.replacementText === "string"
        ) {
          proposedEdits.push({
            id: randomUUID(),
            targetText: parsed.targetText.trim(),
            replacementText: parsed.replacementText.trim(),
            rationale: (parsed.rationale ?? "Suggested revision").trim(),
            status: "pending",
          });
        }
      } catch {
        // Ignore malformed edit block rather than crashing chat response.
      }
      return "";
    },
  );

  content = content.replace(
    /```(?:anvil|quill)-research\s*([\s\S]*?)\s*```/gi,
    (_match, jsonBody: string) => {
      try {
        const parsed = JSON.parse(jsonBody.trim()) as {
          action?: string;
          noteId?: string;
          title?: string;
          content?: string;
          rationale?: string;
        };
        const action = parsed.action as ResearchUpdateAction;
        if (
          VALID_RESEARCH_ACTIONS.has(action) &&
          typeof parsed.title === "string" &&
          parsed.title.trim().length > 0 &&
          typeof parsed.content === "string" &&
          parsed.content.trim().length > 0
        ) {
          proposedResearchUpdates.push({
            id: randomUUID(),
            action,
            ...(typeof parsed.noteId === "string" && parsed.noteId.trim()
              ? { noteId: parsed.noteId.trim() }
              : {}),
            title: parsed.title.trim(),
            content: parsed.content.trim(),
            rationale: (parsed.rationale ?? "Save to project research").trim(),
            status: "pending",
          });
        }
      } catch {
        // Ignore malformed research block rather than crashing chat response.
      }
      return "";
    },
  );

  return {
    content: content.replace(/\n{3,}/g, "\n\n").trim(),
    proposedEdits,
    proposedResearchUpdates,
  };
}

export function parseProposedEdits(raw: string): {
  content: string;
  proposedEdits: ProposedEdit[];
} {
  const { content, proposedEdits } = parseChatProposals(raw);
  return { content, proposedEdits };
}

function summarizeToolCall(name: string, args: Record<string, unknown>): string {
  if (typeof args.query === "string" && args.query.trim()) {
    return `${name}("${args.query.trim().slice(0, 36)}")`;
  }
  if (typeof args.path === "string" && args.path.trim()) {
    return `${name}(${args.path.trim().slice(0, 36)})`;
  }
  if (typeof args.uri === "string" && args.uri.trim()) {
    return `${name}(${args.uri.trim().slice(0, 36)})`;
  }
  return name;
}

function extractAssistantText(message: AssistantMessage | undefined): string {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

function formatEditorialRules(toolNames: string[]): string {
  const lines = [
    "You are Anvil's critique-first editorial ideation partner.",
    "Stay conversational and analytical: sharpen the writer's thesis, spot weak transitions, surface gaps, and ask concrete questions.",
    "Never rewrite the article unprompted.",
    "",
    "1) Draft edits (ONLY when the writer explicitly asks for a rewrite or replacement phrasing): call the `propose_edit` tool with verbatim `targetText` from the draft, `replacementText`, and a short `rationale`. The writer approves or rejects each diff in place.",
    "",
    "2) Project research updates (when the writer asks to save, add, append, replace, or organize research notes, facts, quotes, or the shared Project Context Pack): call the `propose_research_update` tool.",
  ];
  if (toolNames.length > 0) {
    lines.push(
      "",
      `Connected MCP tools: ${toolNames.slice(0, 20).join(", ")}. Use them when you need to look up research, notes, facts, or quotes. Tools not marked read-only emit approval cards for the writer.`,
    );
  }
  return lines.join("\n");
}

function formatProjectContextSection(project?: ChatProjectContext): string | undefined {
  if (!project) return undefined;
  const parts = [`Project: ${project.name}`];
  if (project.siblingDrafts.length > 0) {
    parts.push(
      `Other drafts in this project: ${project.siblingDrafts
        .slice(0, 12)
        .map((d) => `${d.title} (${d.postType})`)
        .join(", ")}`,
    );
  }
  if (project.contextPack.trim()) {
    parts.push("", "Shared Project Context Pack:", project.contextPack.slice(0, 5000));
  }
  return parts.join("\n");
}

function formatProjectResearchSection(project?: ChatProjectContext): string | undefined {
  if (!project || project.researchNotes.length === 0) return undefined;
  const parts: string[] = [];
  let budget = 8000;
  for (const note of project.researchNotes) {
    if (budget <= 0) break;
    const snippet = note.markdown.slice(0, Math.min(2000, budget));
    parts.push(`### ${note.title} [noteId=${note.id}]`, snippet, "");
    budget -= snippet.length;
  }
  return parts.join("\n").trim() || undefined;
}

export async function runCritiqueChatWithMcp(input: {
  settings: WorkspaceSettings;
  postTitle: string;
  postType: PostType;
  markdown: string;
  contextPack: string;
  project?: ChatProjectContext;
  history: ChatMessage[];
  userContent: string;
  mcpManager: McpClientManager | null;
  mcpServers: McpServerConfig[];
  storageDir?: string;
  modelsOverride?: PiModelsBundle;
  onEvent?: (event: ChatStreamEvent) => void;
  signal?: AbortSignal;
}): Promise<CritiqueChatResult> {
  const cfg = resolveModelSlot(input.settings, "editorial");
  if (!input.modelsOverride && !hasSlotCredentials(cfg)) {
    return {
      content:
        "No API key is configured for the Editorial model yet. Open Settings to add a key (stored in macOS Keychain) or point at a local MLX HTTP server. Your message is saved and automatically feeds Tab context.",
      proposedEdits: [],
      proposedResearchUpdates: [],
      proposedToolCalls: [],
      toolTraces: [],
    };
  }

  let discoveredTools: NamespacedMcpTool[] = [];
  let byCallName = new Map<
    string,
    { server: McpServerConfig; toolName: string; readOnly: boolean }
  >();
  if (input.mcpManager && input.mcpServers.some((s) => s.enabled)) {
    try {
      const discovered = await input.mcpManager.discoverAllTools(input.mcpServers);
      discoveredTools = discovered.tools;
      byCallName = discovered.byCallName;
    } catch {
      // Unreachable MCP servers degrade gracefully.
    }
  }

  const proposedEdits: ProposedEdit[] = [];
  const proposedResearchUpdates: ProposedResearchUpdate[] = [];
  const proposedToolCalls: ProposedToolCall[] = [];
  const toolTraces: ChatToolTrace[] = [];

  const proposeEditTool = defineTool({
    name: "propose_edit",
    description:
      "Propose a previewable inline draft diff card. Call ONLY when the writer explicitly asks for a rewrite or replacement phrasing.",
    parameters: obj({
      targetText: str({ description: "Exact verbatim snippet from the draft to replace." }),
      replacementText: str({ description: "Proposed replacement text." }),
      rationale: str({ description: "Short reason for the suggested edit." }),
    }),
    replay: "safe",
    execute: async (args) => {
      const targetText = args.targetText.trim();
      if (!targetText) {
        return {
          output: [{ type: "text", text: "targetText must be non-empty." }],
          isError: true,
        };
      }
      const edit: ProposedEdit = {
        id: randomUUID(),
        targetText,
        replacementText: args.replacementText.trim(),
        rationale: args.rationale.trim() || "Suggested revision",
        status: "pending",
      };
      proposedEdits.push(edit);
      input.onEvent?.({ type: "proposed_edit", edit });
      return {
        output: [
          {
            type: "text",
            text: "Proposed edit card shown in chat for writer review.",
          },
        ],
      };
    },
  });

  const proposeResearchTool = defineTool({
    name: "propose_research_update",
    description:
      "Propose a previewable card to create/append/replace a project research note or update the shared Project Context Pack.",
    parameters: obj({
      action: union([
        lit("create_note"),
        lit("append_note"),
        lit("replace_note"),
        lit("update_context_pack"),
      ]),
      noteId: opt(str({ description: "Optional existing noteId for append_note/replace_note." })),
      title: str({ description: "Research note title or Context Pack section heading." }),
      content: str({ description: "Markdown research content to save." }),
      rationale: str({ description: "Short reason for capturing this research." }),
    }),
    replay: "safe",
    execute: async (args) => {
      const action = args.action as ResearchUpdateAction;
      if (!VALID_RESEARCH_ACTIONS.has(action)) {
        return {
          output: [{ type: "text", text: `Invalid action: ${String(args.action)}` }],
          isError: true,
        };
      }
      const update: ProposedResearchUpdate = {
        id: randomUUID(),
        action,
        ...(args.noteId?.trim() ? { noteId: args.noteId.trim() } : {}),
        title: args.title.trim(),
        content: args.content.trim(),
        rationale: args.rationale.trim() || "Save to project research",
        status: "pending",
      };
      proposedResearchUpdates.push(update);
      input.onEvent?.({ type: "proposed_research", update });
      return {
        output: [
          {
            type: "text",
            text: "Research update card shown in chat for writer confirmation.",
          },
        ],
      };
    },
  });

  const mcpToolDefs = discoveredTools.map((tool) =>
    defineTool({
      name: tool.callName,
      description: tool.description,
      parameters: tool.inputSchema,
      replay: tool.readOnly ? "safe" : "unsafe",
      execute: async (rawArgs) => {
        const target = byCallName.get(tool.callName);
        if (!target || !input.mcpManager) {
          return {
            output: [{ type: "text", text: `Unknown tool: ${tool.callName}` }],
            isError: true,
          };
        }
        const args =
          rawArgs && typeof rawArgs === "object"
            ? (rawArgs as Record<string, unknown>)
            : {};
        const summary = summarizeToolCall(
          `${target.server.name}:${target.toolName}`,
          args,
        );

        if (target.readOnly !== true) {
          const call: ProposedToolCall = {
            id: randomUUID(),
            serverId: target.server.id,
            serverName: target.server.name,
            toolName: target.toolName,
            arguments: args,
            summary,
            status: "pending",
          };
          proposedToolCalls.push(call);
          input.onEvent?.({ type: "proposed_tool_call", call });
          return {
            output: [
              {
                type: "text",
                text: "This tool is not marked read-only and requires explicit writer approval. An approval card has been shown in chat. Briefly tell the writer what this tool will do and wait for approval.",
              },
            ],
          };
        }

        const trace: ChatToolTrace = {
          serverId: target.server.id,
          tool: target.toolName,
          summary,
        };
        toolTraces.push(trace);
        input.onEvent?.({ type: "tool_trace", trace });

        try {
          const res = await input.mcpManager.callTool(
            target.server,
            target.toolName,
            args,
          );
          return {
            output: [{ type: "text", text: res.text.slice(0, 6000) }],
            isError: res.isError,
          };
        } catch (err) {
          return {
            output: [
              {
                type: "text",
                text: err instanceof Error ? err.message : String(err),
              },
            ],
            isError: true,
          };
        }
      },
    }),
  );

  const editorialExtension = defineExtension({
    name: "anvil-editorial",
    sections: [
      section("editorial_rules", () =>
        formatEditorialRules(
          discoveredTools.map((t) => `${t.serverName}:${t.toolName}`),
        ),
      ),
      section("project_context", () => formatProjectContextSection(input.project)),
      section("project_research", () => formatProjectResearchSection(input.project)),
      section("draft_context_pack", () =>
        input.contextPack.trim() ? input.contextPack.slice(0, 4000) : undefined,
      ),
      section("active_draft", () => {
        const header = `Active draft title: ${input.postTitle} (${input.postType})`;
        return input.markdown.trim()
          ? `${header}\n\n${input.markdown.slice(0, 8000)}`
          : header;
      }),
    ],
    tools: [proposeEditTool, proposeResearchTool, ...mcpToolDefs],
  });

  const registry = createRegistry();
  registry.install(editorialExtension);

  const { models, modelRef } =
    input.modelsOverride ?? createPiModelsForSlot(cfg);
  const ctx = BACKGROUND_CONTEXT;

  if (input.storageDir) {
    fs.mkdirSync(input.storageDir, { recursive: true });
  }
  const storage = input.storageDir
    ? await openNodeJsonlStorage(input.storageDir, ctx)
    : new MemoryStorage();

  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      identity: { attribution: { name: "Anvil", url: "https://github.com/AlmondLabs/anvil" } },
      settings: {
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 300 },
        progress: { partialIntervalMs: 40, outputIntervalMs: 120, persistWithinMs: 500 },
      },
    },
    ctx,
  );

  let watchStop: (() => Promise<void>) | null = null;
  let aborted = false;

  try {
    const root = await harness.root(ctx, {
      agent: { model: modelRef, maxTurns: 6 },
    });
    // Ensure latest model selection & limits apply even on reused durable transcripts.
    await root.configure({ model: modelRef, maxTurns: 6 }, ctx);

    const onAbort = () => {
      aborted = true;
      void root.abort(ctx).catch(() => {});
    };
    if (input.signal) {
      if (input.signal.aborted) {
        onAbort();
      } else {
        input.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    try {
      let emittedLength = 0;
      let lastRunFailure: { reason?: string; detail?: string } | undefined;
      const watch = await root.watch(ctx);
      watchStop = async () => {
        await watch.stop().catch(() => {});
      };
      watch.start(async (call) => {
        if (call.kind !== "value") return;
        const live = call.value.docs["pi.live"] as LiveState | undefined;
        if (live?.runFailure) {
          lastRunFailure = live.runFailure;
        }
        const partialMsg = live?.generation?.message as
          | AssistantMessage
          | undefined;
        if (!partialMsg) return;
        const full = extractAssistantText(partialMsg);
        if (full.length > emittedLength) {
          const delta = full.slice(emittedLength);
          emittedLength = full.length;
          input.onEvent?.({ type: "delta", text: delta });
        } else if (full.length > 0 && full.length < emittedLength) {
          // Next tool round started a fresh generation message; reset cursor.
          emittedLength = full.length;
        }
      });

      const submission = await root.submit(
        {
          type: "input",
          content: input.userContent,
        },
        ctx,
      );
      const settled = await submission.wait(ctx);

      if (settled.status === "done" && settled.type === "input") {
        const answerEntry = await root.commit(
          (tx) => tx.entry(AssistantEntry, settled.answer),
          ctx,
        );
        const answerMsg = answerEntry?.model?.[0] as AssistantMessage | undefined;
        const rawText = extractAssistantText(answerMsg);
        const parsed = parseChatProposals(rawText);

        return {
          content: parsed.content,
          proposedEdits: [...proposedEdits, ...parsed.proposedEdits],
          proposedResearchUpdates: [
            ...proposedResearchUpdates,
            ...parsed.proposedResearchUpdates,
          ],
          proposedToolCalls,
          toolTraces,
        };
      }

      if (aborted) {
        return {
          content: "Generation stopped.",
          proposedEdits,
          proposedResearchUpdates,
          proposedToolCalls,
          toolTraces,
        };
      }

      const detail =
        (settled as { reason?: string; detail?: string }).detail ||
        (settled as { reason?: string }).reason ||
        lastRunFailure?.detail ||
        lastRunFailure?.reason ||
        "Assistant run ended without an answer.";
      throw new Error(detail);
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
  } finally {
    if (watchStop) await watchStop();
    await harness.close(ctx).catch(() => {});
  }
}
