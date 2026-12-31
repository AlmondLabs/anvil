import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type {
  McpResourceInfo,
  McpServerConfig,
  McpServerStatus,
  McpToolInfo,
} from "../shared/types.ts";

export type FetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface NamespacedMcpTool {
  callName: string;
  serverId: string;
  serverName: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

export interface McpClientManagerOptions {
  timeoutMs?: number;
  idleTtlMs?: number;
  fetchImpl?: FetchFn;
}

interface PooledSession {
  serverId: string;
  fingerprint: string;
  client: Client;
  transport: StreamableHTTPClientTransport | StdioClientTransport;
  lastUsedAt: number;
  closed: boolean;
  lastHttpStatus?: number;
}

function serverFingerprint(server: McpServerConfig): string {
  return JSON.stringify({
    transport: server.transport,
    url: server.url?.trim() ?? "",
    bearerToken: server.bearerToken?.trim() ?? "",
    headers: server.headers
      ? Object.entries(server.headers).sort(([a], [b]) => a.localeCompare(b))
      : [],
    command: server.command?.trim() ?? "",
    args: server.args ?? [],
    env: server.env
      ? Object.entries(server.env).sort(([a], [b]) => a.localeCompare(b))
      : [],
    cwd: server.cwd?.trim() ?? "",
  });
}

function formatError(
  server: McpServerConfig,
  err: unknown,
  httpStatus?: number,
): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (httpStatus === 401 || /\b401\b|unauthorized/i.test(msg)) {
    return `Unauthorized (401) — check Bearer token or headers for "${server.name}".`;
  }
  if (httpStatus === 404 || /\b404\b|not found/i.test(msg)) {
    return `Endpoint not found (404) at ${server.url ?? server.name}.`;
  }
  if (/ECONNREFUSED|fetch failed|abort|timed? out/i.test(msg)) {
    return `"${server.name}" is offline or unreachable.`;
  }
  if (/ENOENT/i.test(msg) && server.transport === "stdio") {
    return `Command not found for "${server.name}": ${server.command ?? ""}`;
  }
  return msg;
}

