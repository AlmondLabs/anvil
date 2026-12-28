import { randomUUID } from "node:crypto";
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
import type { McpClientManager, NamespacedMcpTool } from "./mcp-client.ts";

const MAX_TOOL_ROUNDS = 4;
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

function buildSystemPrompt(
  postTitle: string,
  postType: PostType,
  markdown: string,
  contextPack: string,
  toolNames: string[],
  project?: ChatProjectContext,
): string {
  const lines = [
    "You are Anvil's critique-first editorial ideation partner.",
    "Stay conversational and analytical: sharpen the writer's thesis, spot weak transitions, surface gaps, and ask concrete questions.",
    "Never rewrite the article unprompted.",
    "",
    "1) Draft edits (ONLY when the writer explicitly asks for a rewrite or replacement phrasing), emit previewable diff cards using fenced `anvil-edit` JSON blocks:",
    "```anvil-edit",
    '{"targetText":"exact snippet from the draft","replacementText":"proposed replacement text","rationale":"short reason"}',
    "```",
    "The `targetText` MUST match existing text in the draft verbatim so the writer can preview and approve or reject it in place.",
    "",
    "2) Project research updates (when the writer asks to save, add, append, replace, or organize research notes, facts, quotes, or the shared Project Context Pack — or when you uncover useful research material they asked you to capture), emit previewable cards using fenced `anvil-research` JSON blocks:",
    "```anvil-research",
    '{"action":"create_note","title":"Note title","content":"Markdown research content","rationale":"short reason"}',
    "```",
    'Supported `action` values: `"create_note"`, `"append_note"` (include optional `"noteId"` to target an existing note), `"replace_note"` (include optional `"noteId"`), or `"update_context_pack"` (merges distilled claims/quotes into the shared Project Context Pack that feeds Tab autocomplete).',
    "",
    `Active draft title: ${postTitle} (${postType})`,
  ];

  if (toolNames.length > 0) {
    lines.push(
      `You have access to tools from the writer's connected MCP servers (${toolNames.slice(0, 20).join(", ")}). Use them when you need to look up research, notes, facts, or quotes.`,
    );
  }
  if (project) {
    lines.push("", `Project: ${project.name}`);
    if (project.siblingDrafts.length > 0) {
      lines.push(
        `Other drafts in this project: ${project.siblingDrafts
          .slice(0, 12)
          .map((d) => `${d.title} (${d.postType})`)
          .join(", ")}`,
      );
    }
    if (project.contextPack.trim()) {
      lines.push("", "Shared Project Context Pack:", project.contextPack.slice(0, 5000));
    }
    if (project.researchNotes.length > 0) {
      lines.push("", "Project Research Notes:");
      let budget = 8000;
      for (const note of project.researchNotes) {
        if (budget <= 0) break;
        const snippet = note.markdown.slice(0, Math.min(2000, budget));
        lines.push(`### ${note.title} [noteId=${note.id}]`, snippet, "");
        budget -= snippet.length;
      }
    }
  }
  if (contextPack.trim()) {
    lines.push("", "Draft Context Pack:", contextPack.slice(0, 4000));
  }
  if (markdown.trim()) {
    lines.push("", "Current draft:", markdown.slice(0, 8000));
  }
  return lines.join("\n");
}

function formatHistory(
  history: ChatMessage[],
  userContent: string,
): Array<{ role: "user" | "assistant"; content: string }> {
  const turns = history.slice(-12).map((m) => ({
    role: m.role,
    content: m.content.slice(0, 1500),
  }));
  turns.push({ role: "user", content: userContent });
  return turns;
}

type ToolLookup = Map<
  string,
  { server: McpServerConfig; toolName: string; readOnly: boolean }
>;

