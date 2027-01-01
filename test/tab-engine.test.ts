import { describe, expect, it } from "bun:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";
import {
  anchorLocalPrefix,
  buildBaseTabPrompt,
  buildTabPrompt,
  buildWarmPrefixPayload,
  cleanBaseCompletion,
  cleanCompletion,
  completeTab,
  shouldSkipCompletion,
  streamTabCompletion,
} from "../daemon/tab-engine.ts";
import {
  parseProposedEdits,
  runCritiqueChatWithMcp,
  type ChatStreamEvent,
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
    postTitle: "High-Craft Writing",
    docMarkdown: "## Thesis\n\nHigh-craft writing stays human.",
    prefix: "High-craft writing stays ",
    suffix: "",
    cursorOffset: 25,
    researchNotes: [
      {
        id: "n1",
        title: "Pangram Audit",
        markdown: "- Substack added Pangram AI scan in July 2026.",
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
    expect(built1.staticPrefix).toContain("## Reference Notes");
    expect(built1.staticPrefix).toContain("Pangram Audit");
    expect(built1.staticPrefix).not.toContain("Project Research");
    expect(built1.staticPrefix).not.toContain("Project Research Digest");
    expect(built1.documentSkeleton).toBe(built2.documentSkeleton);
    expect(built1.documentSkeleton).toContain("# High-Craft Writing");
    expect(built1.documentSkeleton).toContain("[ACTIVE BLOCK]");
    expect(built1.staticPrefix).not.toContain("Stable section.");
    expect(built1.dynamicTail).not.toContain("Recent Ideation Chat");
    expect(built1.dynamicTail).toContain("Title: High-Craft Writing");
    expect(built1.dynamicTail).toContain("<|cursor|>");

    const customSettings = {
      ...DEFAULT_SETTINGS,
      voiceProfile: {
        styleRules: "Use crisp concrete nouns.",
        excerpts: "My real sentence stays direct.",
        maxCompletionWords: 14,
      },
    };
    const customBuilt = buildTabPrompt(makeRequest(), customSettings);
    expect(customBuilt.staticPrefix).toContain("## Voice Profile");
    expect(customBuilt.staticPrefix).toContain("Use crisp concrete nouns.");
    expect(customBuilt.staticPrefix).toContain("My real sentence stays direct.");
    expect(customBuilt.voiceProfile.maxCompletionWords).toBe(14);
  });

  it("keeps Tier 2 skeleton and Tier 3 localPrefix anchored on block boundaries for long (>15k) documents", () => {
    const filler = Array.from(
      { length: 40 },
      (_, i) => `Section ${i}: ` + "Concise concrete prose keeps the reader engaged. ".repeat(10),
    );
    const active1 = "This active paragraph is evolving step by step.";
    const active2 = "This active paragraph is evolving step by step with extra words now.";
    const doc1 = [...filler.slice(0, 20), active1, ...filler.slice(20)].join("\n\n");
    const doc2 = [...filler.slice(0, 20), active2, ...filler.slice(20)].join("\n\n");
    expect(doc1.length).toBeGreaterThan(15_000);

    const b1 = buildTabPrompt(
      makeRequest({
        docMarkdown: doc1,
        editableRegionBefore: active1,
        prefix: [...filler.slice(0, 20), active1].join("\n\n"),
      }),
      DEFAULT_SETTINGS,
    );
    const b2 = buildTabPrompt(
      makeRequest({
        docMarkdown: doc2,
        editableRegionBefore: active2,
        prefix: [...filler.slice(0, 20), active2].join("\n\n"),
      }),
      DEFAULT_SETTINGS,
    );

    expect(b1.documentSkeleton).toBe(b2.documentSkeleton);
    expect(b1.documentSkeleton).toContain("[ACTIVE BLOCK]");
    expect(b1.documentSkeleton.length).toBeLessThanOrEqual(12_100);

    const p1 = [...filler.slice(0, 10), "Active start "].join("\n\n");
    const p2 = [...filler.slice(0, 10), "Active start with several newly typed words "].join("\n\n");
    const lp1 = anchorLocalPrefix(p1);
    const lp2 = anchorLocalPrefix(p2);
    expect(lp2.startsWith(lp1)).toBe(true);
    expect(lp1.startsWith("Section ")).toBe(true);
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
    expect(
      cleanCompletion("<think>internal reasoning</think>precision.", "clarity and ", 10),
    ).toBe("precision.");
    expect(
      cleanCompletion("<think>cut off before closing", "clarity and ", 10),
    ).toBe("");
  });

  it("builds pure-append Base prompts with Later Sections above Draft and cleans trailing spaces/suffix overlaps", () => {
    const req1 = makeRequest({
      prefix: "High-craft writing stays ",
      suffix: "\n\n## Conclusion\n\nKeep the voice yours.",
    });
    const req2 = makeRequest({
      prefix: "High-craft writing stays sharp and ",
      suffix: "\n\n## Conclusion\n\nKeep the voice yours.",
    });
    const b1 = buildBaseTabPrompt(req1, DEFAULT_SETTINGS);
    const b2 = buildBaseTabPrompt(req2, DEFAULT_SETTINGS);

    expect(b1.strippedTrailingSpace).toBe(true);
    expect(b1.prompt.endsWith("stays")).toBe(true);
    expect(b1.prompt.indexOf("### Later Sections")).toBeLessThan(
      b1.prompt.indexOf("### Draft"),
    );
    expect(b1.prompt).toContain("### Reference Notes");
    expect(b1.prompt).not.toContain("Project Research");
    expect(b1.prompt).toContain("### Draft\n# High-Craft Writing\n\n");
    expect(b2.prompt.startsWith(b1.prompt)).toBe(true);
    expect(b1.pinnedPrefix).toBe(b2.pinnedPrefix);
    expect(b1.prompt.startsWith(b1.pinnedPrefix)).toBe(true);
    expect(b2.prompt.startsWith(b2.pinnedPrefix)).toBe(true);

    expect(cleanBaseCompletion(" sharp.\nNext line", true, "", 10)).toBe("sharp.");
    expect(cleanBaseCompletion(" sharp.", false, "", 10)).toBe(" sharp.");
    expect(
      cleanBaseCompletion("pacing, which is why", true, ", which is why writers stop.", 10),
    ).toBe("pacing");
    expect(
      cleanBaseCompletion("pacing.", true, ", which is why writers stop.", 10),
    ).toBe("pacing");
  });

  it("routes mlx-local Base models through /v1/completions with trailing-space stripping", async () => {
    const origFetch = globalThis.fetch;
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    let seenBody: { prompt?: string; stop?: string[] } | null = null;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      seenBody = JSON.parse(String(init?.body ?? "{}")) as {
        prompt?: string;
        stop?: string[];
      };
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ text: " human" }] })}\n\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ text: " and sharp.\nignored" }],
                usage: { prompt_tokens_details: { cached_tokens: 42 } },
              })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    try {
      const settings = {
        ...DEFAULT_SETTINGS,
        inlineModel: {
          provider: "mlx-local" as const,
          model: "mlx-community/gemma-4-e2b-8bit",
          thinkingLevel: "off" as const,
        },
      };
      const deltas: string[] = [];
      const res = await streamTabCompletion(
        makeRequest({ prefix: "High-craft writing stays ", suffix: "" }),
        settings,
        (d) => deltas.push(d),
      );
      expect(seenUrl).toBe("http://127.0.0.1:42425/v1/completions");
      expect(seenBody!.prompt!.endsWith("stays")).toBe(true);
      expect(seenBody!.stop).toEqual(["\n"]);
      expect(Number(seenHeaders["x-anvil-pinned-prefix-chars"])).toBeGreaterThan(0);
      expect(res.suggestion).toBe("human and sharp.");
      expect(res.cachedInputTokens).toBe(42);
      expect(deltas.at(-1)).toBe("human and sharp.");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("returns no_api_key cleanly for unconfigured hosted providers", async () => {
    const res = await completeTab(makeRequest(), DEFAULT_SETTINGS);
    expect(res.suggestion).toBe("");
    expect(res.skippedReason).toBe("no_api_key");
  });

  it("builds warm-prefix payloads matching Base and Instruct Tab prefixes", () => {
    const req = makeRequest({
      docMarkdown: "## Intro\n\nParagraph one.\n\nActive paragraph growing",
      prefix: "## Intro\n\nParagraph one.\n\nActive paragraph growing",
      editableRegionBefore: "Active paragraph growing",
      suffix: "\n\n## Ending\n\nFinal thoughts.",
    });

    // Non-mlx-local returns null
    expect(buildWarmPrefixPayload(req, DEFAULT_SETTINGS)).toBeNull();

    // MLX Base matches buildBaseTabPrompt().pinnedPrefix byte-for-byte
    const baseSettings = {
      ...DEFAULT_SETTINGS,
      inlineModel: {
        provider: "mlx-local" as const,
        model: "Qwen/Qwen3.5-0.8B-Base",
        thinkingLevel: "off" as const,
      },
    };
    const baseWarm = buildWarmPrefixPayload(req, baseSettings);
    const builtBase = buildBaseTabPrompt(req, baseSettings);
    expect(baseWarm?.mode).toBe("base");
    if (baseWarm?.mode === "base") {
      expect(baseWarm.prompt).toBe(builtBase.pinnedPrefix);
    }

    // MLX Instruct returns system message matching [staticPrefix, documentSkeleton]
    const instSettings = {
      ...DEFAULT_SETTINGS,
      inlineModel: {
        provider: "mlx-local" as const,
        model: "mlx-community/gemma-4-e2b-it-OptiQ-4bit",
        thinkingLevel: "off" as const,
      },
    };
    const instWarm = buildWarmPrefixPayload(req, instSettings);
    const builtInst = buildTabPrompt(req, instSettings);
    expect(instWarm?.mode).toBe("instruct");
    if (instWarm?.mode === "instruct") {
      expect(instWarm.messages[0]?.role).toBe("system");
      expect(instWarm.messages[0]?.content).toBe(
        [builtInst.staticPrefix, builtInst.documentSkeleton]
          .filter(Boolean)
          .join("\n\n"),
      );
      expect(instWarm.chatTemplateKwargs).toEqual({ enable_thinking: false });
    }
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
        blocks: [{ blockIndex: 0, type: "paragraph", text: "Only one block." }],
        activeBlockIndex: 0,
        recentEdits: [{ timestamp: "2026-12-27T00:00:00Z", before: "a", after: "b" }],
      },
      DEFAULT_SETTINGS,
    );
    expect(single.suggestion).toBeNull();
    expect(single.skippedReason).toBe("single_block");

    const noKeyCmdK = await runCmdKEdit(
      {
        postId: "p1",
        postTitle: "Test Post",
        instruction: "Tighten",
        selectedText: "Some draft sentence.",
        docMarkdown: "Some draft sentence.",
      },
      DEFAULT_SETTINGS,
    );
    expect(noKeyCmdK.error).toMatch(/No API key/i);
  });

  it("includes postTitle and full reference notes in Next-Edit and Cmd+K prompts", async () => {
    const seenBodies: Array<{ system?: string; user?: string }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      seenBodies.push({
        system: body.messages?.find((m) => m.role === "system")?.content,
        user: body.messages?.find((m) => m.role === "user")?.content,
      });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"none": true}' } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const settings = {
        ...DEFAULT_SETTINGS,
        inlineModel: { provider: "openai-compatible" as const, model: "gpt-4.1-mini" },
        editorialModel: { provider: "openai-compatible" as const, model: "gpt-4.1-mini" },
        providerConfigs: {
          ...DEFAULT_SETTINGS.providerConfigs,
          "openai-compatible": {
            ...DEFAULT_SETTINGS.providerConfigs["openai-compatible"],
            apiKey: "sk-test",
          },
        },
      };

      await predictNextEdit(
        {
          postId: "p1",
          postTitle: "Driver Seat",
          blocks: [
            { blockIndex: 0, type: "paragraph", text: "First block." },
            { blockIndex: 1, type: "paragraph", text: "Second block." },
          ],
          activeBlockIndex: 0,
          recentEdits: [{ timestamp: "2026-12-27T00:00:00Z", before: "a", after: "b" }],
          researchNotes: [{ title: "Survey", markdown: "78% prefer clarity." }],
        },
        settings,
      );
      expect(seenBodies[0]?.system).toContain("## Reference Notes");
      expect(seenBodies[0]?.system).toContain("78% prefer clarity.");
      expect(seenBodies[0]?.system).not.toContain("Project Research");
      expect(seenBodies[0]?.user).toContain("Post title: Driver Seat");

      await runCmdKEdit(
        {
          postId: "p1",
          postTitle: "Driver Seat",
          instruction: "Tighten",
          selectedText: "First block.",
          docMarkdown: "First block.",
          researchNotes: [{ title: "Survey", markdown: "78% prefer clarity." }],
        },
        settings,
      );
      expect(seenBodies[1]?.system).toContain("## Reference Notes");
      expect(seenBodies[1]?.system).toContain("78% prefer clarity.");
      expect(seenBodies[1]?.system).not.toContain("Project Research");
      expect(seenBodies[1]?.user).toContain("Post title: Driver Seat");
      expect(seenBodies[1]?.user).not.toContain("Recent ideation chat");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("streams incremental tab completions and stops early on blank line", async () => {
    const origFetch = globalThis.fetch;
    const encoder = new TextEncoder();
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const chunks = [
              { choices: [{ delta: { content: "human " } }] },
              { choices: [{ delta: { content: "momentum." } }] },
              { choices: [{ delta: { content: "\n\nExtra paragraph ignored" } }] },
            ];
            for (const c of chunks) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(c)}\n\n`));
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )) as unknown as typeof fetch;

    try {
      const partials: string[] = [];
      const settings = {
        ...DEFAULT_SETTINGS,
        inlineModel: { provider: "openai-compatible" as const, model: "gpt-4.1-mini" },
        providerConfigs: {
          ...DEFAULT_SETTINGS.providerConfigs,
          "openai-compatible": {
            ...DEFAULT_SETTINGS.providerConfigs["openai-compatible"],
            apiKey: "sk-test",
          },
        },
      };
      const res = await streamTabCompletion(
        makeRequest(),
        settings,
        (p) => partials.push(p),
      );
      expect(partials.length).toBeGreaterThanOrEqual(2);
      expect(res.suggestion).toBe("human momentum.");
      expect(res.suggestion).not.toContain("Extra paragraph");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("runs durable pi-ai chat with structured propose_file_edit/write_file and MCP approval gating", async () => {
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
            inputSchema: { type: "object", properties: { q: { type: "string" } } },
            readOnly: true,
          },
          {
            callName: "srv__delete_note",
            serverId: "srv",
            serverName: "Srv",
            toolName: "delete_note",
            description: "Delete a note",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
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

    const faux = fauxProvider({
      provider: "faux-editorial",
      models: [{ id: "faux-editor" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("srv__search", { q: "thesis" }, { id: "tc1" }),
          fauxToolCall("srv__delete_note", { id: "n1" }, { id: "tc2" }),
          fauxToolCall(
            "propose_file_edit",
            {
              targetText: "Body",
              replacementText: "Sharper body",
              rationale: "More concrete",
            },
            { id: "tc3" },
          ),
          fauxToolCall(
            "write_file",
            {
              kind: "research",
              action: "create",
              title: "Key Finding",
              content: "- Saved fact",
              rationale: "Keep for companion post",
            },
            { id: "tc4" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([
        fauxText("Found context; proposed edit, research note, and awaiting delete approval."),
      ]),
    ]);

    const events: ChatStreamEvent[] = [];
    const settings = {
      ...DEFAULT_SETTINGS,
      editorialModel: { provider: "openai-compatible" as const, model: "gpt-4.1" },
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
      markdown: "Body",
      project: {
        id: "proj-test",
        name: "Test Project",
        researchNotes: [],
        siblingDrafts: [],
      },
      history: [],
      userContent: "Search, refine, and clean up",
      mcpManager: fakeMcp,
      mcpServers: settings.mcpServers,
      modelsOverride: {
        models,
        modelRef: { provider: "faux-editorial", modelId: "faux-editor" },
      },
      onEvent: (ev) => events.push(ev),
    });

    expect(calledTools).toEqual(["search"]);
    expect(res.toolTraces.map((t) => t.tool)).toContain("search");
    expect(res.toolTraces.map((t) => t.tool)).toContain("propose_file_edit");
    expect(res.toolTraces.every((t) => t.status === "done")).toBe(true);
    expect(events.some((e) => e.type === "tool_trace_update")).toBe(true);
    expect(res.proposedToolCalls).toHaveLength(1);
    expect(res.proposedToolCalls[0].toolName).toBe("delete_note");
    expect(res.proposedToolCalls[0].status).toBe("pending");
    expect(res.proposedEdits).toHaveLength(1);
    expect(res.proposedEdits[0].replacementText).toBe("Sharper body");
    expect(res.proposedResearchUpdates).toHaveLength(1);
    expect(res.proposedResearchUpdates[0].title).toBe("Key Finding");
    expect(res.content).toContain("awaiting delete approval");
    expect(events.some((e) => e.type === "proposed_edit")).toBe(true);
    expect(events.some((e) => e.type === "proposed_research")).toBe(true);
    expect(events.some((e) => e.type === "proposed_tool_call")).toBe(true);
    expect(events.some((e) => e.type === "tool_trace")).toBe(true);
  });
});
