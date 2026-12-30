import { useState } from "react";
import { Pencil, Plus, Trash2, Upload } from "lucide-react";
import type {
  McpServerConfig,
  McpTransportKind,
  SecretStatus,
} from "../../../../shared/types.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Input, Textarea } from "../ui/input.tsx";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { SimpleTooltip } from "../ui/tooltip.tsx";

function slugifyId(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || `mcp-${Date.now()}`
  );
}

function parsePairs(text: string, sep: "=" | ":"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(sep);
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function formatPairs(
  pairs: Record<string, string> | undefined,
  sep: "=" | ":",
): string {
  if (!pairs) return "";
  return Object.entries(pairs)
    .map(([k, v]) => `${k}${sep === ":" ? ": " : "="}${v}`)
    .join("\n");
}

export interface ServerDraft {
  id: string;
  isNew: boolean;
  name: string;
  enabled: boolean;
  transport: McpTransportKind;
  url: string;
  bearerToken: string;
  headersText: string;
  command: string;
  argsText: string;
  envText: string;
  cwd: string;
}

function emptyServerDraft(): ServerDraft {
  return {
    id: "",
    isNew: true,
    name: "",
    enabled: true,
    transport: "http",
    url: "",
    bearerToken: "",
    headersText: "",
    command: "",
    argsText: "",
    envText: "",
    cwd: "",
  };
}

function toServerDraft(s: McpServerConfig): ServerDraft {
  return {
    id: s.id,
    isNew: false,
    name: s.name,
    enabled: s.enabled,
    transport: s.transport,
    url: s.url ?? "",
    bearerToken: s.bearerToken ?? "",
    headersText: formatPairs(s.headers, ":"),
    command: s.command ?? "",
    argsText: (s.args ?? []).join("\n"),
    envText: formatPairs(s.env, "="),
    cwd: s.cwd ?? "",
  };
}

interface McpServersSectionProps {
  mcpServers: McpServerConfig[];
  secretStatus: SecretStatus;
  clearMcpIds: Set<string>;
  serverForm: ServerDraft | null;
  importOpen: boolean;
  onChangeServerForm: (form: ServerDraft | null) => void;
  onChangeImportOpen: (open: boolean) => void;
  onChangeServers: (servers: McpServerConfig[]) => void;
  onMarkClearMcpId: (id: string) => void;
  onUnmarkClearMcpId: (id: string) => void;
}

export function McpServersSection({
  mcpServers,
  secretStatus,
  clearMcpIds,
  serverForm,
  importOpen,
  onChangeServerForm,
  onChangeImportOpen,
  onChangeServers,
  onMarkClearMcpId,
  onUnmarkClearMcpId,
}: McpServersSectionProps) {
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [pendingRemove, setPendingRemove] = useState<McpServerConfig | null>(
    null,
  );

  const commitServerForm = () => {
    if (!serverForm) return;
    const name = serverForm.name.trim();
    if (!name) return;

    let id = serverForm.id;
    if (serverForm.isNew) {
      const base = slugifyId(name);
      const existingIds = new Set(mcpServers.map((s) => s.id));
      id = base;
      let n = 2;
      while (existingIds.has(id)) {
        id = `${base}-${n}`;
        n += 1;
      }
    }

    const headers = parsePairs(serverForm.headersText, ":");
    const env = parsePairs(serverForm.envText, "=");
    const args = serverForm.argsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const nextServer: McpServerConfig =
      serverForm.transport === "http"
        ? {
            id,
            name,
            enabled: serverForm.enabled,
            transport: "http",
            url: serverForm.url.trim(),
            bearerToken: serverForm.bearerToken.trim(),
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
          }
        : {
            id,
            name,
            enabled: serverForm.enabled,
            transport: "stdio",
            command: serverForm.command.trim(),
            ...(args.length > 0 ? { args } : {}),
            ...(Object.keys(env).length > 0 ? { env } : {}),
            ...(serverForm.cwd.trim() ? { cwd: serverForm.cwd.trim() } : {}),
          };

    onChangeServers(
      serverForm.isNew
        ? [...mcpServers, nextServer]
        : mcpServers.map((s) => (s.id === id ? nextServer : s)),
    );
    if (serverForm.bearerToken.trim().length > 0) {
      onUnmarkClearMcpId(id);
    }
    onChangeServerForm(null);
  };

  const handleImportJson = () => {
    setImportError(null);
    try {
      const parsed = JSON.parse(importText) as {
        mcpServers?: Record<string, unknown>;
      };
      const entries = parsed.mcpServers ?? (parsed as Record<string, unknown>);
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
        setImportError('Expected JSON with an "mcpServers" object.');
        return;
      }

      const added: McpServerConfig[] = [];
      const existingIds = new Set(mcpServers.map((s) => s.id));
      for (const [name, cfg] of Object.entries(entries)) {
        if (!cfg || typeof cfg !== "object") continue;
        const spec = cfg as {
          url?: string;
          headers?: Record<string, string>;
          command?: string;
          args?: string[];
          env?: Record<string, string>;
          cwd?: string;
        };
        const base = slugifyId(name);
        let id = base;
        let n = 2;
        while (existingIds.has(id)) {
          id = `${base}-${n}`;
          n += 1;
        }
        existingIds.add(id);

        if (typeof spec.url === "string" && spec.url.trim()) {
          const headers = { ...(spec.headers ?? {}) };
          let bearerToken = "";
          for (const [k, v] of Object.entries(headers)) {
            if (k.toLowerCase() === "authorization" && /^bearer\s+/i.test(v)) {
              bearerToken = v.replace(/^bearer\s+/i, "").trim();
              delete headers[k];
            }
          }
          added.push({
            id,
            name,
            enabled: true,
            transport: "http",
            url: spec.url.trim(),
            bearerToken,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
          });
        } else if (typeof spec.command === "string" && spec.command.trim()) {
          added.push({
            id,
            name,
            enabled: true,
            transport: "stdio",
            command: spec.command.trim(),
            ...(Array.isArray(spec.args) && spec.args.length > 0
              ? { args: spec.args }
              : {}),
            ...(spec.env && Object.keys(spec.env).length > 0
              ? { env: spec.env }
              : {}),
            ...(typeof spec.cwd === "string" && spec.cwd.trim()
              ? { cwd: spec.cwd.trim() }
              : {}),
          });
        }
      }

      if (added.length === 0) {
        setImportError("No valid HTTP or stdio MCP server entries found.");
        return;
      }
      onChangeServers([...mcpServers, ...added]);
      setImportText("");
      onChangeImportOpen(false);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : "Invalid JSON");
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <p className="text-[13px] text-ink-secondary">
          Connect any Streamable HTTP or local stdio MCP server for Context
          Packs and Editorial Chat tools. Tools not marked read-only require
          approval in chat.
        </p>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              onChangeImportOpen(!importOpen);
              onChangeServerForm(null);
            }}
          >
            <Upload className="h-3.5 w-3.5" />
            Import JSON
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              onChangeServerForm(emptyServerDraft());
              onChangeImportOpen(false);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            Add Server
          </Button>
        </div>
      </div>

      {mcpServers.length === 0 && !serverForm && !importOpen && (
        <div className="rounded-[8px] border border-dashed border-border-strong px-4 py-6 text-center text-[13px] text-ink-secondary">
          No MCP servers configured yet. Click <strong>Add Server</strong> or
          import any standard{" "}
          <code className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] text-[#eb5757]">
            mcpServers
          </code>{" "}
          JSON block.
        </div>
      )}

      {mcpServers.length > 0 && (
        <div className="divide-y divide-[rgba(55,53,47,0.08)] rounded-[8px] border border-[rgba(55,53,47,0.12)]">
          {mcpServers.map((server) => {
            const hasToken =
              secretStatus.mcpServers[server.id] && !clearMcpIds.has(server.id);
            return (
              <div
                key={server.id}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <Checkbox
                    checked={server.enabled}
                    aria-label={`Enable ${server.name}`}
                    onCheckedChange={(checked) =>
                      onChangeServers(
                        mcpServers.map((s) =>
                          s.id === server.id
                            ? { ...s, enabled: Boolean(checked) }
                            : s,
                        ),
                      )
                    }
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-ink">
                        {server.name}
                      </span>
                      <Badge
                        tone="neutral"
                        shape="tag"
                        className="font-mono text-[9.5px] uppercase"
                      >
                        {server.transport}
                      </Badge>
                      {hasToken && (
                        <Badge tone="success" shape="tag" className="text-[9.5px]">
                          token saved
                        </Badge>
                      )}
                    </div>
                    <div className="truncate font-mono text-[11px] text-ink-muted">
                      {server.transport === "http"
                        ? server.url
                        : [server.command, ...(server.args ?? [])].join(" ")}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <SimpleTooltip label="Edit server">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Edit ${server.name}`}
                      onClick={() => {
                        onChangeServerForm(toServerDraft(server));
                        onChangeImportOpen(false);
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                  </SimpleTooltip>
                  <SimpleTooltip label="Remove server">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${server.name}`}
                      onClick={() => setPendingRemove(server)}
                      className="text-ink-muted hover:text-danger-solid"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </SimpleTooltip>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {importOpen && (
        <div className="space-y-2.5 rounded-[8px] border border-[rgba(55,53,47,0.14)] bg-surface-sidebar p-3.5">
          <div className="text-[12px] font-medium text-ink">
            Paste standard{" "}
            <code className="rounded bg-white px-1 font-mono text-[11px] text-[#eb5757]">
              {'{"mcpServers": { ... }}'}
            </code>{" "}
            JSON
          </div>
          <Textarea
            variant="default"
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            rows={6}
            placeholder={
              '{\n  "mcpServers": {\n    "my-server": {\n      "url": "http://127.0.0.1:41414/mcp",\n      "headers": { "Authorization": "Bearer ..." }\n    }\n  }\n}'
            }
            className="font-mono text-[11.5px]"
          />
          {importError && (
            <p className="text-[11.5px] text-danger-solid">{importError}</p>
          )}
          <div className="flex justify-end gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onChangeImportOpen(false)}
            >
              Cancel
            </Button>
            <Button variant="primary" size="sm" onClick={handleImportJson}>
              Import
            </Button>
          </div>
        </div>
      )}

      {serverForm && (
        <div className="space-y-3 rounded-[8px] border border-[rgba(55,53,47,0.14)] bg-surface-sidebar p-4">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-semibold text-ink">
              {serverForm.isNew ? "Add MCP Server" : `Edit ${serverForm.name}`}
            </span>
            <Tabs
              value={serverForm.transport}
              onValueChange={(v) =>
                onChangeServerForm({
                  ...serverForm,
                  transport: v as McpTransportKind,
                })
              }
            >
              <TabsList className="bg-active">
                <TabsTrigger value="http" className="py-0.5 text-[10.5px] uppercase">
                  http
                </TabsTrigger>
                <TabsTrigger value="stdio" className="py-0.5 text-[10.5px] uppercase">
                  stdio
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          <label className="block space-y-1">
            <span className="text-[11.5px] font-medium text-ink-secondary">
              Name
            </span>
            <Input
              value={serverForm.name}
              onChange={(e) =>
                onChangeServerForm({ ...serverForm, name: e.target.value })
              }
              placeholder="My Research Server"
            />
          </label>

          {serverForm.transport === "http" ? (
            <div className="space-y-2.5">
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium text-ink-secondary">
                  Streamable HTTP URL
                </span>
                <Input
                  value={serverForm.url}
                  onChange={(e) =>
                    onChangeServerForm({ ...serverForm, url: e.target.value })
                  }
                  placeholder="http://127.0.0.1:41414/mcp"
                  className="font-mono text-[12px]"
                />
              </label>
              <label className="block space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-medium text-ink-secondary">
                    Bearer Token (optional, Keychain)
                  </span>
                  {!serverForm.isNew &&
                    secretStatus.mcpServers[serverForm.id] &&
                    !clearMcpIds.has(serverForm.id) && (
                      <button
                        type="button"
                        onClick={() => onMarkClearMcpId(serverForm.id)}
                        className="text-[10.5px] font-medium text-danger-solid hover:underline"
                      >
                        Clear saved
                      </button>
                    )}
                </div>
                <Input
                  type="password"
                  value={serverForm.bearerToken}
                  onChange={(e) =>
                    onChangeServerForm({
                      ...serverForm,
                      bearerToken: e.target.value,
                    })
                  }
                  placeholder={
                    !serverForm.isNew &&
                    secretStatus.mcpServers[serverForm.id] &&
                    !clearMcpIds.has(serverForm.id)
                      ? "Saved in Keychain — enter to replace"
                      : "Optional Bearer token"
                  }
                  className="font-mono text-[12px]"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium text-ink-secondary">
                  Extra Headers (one `Key: Value` per line)
                </span>
                <Textarea
                  variant="default"
                  value={serverForm.headersText}
                  onChange={(e) =>
                    onChangeServerForm({
                      ...serverForm,
                      headersText: e.target.value,
                    })
                  }
                  rows={2}
                  className="font-mono text-[11.5px]"
                />
              </label>
            </div>
          ) : (
            <div className="space-y-2.5">
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium text-ink-secondary">
                  Command
                </span>
                <Input
                  value={serverForm.command}
                  onChange={(e) =>
                    onChangeServerForm({
                      ...serverForm,
                      command: e.target.value,
                    })
                  }
                  placeholder="npx"
                  className="font-mono text-[12px]"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium text-ink-secondary">
                  Args (one per line)
                </span>
                <Textarea
                  variant="default"
                  value={serverForm.argsText}
                  onChange={(e) =>
                    onChangeServerForm({
                      ...serverForm,
                      argsText: e.target.value,
                    })
                  }
                  rows={2}
                  className="font-mono text-[11.5px]"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium text-ink-secondary">
                  Env (one `KEY=VALUE` per line)
                </span>
                <Textarea
                  variant="default"
                  value={serverForm.envText}
                  onChange={(e) =>
                    onChangeServerForm({
                      ...serverForm,
                      envText: e.target.value,
                    })
                  }
                  rows={2}
                  className="font-mono text-[11.5px]"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium text-ink-secondary">
                  Working Directory (optional)
                </span>
                <Input
                  value={serverForm.cwd}
                  onChange={(e) =>
                    onChangeServerForm({ ...serverForm, cwd: e.target.value })
                  }
                  className="font-mono text-[12px]"
                />
              </label>
            </div>
          )}

          <div className="flex justify-end gap-1.5 pt-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onChangeServerForm(null)}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!serverForm.name.trim()}
              onClick={commitServerForm}
            >
              {serverForm.isNew ? "Add" : "Update"}
            </Button>
          </div>
        </div>
      )}

      <AlertDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove MCP server “{pendingRemove?.name ?? ""}”?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This server will be removed when you save changes. Existing pinned
              snippets stay in your Context Packs.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              onClick={() => {
                if (pendingRemove) {
                  onChangeServers(
                    mcpServers.filter((s) => s.id !== pendingRemove.id),
                  );
                }
                setPendingRemove(null);
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