function extractTextContent(result: unknown): { text: string; isError: boolean } {
  if (!result || typeof result !== "object") {
    return { text: "", isError: false };
  }
  const obj = result as {
    content?: Array<{ type?: string; text?: string; data?: string }>;
    isError?: boolean;
  };
  const text = (obj.content ?? [])
    .map((c) => {
      if (!c) return "";
      if (c.type === "text" && typeof c.text === "string") return c.text;
      if (typeof c.text === "string") return c.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
  return { text, isError: obj.isError === true };
}

function extractResourceText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const obj = result as {
    contents?: Array<{ text?: string; blob?: string; mimeType?: string }>;
  };
  return (obj.contents ?? [])
    .map((item) => {
      if (typeof item.text === "string") return item.text;
      if (typeof item.blob === "string") {
        try {
          return Buffer.from(item.blob, "base64").toString("utf8");
        } catch {
          return "";
        }
      }
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
}

const MAX_TOOL_CALL_NAME = 64;

function safeSegment(raw: string, maxLen = 24, fallback = "mcp"): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, maxLen) || fallback;
}

export class McpClientManager {
  private readonly timeoutMs: number;
  private readonly idleTtlMs: number;
  private readonly fetchImpl?: FetchFn;
  private readonly pool = new Map<string, PooledSession>();
  private readonly connecting = new Map<string, Promise<PooledSession>>();

  constructor(options?: McpClientManagerOptions) {
    this.timeoutMs = options?.timeoutMs ?? 6000;
    this.idleTtlMs = options?.idleTtlMs ?? 300_000;
    this.fetchImpl = options?.fetchImpl;
  }

  private async closeSession(session: PooledSession): Promise<void> {
    if (session.closed) return;
    session.closed = true;
    if (this.pool.get(session.serverId) === session) {
      this.pool.delete(session.serverId);
    }
    await session.client.close().catch(() => {});
    await session.transport.close().catch(() => {});
  }

  async invalidate(serverId?: string): Promise<void> {
    if (serverId) {
      const existing = this.pool.get(serverId);
      if (existing) await this.closeSession(existing);
      return;
    }
    await this.closeAll();
  }

  async closeAll(): Promise<void> {
    const sessions = Array.from(this.pool.values());
    this.pool.clear();
    await Promise.all(sessions.map((s) => this.closeSession(s)));
  }

  async syncServers(servers: McpServerConfig[]): Promise<void> {
    const byId = new Map(servers.map((s) => [s.id, s]));
    const stale: PooledSession[] = [];
    for (const [id, session] of this.pool.entries()) {
      const next = byId.get(id);
      if (!next || !next.enabled || serverFingerprint(next) !== session.fingerprint) {
        stale.push(session);
      }
    }
    await Promise.all(stale.map((s) => this.closeSession(s)));
  }

  private async connectSession(
    server: McpServerConfig,
    fingerprint: string,
  ): Promise<PooledSession> {
    const sessionRef: { current: PooledSession | null } = { current: null };
    let transport: StreamableHTTPClientTransport | StdioClientTransport;

    if (server.transport === "stdio") {
      if (!server.command?.trim()) {
        throw new Error(`MCP server "${server.name}" has no command configured.`);
      }
      const env: Record<string, string> = {};
      for (const [key, val] of Object.entries(process.env)) {
        if (val !== undefined) env[key] = val;
      }
      if (server.env) {
        for (const [key, val] of Object.entries(server.env)) {
          env[key] = val;
        }
      }
      transport = new StdioClientTransport({
        command: server.command.trim(),
        args: server.args ?? [],
        env,
        cwd: server.cwd?.trim() || undefined,
        stderr: "pipe",
      });
    } else {
      const url = server.url?.trim() ?? "";
      if (!url) {
        throw new Error(`MCP server "${server.name}" has no URL configured.`);
      }
      const headers: Record<string, string> = { ...(server.headers ?? {}) };
      if (server.bearerToken?.trim()) {
        headers.Authorization = `Bearer ${server.bearerToken.trim()}`;
      }

      const baseFetch: FetchFn = this.fetchImpl ?? globalThis.fetch;
      const timeoutFetch: FetchFn = async (input, init) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        const upstreamSignal = init?.signal;
        const onUpstreamAbort = () => controller.abort();
        if (upstreamSignal) {
          if (upstreamSignal.aborted) controller.abort();
          else upstreamSignal.addEventListener("abort", onUpstreamAbort, { once: true });
        }
        try {
          const res = await baseFetch(input, { ...init, signal: controller.signal });
          if (sessionRef.current) sessionRef.current.lastHttpStatus = res.status;
          return res;
        } finally {
          clearTimeout(timer);
          upstreamSignal?.removeEventListener("abort", onUpstreamAbort);
        }
      };

      transport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
        fetch: timeoutFetch as typeof fetch,
      });
    }

    const client = new Client(
      { name: "anvil", version: "0.1.0" },
      { capabilities: {} },
    );

    const session: PooledSession = {
      serverId: server.id,
      fingerprint,
      client,
      transport,
      lastUsedAt: Date.now(),
      closed: false,
    };
    sessionRef.current = session;

    const prevOnClose = client.onclose;
    client.onclose = () => {
      session.closed = true;
      if (this.pool.get(server.id) === session) {
        this.pool.delete(server.id);
      }
      prevOnClose?.();
    };

    try {
      await client.connect(transport);
      this.pool.set(server.id, session);
      return session;
    } catch (err) {
      await this.closeSession(session);
      if (session.lastHttpStatus === 401 || session.lastHttpStatus === 404) {
        throw new Error(formatError(server, err, session.lastHttpStatus));
      }
      throw new Error(formatError(server, err));
    }
  }

  private async getOrConnect(
    server: McpServerConfig,
  ): Promise<{ session: PooledSession; reused: boolean }> {
    const fingerprint = serverFingerprint(server);
    const existing = this.pool.get(server.id);
    if (existing) {
      const expired = Date.now() - existing.lastUsedAt > this.idleTtlMs;
      if (!existing.closed && !expired && existing.fingerprint === fingerprint) {
        existing.lastUsedAt = Date.now();
        return { session: existing, reused: true };
      }
      await this.closeSession(existing);
    }

    const inflight = this.connecting.get(server.id);
    if (inflight) {
      const session = await inflight;
      if (!session.closed && session.fingerprint === fingerprint) {
        session.lastUsedAt = Date.now();
        return { session, reused: true };
      }
      await this.closeSession(session);
    }

    const promise = this.connectSession(server, fingerprint);
    this.connecting.set(server.id, promise);
    try {
      const session = await promise;
      return { session, reused: false };
    } finally {
      if (this.connecting.get(server.id) === promise) {
        this.connecting.delete(server.id);
      }
    }
  }

  private async withServerClient<T>(
    server: McpServerConfig,
    fn: (client: Client) => Promise<T>,
  ): Promise<T> {
    const { session, reused } = await this.getOrConnect(server);
    session.lastHttpStatus = undefined;
    try {
      const out = await fn(session.client);
      session.lastUsedAt = Date.now();
      return out;
    } catch (err) {
      if (!reused) {
        if (session.lastHttpStatus === 401 || session.lastHttpStatus === 404) {
          throw new Error(formatError(server, err, session.lastHttpStatus));
        }
        throw new Error(formatError(server, err));
      }
      // Retry once with a fresh connection when a pooled session went stale.
      await this.closeSession(session);
      const fresh = await this.getOrConnect(server);
      fresh.session.lastHttpStatus = undefined;
      try {
        const out = await fn(fresh.session.client);
        fresh.session.lastUsedAt = Date.now();
        return out;
      } catch (retryErr) {
        await this.closeSession(fresh.session);
        if (
          fresh.session.lastHttpStatus === 401 ||
          fresh.session.lastHttpStatus === 404
        ) {
          throw new Error(formatError(server, retryErr, fresh.session.lastHttpStatus));
        }
        throw new Error(formatError(server, retryErr));
      }
    }
  }

  async getServerStatus(server: McpServerConfig): Promise<McpServerStatus> {
    if (!server.enabled) {
      return {
        id: server.id,
        name: server.name,
        enabled: false,
        transport: server.transport,
        connected: false,
        tools: [],
        resources: [],
      };
    }

    try {
      const { tools, resources } = await this.withServerClient(
        server,
        async (client) => {
          const toolRes = await client.listTools();
          const tools: McpToolInfo[] = (toolRes.tools ?? []).map((t) => ({
            name: t.name,
            description: t.description ?? "",
            inputSchema:
              t.inputSchema && typeof t.inputSchema === "object"
                ? (t.inputSchema as Record<string, unknown>)
                : { type: "object", properties: {} },
            readOnly:
              t.annotations && typeof t.annotations.readOnlyHint === "boolean"
                ? t.annotations.readOnlyHint
                : undefined,
          }));

          let resources: McpResourceInfo[] = [];
          try {
            const resourceRes = await client.listResources();
            resources = (resourceRes.resources ?? []).map((r) => ({
              uri: r.uri,
              name: r.name,
              description: r.description,
              mimeType: r.mimeType,
            }));
          } catch {
            // Many MCP servers implement tools without resources — ignore cleanly.
          }

          return { tools, resources };
        },
      );

      return {
        id: server.id,
        name: server.name,
        enabled: true,
        transport: server.transport,
        connected: true,
        tools,
        resources,
      };
    } catch (err) {
      return {
        id: server.id,
        name: server.name,
        enabled: true,
        transport: server.transport,
        connected: false,
        tools: [],
        resources: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listStatuses(servers: McpServerConfig[]): Promise<McpServerStatus[]> {
    return Promise.all(servers.map((server) => this.getServerStatus(server)));
  }

  async callTool(
    server: McpServerConfig,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ text: string; isError: boolean }> {
    return this.withServerClient(server, async (client) => {
      const result = await client.callTool({ name, arguments: args });
      return extractTextContent(result);
    });
  }

  async readResource(server: McpServerConfig, uri: string): Promise<string> {
    return this.withServerClient(server, async (client) => {
      const result = await client.readResource({ uri });
      return extractResourceText(result);
    });
  }

  async discoverAllTools(servers: McpServerConfig[]): Promise<{
    tools: NamespacedMcpTool[];
    byCallName: Map<
      string,
      { server: McpServerConfig; toolName: string; readOnly: boolean }
    >;
  }> {
    const enabled = servers.filter((s) => s.enabled);
    const statuses = await this.listStatuses(enabled);
    const serverById = new Map(enabled.map((s) => [s.id, s]));

    const tools: NamespacedMcpTool[] = [];
    const byCallName = new Map<
      string,
      { server: McpServerConfig; toolName: string; readOnly: boolean }
    >();

    for (const status of statuses) {
      if (!status.connected) continue;
      const server = serverById.get(status.id);
      if (!server) continue;
      const prefix = safeSegment(server.id, 24, "mcp");
      for (const tool of status.tools) {
        const safeName = safeSegment(tool.name, MAX_TOOL_CALL_NAME, "tool");
        const base = `${prefix}__${safeName}`;
        let callName = base.slice(0, MAX_TOOL_CALL_NAME);
        let suffix = 2;
        while (byCallName.has(callName)) {
          const tag = `_${suffix}`;
          callName = `${base.slice(0, MAX_TOOL_CALL_NAME - tag.length)}${tag}`;
          suffix += 1;
        }
        const readOnly = tool.readOnly === true;
        tools.push({
          callName,
          serverId: server.id,
          serverName: server.name,
          toolName: tool.name,
          description: `[${server.name}] ${tool.description}`.trim(),
          inputSchema: tool.inputSchema,
          readOnly,
        });
        byCallName.set(callName, { server, toolName: tool.name, readOnly });
      }
    }

    return { tools, byCallName };
  }
}
