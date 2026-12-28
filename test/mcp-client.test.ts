import { describe, expect, it } from "bun:test";
import {
  checkPinnedStaleness,
  deterministicDistill,
  hashContent,
  removePinnedSection,
  upsertPinnedSection,
} from "../daemon/context-pack.ts";
import { McpClientManager, type FetchFn } from "../daemon/mcp-client.ts";
import type { McpServerConfig } from "../shared/types.ts";

function makeStubMcpFetch(
  routes: Record<
    string,
    {
      status?: number;
      tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
      resources?: Array<{ uri: string; name: string; description?: string }>;
      callTool?: (name: string, args: Record<string, unknown>) => { content: Array<{ type: string; text: string }>; isError?: boolean };
      readResource?: (uri: string) => { contents: Array<{ uri: string; text: string }> };
    }
  >,
): FetchFn {
  return async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const handler = routes[urlStr];
    if (!handler) throw new Error("fetch failed: ECONNREFUSED");
    if (handler.status && handler.status >= 400) {
      return new Response("error", { status: handler.status });
    }

    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const msg = JSON.parse(rawBody) as {
      id?: number | string;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown>; uri?: string };
    };
    const id = msg.id ?? 1;

    if (msg.method === "initialize") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: "stub-mcp", version: "1.0.0" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (msg.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }

    if (msg.method === "tools/list") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { tools: handler.tools ?? [] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (msg.method === "resources/list") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { resources: handler.resources ?? [] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (msg.method === "resources/read") {
      const uri = msg.params?.uri ?? "";
      const out = handler.readResource
        ? handler.readResource(uri)
        : { contents: [] };
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id, result: out }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (msg.method === "tools/call") {
      const name = msg.params?.name ?? "";
      const args = msg.params?.arguments ?? {};
      const out = handler.callTool
        ? handler.callTool(name, args)
        : { content: [{ type: "text", text: "{}" }] };
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id, result: out }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

const serverA: McpServerConfig = {
  id: "notes",
  name: "Notes",
  enabled: true,
  transport: "http",
  url: "http://127.0.0.1:41001/mcp",
  bearerToken: "tok-a",
};

const serverB: McpServerConfig = {
  id: "research",
  name: "Research",
  enabled: true,
  transport: "http",
  url: "http://127.0.0.1:41002/mcp",
};

describe("generic MCP client & context pack", () => {
  it("lists tools and resources, namespaces tools across servers, and detects hash staleness", async () => {
    let resourceText = "Initial note v1.";
    const fetchImpl = makeStubMcpFetch({
      [serverA.url!]: {
        tools: [{ name: "search", description: "Search notes", inputSchema: { type: "object" } }],
        resources: [{ uri: "note://intro", name: "Intro Note" }],
        readResource: () => ({ contents: [{ uri: "note://intro", text: resourceText }] }),
        callTool: () => ({ content: [{ type: "text", text: "Hit 1: 42% gain" }] }),
      },
      [serverB.url!]: {
        tools: [{ name: "search", description: "Search papers", inputSchema: { type: "object" } }],
        resources: [],
        callTool: () => ({ content: [{ type: "text", text: "Paper summary" }] }),
      },
    });

    const manager = new McpClientManager({ fetchImpl });

    const statuses = await manager.listStatuses([serverA, serverB]);
    expect(statuses).toHaveLength(2);
    expect(statuses[0].connected).toBe(true);
    expect(statuses[0].resources).toHaveLength(1);
    expect(statuses[1].connected).toBe(true);

    // Multi-server namespacing prevents tool name collisions ("search" on both)
    const discovered = await manager.discoverAllTools([serverA, serverB]);
    expect(discovered.tools).toHaveLength(2);
    expect(discovered.tools.map((t) => t.callName)).toEqual([
      "notes__search",
      "research__search",
    ]);

    // Hash-based staleness: fresh initially, stale after content changes
    const initialHash = hashContent(resourceText);
    const fresh = await checkPinnedStaleness(
      [
        {
          id: "res:notes:1",
          kind: "mcp-resource",
          title: "Intro Note",
          serverId: "notes",
          serverName: "Notes",
          resourceUri: "note://intro",
          sourceHash: initialHash,
        },
      ],
      [serverA],
      manager,
    );
    expect(fresh.reachable).toBe(true);
    expect(fresh.staleIds).toEqual([]);

    resourceText = "Updated note v2 with new stats.";
    const stale = await checkPinnedStaleness(
      [
        {
          id: "res:notes:1",
          kind: "mcp-resource",
          title: "Intro Note",
          serverId: "notes",
          serverName: "Notes",
          resourceUri: "note://intro",
          sourceHash: initialHash,
        },
      ],
      [serverA],
      manager,
    );
    expect(stale.staleIds).toEqual(["res:notes:1"]);
  });

  it("reports offline, 401, and 404 statuses cleanly", async () => {
    const manager = new McpClientManager({
      fetchImpl: makeStubMcpFetch({
        "http://127.0.0.1:41003/mcp": { status: 401 },
        "http://127.0.0.1:41004/mcp": { status: 404 },
      }),
    });

    const offline = await manager.getServerStatus({
      id: "off",
      name: "Offline",
      enabled: true,
      transport: "http",
      url: "http://127.0.0.1:49999/mcp",
    });
    expect(offline.connected).toBe(false);
    expect(offline.error).toMatch(/offline|unreachable/i);

    const unauth = await manager.getServerStatus({
      id: "unauth",
      name: "Auth Server",
      enabled: true,
      transport: "http",
      url: "http://127.0.0.1:41003/mcp",
    });
    expect(unauth.connected).toBe(false);
    expect(unauth.error).toMatch(/401|unauthorized/i);

    const missing = await manager.getServerStatus({
      id: "missing",
      name: "Missing Server",
      enabled: true,
      transport: "http",
      url: "http://127.0.0.1:41004/mcp",
    });
    expect(missing.connected).toBe(false);
    expect(missing.error).toMatch(/404|not found/i);
  });

  it("distills deterministically and upserts/removes pinned sections without clobbering manual notes", () => {
    const raw = [
      "# Findings",
      "Writers keep full attention when Tab fills short clauses.",
      'In July 2026, Substack launched Pangram "Scan for AI text" checks.',
      "Retention jumped 18% when drafts stayed voice-faithful.",
    ].join("\n");
    const distilled = deterministicDistill("Findings", "Notes resource", raw);
    expect(distilled).toContain("Key claims");
    expect(distilled).toContain("Verbatim quotes & stats");
    expect(distilled).toContain("18%");

    const manual = "My handwritten thesis note.";
    const afterAdd = upsertPinnedSection(
      manual,
      "res:notes:abc",
      "Findings",
      "Notes resource",
      distilled,
    );
    expect(afterAdd).toContain("My handwritten thesis note.");
    expect(afterAdd).toContain('anvil:source id="res:notes:abc" start');

    const afterUpdate = upsertPinnedSection(
      afterAdd,
      "res:notes:abc",
      "Findings",
      "Notes resource",
      "#### Key claims\n- Updated claim.",
    );
    expect(afterUpdate).toContain("My handwritten thesis note.");
    expect(afterUpdate).toContain("Updated claim.");
    expect(afterUpdate.match(/anvil:source id="res:notes:abc" start/g)).toHaveLength(1);

    const afterRemove = removePinnedSection(afterUpdate, "res:notes:abc");
    expect(afterRemove.trim()).toBe("My handwritten thesis note.");
  });

  it("pools MCP sessions, reconnects on config changes, propagates readOnly, and closes cleanly", async () => {
    let initCount = 0;
    let lastAuth = "";
    const baseFetch = makeStubMcpFetch({
      [serverA.url!]: {
        tools: [
          {
            name: "read_note",
            description: "Read a note",
            inputSchema: { type: "object" },
            annotations: { readOnlyHint: true },
          } as { name: string; description: string; inputSchema: Record<string, unknown> },
          {
            name: "write_note",
            description: "Write a note",
            inputSchema: { type: "object" },
          },
        ],
        resources: [{ uri: "note://one", name: "One" }],
        readResource: () => ({ contents: [{ uri: "note://one", text: "Hello" }] }),
        callTool: () => ({ content: [{ type: "text", text: "ok" }] }),
      },
    });
    const fetchImpl: FetchFn = async (input, init) => {
      const headers = new Headers(init?.headers);
      lastAuth = headers.get("authorization") ?? "";
      if (typeof init?.body === "string" && init.body.includes('"method":"initialize"')) {
        initCount += 1;
      }
      return baseFetch(input, init);
    };

    const manager = new McpClientManager({ fetchImpl });
    await manager.getServerStatus(serverA);
    await manager.readResource(serverA, "note://one");
    await manager.callTool(serverA, "read_note", {});
    expect(initCount).toBe(1);

    const discovered = await manager.discoverAllTools([serverA]);
    expect(discovered.tools.find((t) => t.toolName === "read_note")?.readOnly).toBe(true);
    expect(discovered.tools.find((t) => t.toolName === "write_note")?.readOnly).toBe(false);
    expect(initCount).toBe(1);

    // Config fingerprint change (new bearerToken) invalidates and reconnects
    const rotated = { ...serverA, bearerToken: "tok-b" };
    await manager.callTool(rotated, "read_note", {});
    expect(initCount).toBe(2);
    expect(lastAuth).toBe("Bearer tok-b");

    await manager.closeAll();
    await manager.readResource(rotated, "note://one");
    expect(initCount).toBe(3);
  });
});
