import { describe, expect, it } from "bun:test";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";
import {
  buildTabPrompt,
  cleanCompletion,
  completeTab,
  shouldSkipCompletion,
} from "../daemon/tab-engine.ts";
import {
  parseProposedEdits,
  runCritiqueChatWithMcp,
} from "../daemon/chat-engine.ts";
import type { McpClientManager } from "../daemon/mcp-client.ts";
import {
  extractJsonObject,
  predictNextEdit,
  runCmdKEdit,
} from "../daemon/edit-engine.ts";
import type { TabCompletionRequest } from "../shared/types.ts";

function makeRequest(overrides?: Partial<TabCompletionRequest>): TabCompletionRequest {
  return {
    postId: "post-1",
    postType: "long-form",
    docMarkdown: "## Thesis\n\nHigh-craft writing stays human.",
    prefix: "High-craft writing stays ",
    suffix: "",
    cursorOffset: 25,
    contextPack: "- Substack added Pangram AI scan in July 2026.",
    recentChatTurns: [
      {
        id: "c1",
        role: "user",
        content: "Contrast Cursor Tab with full-draft generation.",
        createdAt: "2026-12-27T00:00:00.000Z",
      },
    ],
    recentEdits: [
      {
        timestamp: "2026-12-27T00:00:00.000Z",
        before: "fast writing",
        after: "high-craft writing",
      },
    ],
    cadence: "standard",
    ...overrides,
  };
}