async function executeNamespacedTool(
  mcpManager: McpClientManager,
  byCallName: ToolLookup,
  callName: string,
  args: Record<string, unknown>,
  toolTraces: ChatToolTrace[],
  proposedToolCalls: ProposedToolCall[],
): Promise<{ text: string; isError: boolean }> {
  const target = byCallName.get(callName);
  if (!target) {
    return { text: `Unknown tool: ${callName}`, isError: true };
  }
  const summary = summarizeToolCall(`${target.server.name}:${target.toolName}`, args);
  if (target.readOnly !== true) {
    proposedToolCalls.push({
      id: randomUUID(),
      serverId: target.server.id,
      serverName: target.server.name,
      toolName: target.toolName,
      arguments: args,
      summary,
      status: "pending",
    });
    return {
      text: "This tool is not marked read-only and requires explicit writer approval. An approval card has been shown in chat. Briefly tell the writer what this tool will do and wait for approval.",
      isError: false,
    };
  }
  toolTraces.push({
    serverId: target.server.id,
    tool: target.toolName,
    summary,
  });
  try {
    return await mcpManager.callTool(target.server, target.toolName, args);
  } catch (err) {
    return {
      text: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  }
}

async function runAnthropicChat(
  settings: WorkspaceSettings,
  system: string,
  turns: Array<{ role: "user" | "assistant"; content: string }>,
  tools: NamespacedMcpTool[],
  byCallName: ToolLookup,
  mcpManager: McpClientManager | null,
): Promise<{
  rawText: string;
  toolTraces: ChatToolTrace[];
  proposedToolCalls: ProposedToolCall[];
}> {
  const config = settings.providerConfigs.anthropic;
  const toolTraces: ChatToolTrace[] = [];
  const proposedToolCalls: ProposedToolCall[] = [];
  const messages: Array<Record<string, unknown>> = turns.map((t) => ({
    role: t.role,
    content: t.content,
  }));
  const anthropicTools = tools.map((t) => ({
    name: t.callName,
    description: t.description,
    input_schema: t.inputSchema,
  }));

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const res = await fetch(`${config.baseUrl.replace(/\/$/, "")}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": config.apiKey ?? "",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: 900,
        system,
        ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
        messages,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Anthropic HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      content?: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
    };
    const blocks = data.content ?? [];
    const toolUses = blocks.filter((b) => b.type === "tool_use" && b.id && b.name);

    if (toolUses.length === 0 || !mcpManager) {
      const rawText = blocks
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text ?? "")
        .join("\n");
      return { rawText, toolTraces, proposedToolCalls };
    }

    messages.push({ role: "assistant", content: blocks });
    const toolResults: Array<Record<string, unknown>> = [];
    for (const use of toolUses) {
      const result = await executeNamespacedTool(
        mcpManager,
        byCallName,
        use.name ?? "",
        use.input ?? {},
        toolTraces,
        proposedToolCalls,
      );
      toolResults.push({
        type: "tool_result",
        tool_use_id: use.id,
        content: result.text.slice(0, 6000),
        is_error: result.isError,
      });
    }
    messages.push({ role: "user", content: toolResults });
  }

  return {
    rawText: "Reached tool-call limit while gathering MCP context.",
    toolTraces,
    proposedToolCalls,
  };
}

async function runOpenAIChat(
  settings: WorkspaceSettings,
  system: string,
  turns: Array<{ role: "user" | "assistant"; content: string }>,
  tools: NamespacedMcpTool[],
  byCallName: ToolLookup,
  mcpManager: McpClientManager | null,
): Promise<{
  rawText: string;
  toolTraces: ChatToolTrace[];
  proposedToolCalls: ProposedToolCall[];
}> {
  const provider = settings.activeProvider;
  const config = settings.providerConfigs[provider];
  const toolTraces: ChatToolTrace[] = [];
  const proposedToolCalls: ProposedToolCall[] = [];
  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: system },
    ...turns.map((t) => ({ role: t.role, content: t.content })),
  ];
  const oaiTools = tools.map((t) => ({
    type: "function",
    function: {
      name: t.callName,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const res = await fetch(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: config.model,
        max_tokens: 900,
        messages,
        ...(oaiTools.length > 0 ? { tools: oaiTools } : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`OpenAI-compatible HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          role?: string;
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };
    const msg = data.choices?.[0]?.message;
    const toolCalls = msg?.tool_calls ?? [];

    if (toolCalls.length === 0 || !mcpManager) {
      return { rawText: msg?.content ?? "", toolTraces, proposedToolCalls };
    }

    messages.push({
      role: "assistant",
      content: msg?.content ?? "",
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
      } catch {
        args = {};
      }
      const result = await executeNamespacedTool(
        mcpManager,
        byCallName,
        tc.function.name,
        args,
        toolTraces,
        proposedToolCalls,
      );
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: result.text.slice(0, 6000),
      });
    }
  }

  return {
    rawText: "Reached tool-call limit while gathering MCP context.",
    toolTraces,
    proposedToolCalls,
  };
}

