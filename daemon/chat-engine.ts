import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  clampThinkingLevel,
  type AssistantMessage,
  type Models,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  hook,
  MemoryStorage,
  section,
  ToolTask,
  type Extension,
  type LiveState,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import type {
  ChatMessage,
  ChatToolTrace,
  ChatUsageInfo,
  McpServerConfig,
  PostType,
  ProposedEdit,
  ProposedResearchUpdate,
  ProposedToolCall,
  ResearchNote,
  ResearchUpdateAction,
  WorkspaceSettings,
} from "../shared/types.ts";
import type { ChatHarnessManager } from "./chat-store.ts";
import { createAnvilFitImagesExtension, prepareDraftImage } from "./images.ts";
import { hasSlotCredentialsAsync, resolveModelSlot } from "./llm.ts";
import type { McpClientManager, NamespacedMcpTool } from "./mcp-client.ts";
import {
  createPiModelsForSlot,
  resolvePiModel,
  type PiModelsBundle,
} from "./pi-models.ts";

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
  | { type: "thinking_delta"; text: string }
  | { type: "tool_trace"; trace: ChatToolTrace }
  | { type: "proposed_edit"; edit: ProposedEdit }
  | { type: "proposed_research"; update: ProposedResearchUpdate }
  | { type: "proposed_tool_call"; call: ProposedToolCall }
  | { type: "usage"; usage: NonNullable<ChatMessage["usage"]> };

export interface CritiqueChatResult {
  content: string;
  thinking?: string;
  model?: string;
  usage?: ChatMessage["usage"];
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
    .filter(
      (b): b is { type: "text"; text: string } =>
        b.type === "text" && typeof b.text === "string",
    )
    .map((b) => b.text)
    .join("");
}

function extractAssistantThinking(message: AssistantMessage | undefined): string {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .filter(
      (b): b is { type: "thinking"; thinking: string } =>
        b.type === "thinking" && typeof b.thinking === "string",
    )
    .map((b) => b.thinking)
    .join("");
}

function splitMarkdownBlocks(markdown: string): string[] {
  return markdown
    .replace(/\r/g, "")
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);
}

function formatEditorialRules(toolNames: string[], hasImageTool: boolean): string {
  const lines = [
    "You are Anvil's critique-first editorial ideation partner.",
    "Stay conversational and analytical: sharpen the writer's thesis, spot weak transitions, surface gaps, and ask concrete questions.",
    "Never rewrite the article unprompted.",
    "",
    "1) Draft edits (ONLY when the writer explicitly asks for a rewrite or replacement phrasing): call the `propose_edit` tool with verbatim `targetText` from the draft, `replacementText`, and a short `rationale`. The writer approves or rejects each diff in place.",
    "",
    "2) Project research updates (when the writer asks to save, add, append, replace, or organize research notes, facts, quotes, or the shared Project Context Pack): call the `propose_research_update` tool.",
    "",
    "3) Workspace inspection tools: use `read_draft_sections` to read any part of long essays, `search_project_research` and `read_research_note` for project notes, and `read_sibling_draft` for companion drafts." +
      (hasImageTool
        ? " Use `read_draft_image` to inspect images embedded in the draft (assets filenames)."
        : ""),
  ];
  if (toolNames.length > 0) {
    lines.push(
      "",
      `Connected MCP tools: ${toolNames.slice(0, 20).join(", ")}. Use them when you need to look up research, notes, facts, or quotes. Tools not marked read-only ask the writer for approval before running.`,
    );
  }
  return lines.join("\n");
}

function formatProjectContextSection(
  project?: ChatProjectContext,
): string | undefined {
  if (!project) return undefined;
  const parts = [`Project: ${project.name}`];
  if (project.siblingDrafts.length > 0) {
    parts.push(
      `Other drafts in this project: ${project.siblingDrafts
        .slice(0, 12)
        .map((d) => `${d.title} (${d.postType}, draftId=${d.id})`)
        .join(", ")}`,
    );
  }
  if (project.researchNotes.length > 0) {
    parts.push(
      `Research notes index: ${project.researchNotes
        .slice(0, 24)
        .map((n) => `${n.title} [noteId=${n.id}]`)
        .join(", ")}`,
    );
  }
  if (project.contextPack.trim()) {
    parts.push(
      "",
      "Shared Project Context Pack:",
      project.contextPack.slice(0, 5000),
    );
  }
  return parts.join("\n");
}