describe("tab-engine", () => {
  it("skips when cadence is off, empty prefix, mid-word, or quiet mid-token", () => {
    expect(shouldSkipCompletion(makeRequest({ cadence: "off" }))).toBe("cadence_off");
    expect(shouldSkipCompletion(makeRequest({ prefix: "   " }))).toBe("empty_prefix");
    expect(
      shouldSkipCompletion(makeRequest({ prefix: "hel", suffix: "lo" })),
    ).toBe("mid_word");
    expect(
      shouldSkipCompletion(makeRequest({ cadence: "quiet", prefix: "hello" })),
    ).toBe("quiet_boundary");
    expect(
      shouldSkipCompletion(makeRequest({ cadence: "quiet", prefix: "hello " })),
    ).toBeNull();
  });

  it("keeps staticPrefix and documentSkeleton byte-identical while editing the active block", () => {
    const req1 = makeRequest({
      docMarkdown: "## Intro\n\nThis paragraph is actively changing right now.\n\n## Next\n\nStable section.",
      editableRegionBefore: "This paragraph is actively changing right now.",
      prefix: "This paragraph is actively changing right now.",
    });
    const req2 = makeRequest({
      docMarkdown: "## Intro\n\nThis paragraph is actively changing right now and growing.\n\n## Next\n\nStable section.",
      editableRegionBefore: "This paragraph is actively changing right now and growing.",
      prefix: "This paragraph is actively changing right now and growing.",
    });

    const built1 = buildTabPrompt(req1, DEFAULT_SETTINGS);
    const built2 = buildTabPrompt(req2, DEFAULT_SETTINGS);

    expect(built1.staticPrefix).toBe(built2.staticPrefix);
    expect(built1.documentSkeleton).toBe(built2.documentSkeleton);
    expect(built1.documentSkeleton).toContain("[ACTIVE BLOCK]");
    expect(built1.staticPrefix).not.toContain("Stable section.");
    expect(built1.dynamicTail).toContain("Contrast Cursor Tab");
    expect(built1.dynamicTail).toContain("<|cursor|>");

    const shortBuilt = buildTabPrompt(makeRequest({ postType: "short-form" }), DEFAULT_SETTINGS);
    expect(shortBuilt.staticPrefix).toContain("Short-form");
    expect(shortBuilt.voiceProfile.maxCompletionWords).toBe(14);
  });

  it("cleans echoed prefix overlaps, fences, quotes, and trims on clean boundaries", () => {
    expect(cleanCompletion("```text\nhuman-led.\n```", "stays ", 10)).toBe("human-led.");
    expect(cleanCompletion("  leading words", "stays ", 10)).toBe("leading words");
    expect(
      cleanCompletion("writing stays human.", "High-craft writing stays ", 10),
    ).toBe("human.");
    expect(
      cleanCompletion("one two three four. five six", "start ", 5),
    ).toBe("one two three four.");
    expect(cleanCompletion("<|cursor|>next.", "start ", 10)).toBe("next.");
  });

  it("returns no_api_key cleanly for unconfigured hosted providers", async () => {
    const res = await completeTab(makeRequest(), DEFAULT_SETTINGS);
    expect(res.suggestion).toBe("");
    expect(res.skippedReason).toBe("no_api_key");
  });

  it("parses anvil-edit blocks from critique chat without leaking raw JSON", () => {
    const raw = [
      "Your transition into §2 feels abrupt.",
      "```anvil-edit",
      '{"targetText":"Real essays rarely work that way.","replacementText":"Real essays are loops of revision.","rationale":"Sharper metaphor"}',
      "```",
      "Want me to check §3 too?",
    ].join("\n");

    const parsed = parseProposedEdits(raw);
    expect(parsed.proposedEdits).toHaveLength(1);
    expect(parsed.proposedEdits[0].targetText).toBe("Real essays rarely work that way.");
    expect(parsed.proposedEdits[0].replacementText).toBe("Real essays are loops of revision.");
    expect(parsed.content).not.toContain("anvil-edit");
    expect(parsed.content).toContain("Your transition into §2 feels abrupt.");
    expect(parsed.content).toContain("Want me to check §3 too?");
  });

  it("handles Next-Edit and Cmd+K guardrails and JSON extraction cleanly", async () => {
    expect(extractJsonObject<{ a: number }>("```json\n{\"a\": 42}\n```")).toEqual({ a: 42 });

    const single = await predictNextEdit(
      {
        postId: "p1",
        postType: "long-form",
        blocks: [{ blockIndex: 0, type: "paragraph", text: "Only one block." }],
        activeBlockIndex: 0,
        recentEdits: [{ timestamp: "2026-12-27T00:00:00Z", before: "a", after: "b" }],
        contextPack: "",
      },
      DEFAULT_SETTINGS,
    );
    expect(single.suggestion).toBeNull();
    expect(single.skippedReason).toBe("single_block");

    const noKeyCmdK = await runCmdKEdit(
      {
        postId: "p1",
        postType: "long-form",
        instruction: "Tighten",
        selectedText: "Some draft sentence.",
        docMarkdown: "Some draft sentence.",
        contextPack: "",
        recentChatTurns: [],
      },
      DEFAULT_SETTINGS,
    );
    expect(noKeyCmdK.error).toMatch(/No API key/i);
  });

  it("executes read-only MCP tools automatically and gates non-read-only tools behind approval cards", async () => {
    const calledTools: string[] = [];
    const fakeMcp = {
      discoverAllTools: async () => ({
        tools: [
          {
            callName: "srv__search",
            serverId: "srv",
            serverName: "Srv",
            toolName: "search",
            description: "Search notes",
            inputSchema: { type: "object" },
            readOnly: true,
          },
          {
            callName: "srv__delete_note",
            serverId: "srv",
            serverName: "Srv",
            toolName: "delete_note",
            description: "Delete a note",
            inputSchema: { type: "object" },
            readOnly: false,
          },
        ],
        byCallName: new Map([
          [
            "srv__search",
            {
              server: {
                id: "srv",
                name: "Srv",
                enabled: true,
                transport: "http" as const,
                url: "http://127.0.0.1:49999/mcp",
              },
              toolName: "search",
              readOnly: true,
            },
          ],
          [
            "srv__delete_note",
            {
              server: {
                id: "srv",
                name: "Srv",
                enabled: true,
                transport: "http" as const,
                url: "http://127.0.0.1:49999/mcp",
              },
              toolName: "delete_note",
              readOnly: false,
            },
          ],
        ]),
      }),
      callTool: async (_server: unknown, toolName: string) => {
        calledTools.push(toolName);
        return { text: `ran:${toolName}`, isError: false };
      },
    } as unknown as McpClientManager;

    const origFetch = globalThis.fetch;
    let round = 0;
    globalThis.fetch = (async () => {
      round += 1;
      if (round === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  tool_calls: [
                    {
                      id: "tc1",
                      function: { name: "srv__search", arguments: '{"q":"thesis"}' },
                    },
                    {
                      id: "tc2",
                      function: { name: "srv__delete_note", arguments: '{"id":"n1"}' },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Found context; awaiting approval to delete." } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const settings = {
        ...DEFAULT_SETTINGS,
        activeProvider: "openai-compatible" as const,
        providerConfigs: {
          ...DEFAULT_SETTINGS.providerConfigs,
          "openai-compatible": {
            ...DEFAULT_SETTINGS.providerConfigs["openai-compatible"],
            apiKey: "test-key",
          },
        },
        mcpServers: [
          {
            id: "srv",
            name: "Srv",
            enabled: true,
            transport: "http" as const,
            url: "http://127.0.0.1:49999/mcp",
          },
        ],
      };

      const res = await runCritiqueChatWithMcp({
        settings,
        postTitle: "Test",
        postType: "long-form",
        markdown: "Body",
        contextPack: "",
        history: [],
        userContent: "Search and clean up",
        mcpManager: fakeMcp,
        mcpServers: settings.mcpServers,
      });

      expect(calledTools).toEqual(["search"]);
      expect(res.toolTraces).toHaveLength(1);
      expect(res.toolTraces[0].tool).toBe("search");
      expect(res.proposedToolCalls).toHaveLength(1);
      expect(res.proposedToolCalls[0].toolName).toBe("delete_note");
      expect(res.proposedToolCalls[0].status).toBe("pending");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