async function runGeminiChat(
  settings: WorkspaceSettings,
  system: string,
  turns: Array<{ role: "user" | "assistant"; content: string }>,
  tools: NamespacedMcpTool[],
  byCallName: ToolLookup,
  mcpManager: McpClientManager | null,
): Promise<{
  rawText: string;
  toolTraces: ChatToolTrace[];
  proposedToolCalls: ProposedToolCall[];
}> {
  const config = settings.providerConfigs.gemini;
  const toolTraces: ChatToolTrace[] = [];
  const proposedToolCalls: ProposedToolCall[] = [];
  const contents: Array<Record<string, unknown>> = turns.map((t) => ({
    role: t.role === "assistant" ? "model" : "user",
    parts: [{ text: t.content }],
  }));
  const functionDeclarations = tools.map((t) => ({
    name: t.callName,
    description: t.description,
    parameters: t.inputSchema,
  }));
  const url = `${config.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.apiKey ?? "")}`;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        generationConfig: { maxOutputTokens: 900 },
        ...(functionDeclarations.length > 0
          ? { tools: [{ functionDeclarations }] }
          : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Gemini HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          role?: string;
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const calls = parts.filter((p) => p.functionCall?.name);

    if (calls.length === 0 || !mcpManager) {
      const rawText = parts
        .filter((p) => typeof p.text === "string")
        .map((p) => p.text ?? "")
        .join("\n");
      return { rawText, toolTraces, proposedToolCalls };
    }

    contents.push({ role: "model", parts });
    const responseParts: Array<Record<string, unknown>> = [];
    for (const part of calls) {
      const name = part.functionCall?.name ?? "";
      const result = await executeNamespacedTool(
        mcpManager,
        byCallName,
        name,
        part.functionCall?.args ?? {},
        toolTraces,
        proposedToolCalls,
      );
      responseParts.push({
        functionResponse: {
          name,
          response: { result: result.text.slice(0, 6000), isError: result.isError },
        },
      });
    }
    contents.push({ role: "user", parts: responseParts });
  }

  return {
    rawText: "Reached tool-call limit while gathering MCP context.",
    toolTraces,
    proposedToolCalls,
  };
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
}): Promise<CritiqueChatResult> {
  const provider = input.settings.activeProvider;
  const config = input.settings.providerConfigs[provider];
  if (provider !== "mlx-local" && !config.apiKey?.trim()) {
    return {
      content:
        "No API key is configured yet. Open Settings to add a key (stored in macOS Keychain) or point at a local MLX HTTP server. Your message is saved and automatically feeds Tab context.",
      proposedEdits: [],
      proposedResearchUpdates: [],
      proposedToolCalls: [],
      toolTraces: [],
    };
  }

  let tools: NamespacedMcpTool[] = [];
  let byCallName: ToolLookup = new Map();
  let activeMcp: McpClientManager | null = null;
  if (input.mcpManager && input.mcpServers.some((s) => s.enabled)) {
    try {
      const discovered = await input.mcpManager.discoverAllTools(input.mcpServers);
      if (discovered.tools.length > 0) {
        tools = discovered.tools;
        byCallName = discovered.byCallName;
        activeMcp = input.mcpManager;
      }
    } catch {
      // Unreachable MCP servers degrade gracefully.
    }
  }

  const system = buildSystemPrompt(
    input.postTitle,
    input.postType,
    input.markdown,
    input.contextPack,
    tools.map((t) => `${t.serverName}:${t.toolName}`),
    input.project,
  );
  const turns = formatHistory(input.history, input.userContent);

  let rawResult: {
    rawText: string;
    toolTraces: ChatToolTrace[];
    proposedToolCalls: ProposedToolCall[];
  };
  if (provider === "anthropic") {
    rawResult = await runAnthropicChat(
      input.settings,
      system,
      turns,
      tools,
      byCallName,
      activeMcp,
    );
  } else if (provider === "gemini") {
    rawResult = await runGeminiChat(
      input.settings,
      system,
      turns,
      tools,
      byCallName,
      activeMcp,
    );
  } else {
    rawResult = await runOpenAIChat(
      input.settings,
      system,
      turns,
      tools,
      byCallName,
      activeMcp,
    );
  }

  const parsed = parseChatProposals(rawResult.rawText);
  return {
    content: parsed.content,
    proposedEdits: parsed.proposedEdits,
    proposedResearchUpdates: parsed.proposedResearchUpdates,
    proposedToolCalls: rawResult.proposedToolCalls,
    toolTraces: rawResult.toolTraces,
  };
}