function formatProjectResearchSection(
  project?: ChatProjectContext,
): string | undefined {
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

const DRAFT_PREVIEW_CAP = 12_000;

function formatActiveDraftSection(
  postTitle: string,
  postType: PostType,
  markdown: string,
): string {
  const header = `Active draft title: ${postTitle} (${postType})`;
  if (!markdown.trim()) return header;
  if (markdown.length <= DRAFT_PREVIEW_CAP) {
    return `${header}\n\n${markdown}`;
  }
  const blocks = splitMarkdownBlocks(markdown);
  return [
    header,
    `[Showing first ${DRAFT_PREVIEW_CAP} of ${markdown.length} chars (${blocks.length} total blocks). Call \`read_draft_sections\` to inspect later sections.]`,
    "",
    markdown.slice(0, DRAFT_PREVIEW_CAP),
  ].join("\n");
}

export async function runCritiqueChatWithMcp(input: {
  settings: WorkspaceSettings;
  postId?: string;
  postTitle: string;
  postType: PostType;
  markdown: string;
  contextPack: string;
  project?: ChatProjectContext;
  history: ChatMessage[];
  userContent: string;
  mcpManager: McpClientManager | null;
  mcpServers: McpServerConfig[];
  models?: Models;
  harnessManager?: ChatHarnessManager;
  storageDir?: string;
  storageFile?: string;
  modelsOverride?: PiModelsBundle;
  readDraftAssetPath?: (filename: string) => string | null;
  readSiblingDraft?: (draftId: string) => { title: string; markdown: string } | null;
  onEvent?: (event: ChatStreamEvent) => void;
  signal?: AbortSignal;
}): Promise<CritiqueChatResult> {
  const cfg = resolveModelSlot(input.settings, "editorial");
  const hasCreds =
    Boolean(input.modelsOverride) ||
    (await hasSlotCredentialsAsync(cfg, input.models));
  if (!hasCreds) {
    return {
      content:
        "No credentials configured for the Editorial model yet. Open Settings → Providers to connect an API key, sign in with browser OAuth, or configure a local server.",
      proposedEdits: [],
      proposedResearchUpdates: [],
      proposedToolCalls: [],
      toolTraces: [],
    };
  }

  let models: Models;
  let modelRef: { provider: string; modelId: string };
  if (input.modelsOverride) {
    models = input.modelsOverride.models;
    modelRef = input.modelsOverride.modelRef;
  } else if (input.models) {
    const resolved = resolvePiModel(input.models, cfg.provider, cfg.model);
    if (!resolved) {
      throw new Error(
        `Unknown Editorial model: ${cfg.provider}/${cfg.model}. Pick a model in Settings → Providers.`,
      );
    }
    models = input.models;
    modelRef = { provider: resolved.provider, modelId: resolved.id };
  } else {
    const bundle = createPiModelsForSlot(cfg);
    models = bundle.models;
    modelRef = bundle.modelRef;
  }

  const activeModel = models.getModel(modelRef.provider, modelRef.modelId);
  const supportsImages =
    Boolean(input.readDraftAssetPath) &&
    Array.isArray(activeModel?.input) &&
    activeModel.input.includes("image");
  const thinkingLevel =
    activeModel?.reasoning && cfg.thinkingLevel
      ? clampThinkingLevel(activeModel, cfg.thinkingLevel)
      : undefined;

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
  const useLiveApprovals = Boolean(input.harnessManager && input.postId);

  const proposeEditTool = defineTool({
    name: "propose_edit",
    description:
      "Propose a previewable inline draft diff card. Call ONLY when the writer explicitly asks for a rewrite or replacement phrasing.",
    parameters: obj({
      targetText: str({
        description: "Exact verbatim snippet from the draft to replace.",
      }),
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
      noteId: opt(
        str({
          description: "Optional existing noteId for append_note/replace_note.",
        }),
      ),
      title: str({
        description: "Research note title or Context Pack section heading.",
      }),
      content: str({ description: "Markdown research content to save." }),
      rationale: str({ description: "Short reason for capturing this research." }),
    }),
    replay: "safe",
    execute: async (args) => {
      const action = args.action as ResearchUpdateAction;
      if (!VALID_RESEARCH_ACTIONS.has(action)) {
        return {
          output: [
            { type: "text", text: `Invalid action: ${String(args.action)}` },
          ],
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

  const readDraftSectionsTool = defineTool({
    name: "read_draft_sections",
    description:
      "Read the outline or specific numbered blocks (§1..N) of the active draft. Use this whenever the draft is long or truncated.",
    parameters: obj({
      fromBlock: opt(
        num({ description: "1-indexed start block number (default: outline)." }),
      ),
      toBlock: opt(
        num({ description: "1-indexed inclusive end block number." }),
      ),
    }),
    replay: "safe",
    execute: async (args) => {
      const blocks = splitMarkdownBlocks(input.markdown);
      if (blocks.length === 0) {
        return { output: [{ type: "text", text: "(Draft is empty)" }] };
      }
      const from = args.fromBlock ? Math.max(1, Math.floor(args.fromBlock)) : 0;
      if (from === 0) {
        const outline = blocks.map(
          (b, i) => `§${i + 1}: ${b.replace(/\n+/g, " ").slice(0, 120)}`,
        );
        return {
          output: [
            {
              type: "text",
              text: `Total blocks: ${blocks.length}\n${outline.slice(0, 120).join("\n")}`,
            },
          ],
        };
      }
      const to = args.toBlock
        ? Math.min(blocks.length, Math.floor(args.toBlock))
        : Math.min(blocks.length, from + 11);
      const selected = blocks
        .slice(from - 1, to)
        .map((b, i) => `§${from + i}:\n${b}`)
        .join("\n\n");
      return {
        output: [
          {
            type: "text",
            text: selected.slice(0, 12_000) || "(Block range out of bounds)",
          },
        ],
      };
    },
  });

  const searchResearchTool = defineTool({
    name: "search_project_research",
    description:
      "Keyword search across all project research notes, returning matching snippets and noteIds.",
    parameters: obj({
      query: str({ description: "Search term or phrase." }),
    }),
    replay: "safe",
    execute: async (args) => {
      const q = args.query.trim().toLowerCase();
      const notes = input.project?.researchNotes ?? [];
      if (notes.length === 0) {
        return {
          output: [{ type: "text", text: "No research notes in this project." }],
        };
      }
      const hits: string[] = [];
      for (const note of notes) {
        const hay = `${note.title}\n${note.markdown}`.toLowerCase();
        const idx = hay.indexOf(q);
        if (idx === -1) continue;
        const start = Math.max(0, idx - 80);
        const snippet = `${note.title}\n${note.markdown}`
          .slice(start, start + 360)
          .replace(/\s+/g, " ");
        hits.push(`- ${note.title} [noteId=${note.id}]: ${snippet}`);
      }
      return {
        output: [
          {
            type: "text",
            text:
              hits.length > 0
                ? hits.slice(0, 12).join("\n")
                : `No research notes matched "${args.query}".`,
          },
        ],
      };
    },
  });

  const readResearchNoteTool = defineTool({
    name: "read_research_note",
    description: "Read the full contents of a project research note by noteId.",
    parameters: obj({
      noteId: str({ description: "Research note ID." }),
    }),
    replay: "safe",
    execute: async (args) => {
      const note = input.project?.researchNotes.find(
        (n) => n.id === args.noteId.trim(),
      );
      if (!note) {
        return {
          output: [{ type: "text", text: `Note not found: ${args.noteId}` }],
          isError: true,
        };
      }
      return {
        output: [
          {
            type: "text",
            text: `# ${note.title}\n\n${note.markdown.slice(0, 12_000)}`,
          },
        ],
      };
    },
  });

  const readSiblingDraftTool = defineTool({
    name: "read_sibling_draft",
    description: "Read another draft belonging to the same project by draftId.",
    parameters: obj({
      draftId: str({ description: "Draft ID from project context." }),
    }),
    replay: "safe",
    execute: async (args) => {
      const sibling = input.readSiblingDraft?.(args.draftId.trim());
      if (!sibling) {
        return {
          output: [
            { type: "text", text: `Sibling draft not found: ${args.draftId}` },
          ],
          isError: true,
        };
      }
      return {
        output: [
          {
            type: "text",
            text: `# ${sibling.title}\n\n${sibling.markdown.slice(0, 12_000)}`,
          },
        ],
      };
    },
  });

  const extraTools = supportsImages
    ? [
        defineTool({
          name: "read_draft_image",
          description:
            "Load and inspect an image asset stored in this draft (filename from /assets/<filename>). Automatically resized via pi-images.",
          parameters: obj({
            filename: str({ description: "Asset filename." }),
          }),
          replay: "safe",
          execute: async (args) => {
            const filePath = input.readDraftAssetPath?.(args.filename.trim());
            if (!filePath) {
              return {
                output: [
                  {
                    type: "text",
                    text: `Image asset not found: ${args.filename}`,
                  },
                ],
                isError: true,
              };
            }
            const prepared = await prepareDraftImage(filePath, activeModel);
            if ("note" in prepared) {
              return {
                output: [{ type: "text", text: prepared.note }],
                isError: true,
              };
            }
            return {
              output: [
                {
                  type: "text",
                  text: [
                    `Loaded image ${args.filename}`,
                    ...prepared.notes,
                  ].join(" — "),
                },
                prepared.image,
              ],
            };
          },
        }),
      ]
    : [];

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

        // Stateless unit-test fallback (no live ChatHarnessManager).
        if (!useLiveApprovals && target.readOnly !== true) {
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

  const approvalExtension: Extension | null = useLiveApprovals
    ? defineExtension({
        name: "anvil-approvals",
        hooks: [
          hook(ToolTask, {
            beforeTool: async (call, api, context) => {
              const target = byCallName.get(call.name);
              if (!target || target.readOnly === true) return undefined;

              const memoKey = `approval:${call.id}`;
              const cached = await api.memo<{ allow: boolean }>(memoKey, context);
              if (cached) {
                return cached.allow
                  ? undefined
                  : { block: "The writer declined this tool call." };
              }

              const args =
                call.arguments && typeof call.arguments === "object"
                  ? (call.arguments as Record<string, unknown>)
                  : {};
              const proposal: ProposedToolCall = {
                id: randomUUID(),
                serverId: target.server.id,
                serverName: target.server.name,
                toolName: target.toolName,
                arguments: args,
                summary: summarizeToolCall(
                  `${target.server.name}:${target.toolName}`,
                  args,
                ),
                status: "pending",
              };
              proposedToolCalls.push(proposal);
              input.onEvent?.({ type: "proposed_tool_call", call: proposal });

              const decision = await input.harnessManager!.waitForApproval(
                input.postId!,
                proposal,
                context.abortSignal ?? input.signal,
              );
              await api.memo(memoKey, decision, context);
              proposal.status = decision.allow ? "approved" : "rejected";
              return decision.allow
                ? undefined
                : { block: "The writer declined this tool call." };
            },
          }),
        ],
      })
    : null;

  const editorialExtension = defineExtension({
    name: "anvil-editorial",
    sections: [
      section("editorial_rules", () =>
        formatEditorialRules(
          discoveredTools.map((t) => `${t.serverName}:${t.toolName}`),
          supportsImages,
        ),
      ),
      section("project_context", () =>
        formatProjectContextSection(input.project),
      ),
      section("project_research", () =>
        formatProjectResearchSection(input.project),
      ),
      section("draft_context_pack", () =>
        input.contextPack.trim() ? input.contextPack.slice(0, 4000) : undefined,
      ),
      section("active_draft", () =>
        formatActiveDraftSection(input.postTitle, input.postType, input.markdown),
      ),
    ],
    tools: [
      proposeEditTool,
      proposeResearchTool,
      readDraftSectionsTool,
      searchResearchTool,
      readResearchNoteTool,
      readSiblingDraftTool,
      ...extraTools,
      ...mcpToolDefs,
    ],
  });

  const extensions: Extension[] = [editorialExtension];
  if (approvalExtension) extensions.push(approvalExtension);
  const fitImagesExt = await createAnvilFitImagesExtension();
  if (fitImagesExt) extensions.push(fitImagesExt);

  const ctx = BACKGROUND_CONTEXT;
  let harness: Harness;
  let shouldCloseHarness = false;

  if (input.harnessManager && input.postId && input.storageFile) {
    const managed = await input.harnessManager.getOrOpen(
      input.postId,
      input.storageFile,
      extensions,
    );
    harness = managed.harness;
  } else {
    const registry = createRegistry();
    for (const ext of extensions) registry.install(ext);
    if (input.storageDir) {
      fs.mkdirSync(input.storageDir, { recursive: true });
    }
    const storage = input.storageDir
      ? await openNodeJsonlStorage(input.storageDir, ctx)
      : new MemoryStorage();
    harness = await Harness.open(
      storage,
      {
        models,
        registry,
        identity: {
          attribution: {
            name: "Anvil",
            url: "https://github.com/AlmondLabs/anvil",
          },
        },
        settings: {
          retry: { enabled: true, maxRetries: 1, baseDelayMs: 300 },
          progress: {
            partialIntervalMs: 40,
            outputIntervalMs: 120,
            persistWithinMs: 500,
          },
        },
      },
      ctx,
    );
    shouldCloseHarness = true;
  }

  let watchStop: (() => Promise<void>) | null = null;
  let aborted = false;

  try {
    const root = await harness.root(ctx, {
      agent: {
        model: modelRef,
        maxTurns: 8,
        ...(thinkingLevel ? { thinkingLevel } : {}),
      },
    });
    await root.configure(
      {
        model: modelRef,
        maxTurns: 8,
        thinkingLevel: thinkingLevel ?? null,
      },
      ctx,
    );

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
      let emittedTextLength = 0;
      let emittedThinkingLength = 0;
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

        const fullThinking = extractAssistantThinking(partialMsg);
        if (fullThinking.length > emittedThinkingLength) {
          const delta = fullThinking.slice(emittedThinkingLength);
          emittedThinkingLength = fullThinking.length;
          input.onEvent?.({ type: "thinking_delta", text: delta });
        } else if (fullThinking.length > 0 && fullThinking.length < emittedThinkingLength) {
          emittedThinkingLength = fullThinking.length;
        }

        const full = extractAssistantText(partialMsg);
        if (full.length > emittedTextLength) {
          const delta = full.slice(emittedTextLength);
          emittedTextLength = full.length;
          input.onEvent?.({ type: "delta", text: delta });
        } else if (full.length > 0 && full.length < emittedTextLength) {
          emittedTextLength = full.length;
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
        const rawThinking = extractAssistantThinking(answerMsg).trim();
        const parsed = parseChatProposals(rawText);

        const usage = answerMsg?.usage
          ? {
              inputTokens: answerMsg.usage.input ?? 0,
              outputTokens: answerMsg.usage.output ?? 0,
              cacheReadTokens: answerMsg.usage.cacheRead ?? 0,
              costUsd: answerMsg.usage.cost?.total ?? 0,
            }
          : undefined;
        if (usage) {
          input.onEvent?.({ type: "usage", usage });
        }

        return {
          content: parsed.content,
          ...(rawThinking ? { thinking: rawThinking } : {}),
          model: `${modelRef.provider}/${modelRef.modelId}`,
          ...(usage ? { usage } : {}),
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
    if (shouldCloseHarness) {
      await harness.close(ctx).catch(() => {});
    }
  }
}

export async function compactPostChat(
  harnessManager: ChatHarnessManager,
  postId: string,
  storageFile: string,
  instructions?: string,
): Promise<{ compacted: boolean }> {
  const ctx = BACKGROUND_CONTEXT;
  const { harness } = await harnessManager.getOrOpen(postId, storageFile, []);
  const root = await harness.root(ctx);
  const taskId = await root.compact(instructions, ctx);
  const settled = await harness.waitForTask(taskId, ctx);
  const val =
    settled.state.status === "terminal" &&
    settled.state.outcome.status === "completed"
      ? settled.state.outcome.result
      : undefined;
  return { compacted: Boolean(val?.entryId || val?.submissionId) };
}

export async function resetPostChat(
  harnessManager: ChatHarnessManager,
  postId: string,
  storageFile: string,
  handoff?: string,
): Promise<void> {
  const ctx = BACKGROUND_CONTEXT;
  const { harness } = await harnessManager.getOrOpen(postId, storageFile, []);
  const root = await harness.root(ctx);
  await root.reset(handoff, ctx);
}

export async function getPostChatUsage(
  harnessManager: ChatHarnessManager,
  postId: string,
  storageFile: string,
  settings: WorkspaceSettings,
  models: Models,
): Promise<ChatUsageInfo> {
  const cfg = resolveModelSlot(settings, "editorial");
  const resolvedModel = resolvePiModel(models, cfg.provider, cfg.model);
  const existing = harnessManager.getIfOpen(postId);
  if (!existing && !fs.existsSync(storageFile)) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalCostUsd: 0,
      contextWindow: resolvedModel?.contextWindow ?? 128_000,
      modelId: resolvedModel?.id ?? cfg.model,
      provider: resolvedModel?.provider ?? cfg.provider,
    };
  }
  const { harness } = await harnessManager.getOrOpen(postId, storageFile, []);
  const ledger = await harness.usage(BACKGROUND_CONTEXT);
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalCostUsd = 0;
  for (const rawUsage of Object.values(ledger.models)) {
    const u = rawUsage as {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      cost?: { total?: number };
    };
    inputTokens += u.input ?? 0;
    outputTokens += u.output ?? 0;
    cacheReadTokens += u.cacheRead ?? 0;
    cacheWriteTokens += u.cacheWrite ?? 0;
    totalCostUsd += u.cost?.total ?? 0;
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalCostUsd,
    contextWindow: resolvedModel?.contextWindow ?? 128_000,
    modelId: resolvedModel?.id ?? cfg.model,
    provider: resolvedModel?.provider ?? cfg.provider,
  };
}
