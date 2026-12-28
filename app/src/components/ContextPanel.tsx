import { useEffect, useState } from "react";
import {
  ExternalLink,
  Layers,
  Pin,
  Plug,
  Plus,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import type {
  ContextPackStaleStatus,
  McpResourceInfo,
  McpServerStatus,
  McpToolInfo,
  PinnedSource,
} from "../../../shared/types.ts";
import { apiMcpCallTool } from "../api.ts";

export type ContextScope = "project" | "draft";

interface PinSourceInput {
  kind: "mcp-resource" | "mcp-tool";
  title: string;
  serverId: string;
  resourceUri?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  rawText?: string;
}

interface ContextPanelProps {
  hasProject: boolean;
  projectName?: string;
  projectNoteCount?: number;
  distillingProject?: boolean;
  defaultScope: ContextScope;
  projectContextPack: string;
  projectPinnedSources: PinnedSource[];
  projectStaleStatus: ContextPackStaleStatus | null;
  draftContextPack: string;
  draftPinnedSources: PinnedSource[];
  draftStaleStatus: ContextPackStaleStatus | null;
  mcpStatuses: McpServerStatus[];
  refreshingPack: boolean;
  showDraftScope: boolean;
  onChangeProjectContextPack: (value: string) => void;
  onChangeDraftContextPack: (value: string) => void;
  onPinProjectSource: (input: PinSourceInput) => Promise<void>;
  onUnpinProjectSource: (sourceId: string) => Promise<void>;
  onRefreshProjectContextPack: () => Promise<void>;
  onDistillProject?: () => Promise<void>;
  onOpenProjectContextCanvas?: () => void;
  onPinDraftSource: (input: PinSourceInput) => Promise<void>;
  onUnpinDraftSource: (sourceId: string) => Promise<void>;
  onRefreshDraftContextPack: () => Promise<void>;
  onOpenMcpSettings: () => void;
  onClose: () => void;
}

export function ContextPanel({
  hasProject,
  projectName,
  projectNoteCount = 0,
  distillingProject = false,
  defaultScope,
  projectContextPack,
  projectPinnedSources,
  projectStaleStatus,
  draftContextPack,
  draftPinnedSources,
  draftStaleStatus,
  mcpStatuses,
  refreshingPack,
  showDraftScope,
  onChangeProjectContextPack,
  onChangeDraftContextPack,
  onPinProjectSource,
  onUnpinProjectSource,
  onRefreshProjectContextPack,
  onDistillProject,
  onOpenProjectContextCanvas,
  onPinDraftSource,
  onUnpinDraftSource,
  onRefreshDraftContextPack,
  onOpenMcpSettings,
  onClose,
}: ContextPanelProps) {
  const [scope, setScope] = useState<ContextScope>(defaultScope);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [selectedServerId, setSelectedServerId] = useState<string>("");
  const [selectedToolName, setSelectedToolName] = useState<string>("");
  const [toolArgsText, setToolArgsText] = useState("{}");
  const [toolRunning, setToolRunning] = useState(false);
  const [toolError, setToolError] = useState<string | null>(null);
  const [toolPreview, setToolPreview] = useState<{
    serverId: string;
    toolName: string;
    args: Record<string, unknown>;
    text: string;
  } | null>(null);
  const [pinningId, setPinningId] = useState<string | null>(null);

  useEffect(() => {
    setScope(defaultScope);
  }, [defaultScope, hasProject, showDraftScope]);

  const effectiveScope: ContextScope =
    hasProject && (scope === "project" || !showDraftScope) ? "project" : "draft";

  const contextPack =
    effectiveScope === "project" ? projectContextPack : draftContextPack;
  const pinnedSources =
    effectiveScope === "project" ? projectPinnedSources : draftPinnedSources;
  const staleStatus =
    effectiveScope === "project" ? projectStaleStatus : draftStaleStatus;
  const staleIds = new Set(staleStatus?.staleIds ?? []);

  const onChangeContextPack =
    effectiveScope === "project"
      ? onChangeProjectContextPack
      : onChangeDraftContextPack;
  const onPinSource =
    effectiveScope === "project" ? onPinProjectSource : onPinDraftSource;
  const onUnpinSource =
    effectiveScope === "project" ? onUnpinProjectSource : onUnpinDraftSource;
  const onRefreshContextPack =
    effectiveScope === "project"
      ? onRefreshProjectContextPack
      : onRefreshDraftContextPack;

  const connectedServers = mcpStatuses.filter((s) => s.connected);
  const activeServer =
    mcpStatuses.find((s) => s.id === selectedServerId) ??
    connectedServers[0] ??
    mcpStatuses[0] ??
    null;
  const activeTool: McpToolInfo | null =
    activeServer?.tools.find((t) => t.name === selectedToolName) ??
    activeServer?.tools[0] ??
    null;

  useEffect(() => {
    if (!selectedServerId && connectedServers.length > 0) {
      setSelectedServerId(connectedServers[0].id);
    }
  }, [connectedServers, selectedServerId]);

  useEffect(() => {
    setToolPreview(null);
    setToolError(null);
    if (activeTool) {
      setSelectedToolName(activeTool.name);
      const props = (activeTool.inputSchema?.properties ?? {}) as Record<
        string,
        { type?: string }
      >;
      const template: Record<string, unknown> = {};
      const required = Array.isArray(activeTool.inputSchema?.required)
        ? (activeTool.inputSchema.required as string[])
        : [];
      for (const key of required) {
        template[key] =
          props[key]?.type === "number" || props[key]?.type === "integer"
            ? 0
            : props[key]?.type === "boolean"
              ? false
              : "";
      }
      setToolArgsText(JSON.stringify(template, null, 2));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeServer?.id, activeTool?.name]);

  const handleRunTool = async () => {
    if (!activeServer || !activeTool) return;
    setToolRunning(true);
    setToolError(null);
    setToolPreview(null);
    try {
      const parsed = toolArgsText.trim()
        ? (JSON.parse(toolArgsText) as Record<string, unknown>)
        : {};
      const res = await apiMcpCallTool(activeServer.id, activeTool.name, parsed);
      if (res.isError) {
        setToolError(res.text || "Tool returned an error.");
        return;
      }
      setToolPreview({
        serverId: activeServer.id,
        toolName: activeTool.name,
        args: parsed,
        text: res.text,
      });
    } catch (err) {
      setToolError(err instanceof Error ? err.message : String(err));
    } finally {
      setToolRunning(false);
    }
  };

  const handlePinToolPreview = async () => {
    if (!toolPreview) return;
    const key = `tool:${toolPreview.serverId}:${toolPreview.toolName}`;
    setPinningId(key);
    try {
      const labelArgs = Object.values(toolPreview.args)
        .filter((v) => typeof v === "string" && v.trim())
        .slice(0, 1)
        .join("");
      await onPinSource({
        kind: "mcp-tool",
        title: labelArgs
          ? `${toolPreview.toolName} (${labelArgs.slice(0, 28)})`
          : toolPreview.toolName,
        serverId: toolPreview.serverId,
        toolName: toolPreview.toolName,
        toolArgs: toolPreview.args,
        rawText: toolPreview.text,
      });
      setToolPreview(null);
    } finally {
      setPinningId(null);
    }
  };

  const handlePinResource = async (serverId: string, resource: McpResourceInfo) => {
    const key = `res:${serverId}:${resource.uri}`;
    setPinningId(key);
    try {
      await onPinSource({
        kind: "mcp-resource",
        title: resource.name || resource.uri,
        serverId,
        resourceUri: resource.uri,
      });
    } finally {
      setPinningId(null);
    }
  };

  return (
    <aside className="flex h-full w-[336px] shrink-0 flex-col border-l border-[rgba(55,53,47,0.09)] bg-white">
      <div className="anvil-drag flex h-11 shrink-0 items-center justify-between px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <Layers className="h-4 w-4 shrink-0 text-[#6e56cf]" />
          <h2 className="truncate text-[13px] font-semibold text-[#37352f]">
            Context &amp; MCP
          </h2>
          {effectiveScope === "project" && projectName && (
            <span className="truncate rounded-full bg-[#f7f6f3] px-1.5 py-0.5 text-[10px] font-medium text-[#6f6e69]">
              {projectName}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          title="Close context panel"
          className="anvil-no-drag flex h-6 w-6 items-center justify-center rounded-[5px] text-[#9b9a97] transition-colors hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-6 pt-2">
        {/* Scope toggle when active draft belongs to a project */}
        {hasProject && showDraftScope && (
          <div className="inline-flex w-full rounded-[7px] bg-[#f7f6f3] p-0.5">
            {(
              [
                { id: "project", label: "Project Context" },
                { id: "draft", label: "Draft Context" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setScope(opt.id)}
                className={`flex-1 rounded-[5px] px-2.5 py-1 text-[12px] font-medium transition-colors ${
                  effectiveScope === opt.id
                    ? "bg-white text-[#37352f] shadow-[0_1px_2px_rgba(15,15,15,0.08)]"
                    : "text-[#6f6e69] hover:text-[#37352f]"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}

        {/* MCP status pill & actions */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={onOpenMcpSettings}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#f7f6f3] px-2 py-0.5 text-[11px] font-medium text-[#6f6e69] transition-colors hover:bg-[rgba(55,53,47,0.08)] hover:text-[#37352f]"
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  connectedServers.length > 0 ? "bg-[#448361]" : "bg-[#9b9a97]"
                }`}
              />
              <Plug className="h-3 w-3" />
              <span className="tabular-nums">
                {connectedServers.length > 0
                  ? `${connectedServers.length} MCP connected`
                  : "No MCP connected"}
              </span>
            </button>

            {staleIds.size > 0 && (
              <span className="rounded-full bg-[#fbf3db] px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-[#8f6216]">
                {staleIds.size} stale
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                mcpStatuses.length === 0
                  ? onOpenMcpSettings()
                  : setBrowseOpen((v) => !v)
              }
              className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-[6px] border border-[rgba(55,53,47,0.12)] bg-white px-2.5 text-[12px] font-medium text-[#37352f] transition-colors hover:bg-[#f7f6f3]"
            >
              <Plus className="h-3.5 w-3.5 text-[#6f6e69]" />
              {mcpStatuses.length === 0
                ? "Connect MCP"
                : browseOpen
                  ? "Hide MCP browser"
                  : "Browse MCP"}
            </button>
            <button
              type="button"
              disabled={refreshingPack || pinnedSources.length === 0}
              onClick={() => void onRefreshContextPack()}
              title="Refresh pinned MCP sources"
              className={`flex h-7 items-center gap-1 rounded-[6px] border px-2.5 text-[12px] font-medium transition-colors disabled:opacity-40 ${
                staleIds.size > 0
                  ? "border-[rgba(203,145,47,0.45)] bg-[#fbf3db] text-[#8f6216] hover:bg-[#f8eac3]"
                  : "border-[rgba(55,53,47,0.12)] bg-white text-[#6f6e69] hover:bg-[#f7f6f3] hover:text-[#37352f]"
              }`}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${refreshingPack ? "animate-spin" : ""}`}
              />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Expandable generic MCP browser */}
        {browseOpen && activeServer && (
          <div className="space-y-2.5 rounded-[10px] border border-[rgba(55,53,47,0.12)] bg-[#f8f8f7] p-3">
            <select
              value={activeServer.id}
              onChange={(e) => setSelectedServerId(e.target.value)}
              className="w-full rounded-[6px] border border-[rgba(55,53,47,0.14)] bg-white px-2 py-1.5 text-[12px] text-[#37352f] outline-none focus:border-[#2383e2]"
            >
              {mcpStatuses.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} (
                  {s.connected ? `${s.tools.length} tools` : "offline"})
                </option>
              ))}
            </select>

            {!activeServer.connected ? (
              <p className="text-[11.5px] leading-snug text-[#6f6e69]">
                {activeServer.error || "Server is offline or disabled."}
              </p>
            ) : (
              <>
                {activeServer.resources.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[10.5px] font-medium text-[#6f6e69]">
                      Resources
                    </div>
                    <div className="max-h-32 space-y-1 overflow-y-auto">
                      {activeServer.resources.map((r) => {
                        const key = `res:${activeServer.id}:${r.uri}`;
                        return (
                          <div
                            key={r.uri}
                            className="flex items-center justify-between gap-2 rounded-[6px] border border-[rgba(55,53,47,0.08)] bg-white px-2 py-1.5"
                          >
                            <span className="truncate text-[11.5px] text-[#37352f]">
                              {r.name || r.uri}
                            </span>
                            <button
                              type="button"
                              disabled={pinningId === key}
                              onClick={() =>
                                void handlePinResource(activeServer.id, r)
                              }
                              className="shrink-0 rounded-[5px] px-2 py-0.5 text-[10.5px] font-medium text-[#2383e2] hover:bg-[rgba(35,131,226,0.1)]"
                            >
                              {pinningId === key ? "…" : "Pin"}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {activeServer.tools.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[10.5px] font-medium text-[#6f6e69]">
                      Tools
                    </div>
                    <select
                      value={activeTool?.name ?? ""}
                      onChange={(e) => setSelectedToolName(e.target.value)}
                      className="w-full rounded-[6px] border border-[rgba(55,53,47,0.14)] bg-white px-2 py-1.5 font-mono text-[11px] text-[#37352f] outline-none focus:border-[#2383e2]"
                    >
                      {activeServer.tools.map((t) => (
                        <option key={t.name} value={t.name}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                    {activeTool?.description && (
                      <p className="text-[11px] leading-snug text-[#6f6e69]">
                        {activeTool.description}
                      </p>
                    )}
                    <textarea
                      value={toolArgsText}
                      onChange={(e) => setToolArgsText(e.target.value)}
                      rows={3}
                      className="w-full rounded-[6px] border border-[rgba(55,53,47,0.14)] bg-white p-2 font-mono text-[10.5px] text-[#37352f] outline-none focus:border-[#2383e2]"
                    />
                    <button
                      type="button"
                      disabled={toolRunning}
                      onClick={() => void handleRunTool()}
                      className="w-full rounded-[6px] bg-[#2383e2] px-2.5 py-1.5 text-[11.5px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-40"
                    >
                      {toolRunning ? "Running…" : "Run Tool"}
                    </button>
                    {toolError && (
                      <p className="text-[11px] leading-snug text-[#d44c47]">
                        {toolError}
                      </p>
                    )}
                    {toolPreview && (
                      <div className="space-y-1.5 rounded-[6px] border border-[rgba(55,53,47,0.08)] bg-white p-2">
                        <pre className="max-h-32 overflow-auto whitespace-pre-wrap font-mono text-[10px] leading-snug text-[#37352f]">
                          {toolPreview.text.slice(0, 800)}
                          {toolPreview.text.length > 800 ? "…" : ""}
                        </pre>
                        <button
                          type="button"
                          disabled={
                            pinningId ===
                            `tool:${toolPreview.serverId}:${toolPreview.toolName}`
                          }
                          onClick={() => void handlePinToolPreview()}
                          className="w-full rounded-[5px] bg-[#edf3ec] px-2 py-1 text-[11px] font-medium text-[#2f6b4a] hover:bg-[#dce9da]"
                        >
                          Pin to{" "}
                          {effectiveScope === "project" ? "Project" : "Draft"}{" "}
                          Context
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {activeServer.resources.length === 0 &&
                  activeServer.tools.length === 0 && (
                    <p className="text-[11.5px] text-[#9b9a97]">
                      Connected, but no tools or resources were exposed.
                    </p>
                  )}
              </>
            )}
          </div>
        )}

        {/* Pinned sources */}
        {pinnedSources.length > 0 && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-[#6f6e69]">
              <span>Pinned sources</span>
              <span className="tabular-nums text-[#9b9a97]">
                {pinnedSources.length}
              </span>
            </div>
            <div className="space-y-0.5">
              {pinnedSources.map((src) => {
                const isStale = staleIds.has(src.id);
                return (
                  <div
                    key={src.id}
                    className="group flex h-7 items-center justify-between gap-2 rounded-[6px] px-2 hover:bg-[rgba(55,53,47,0.055)]"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <Pin className="h-3 w-3 shrink-0 text-[#9b9a97]" />
                      <span className="truncate text-[12px] text-[#37352f]">
                        {src.title}
                      </span>
                      {isStale && (
                        <span
                          title="Source changed — click Refresh"
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#cb912f]"
                        />
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => void onUnpinSource(src.id)}
                      title="Unpin"
                      className="hidden rounded p-0.5 text-[#9b9a97] hover:bg-[rgba(55,53,47,0.08)] hover:text-[#37352f] group-hover:block"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Spacious editable Context Pack */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-[#6f6e69]">
            <span>
              {effectiveScope === "project"
                ? "Shared Project Context Pack"
                : "Draft Context Pack"}
            </span>
            <div className="flex items-center gap-2">
              {effectiveScope === "project" && onOpenProjectContextCanvas && (
                <button
                  type="button"
                  onClick={onOpenProjectContextCanvas}
                  className="inline-flex items-center gap-1 text-[10.5px] font-medium text-[#2383e2] hover:underline"
                >
                  <span>Open full</span>
                  <ExternalLink className="h-2.5 w-2.5" />
                </button>
              )}
              <span className="text-[10.5px] font-normal text-[#9b9a97]">
                auto-saved
              </span>
            </div>
          </div>

          {effectiveScope === "project" && onDistillProject && (
            <button
              type="button"
              disabled={distillingProject || projectNoteCount === 0}
              onClick={() => void onDistillProject()}
              className="flex h-7 w-full items-center justify-center gap-1.5 rounded-[6px] bg-[rgba(110,86,207,0.09)] px-2.5 text-[11.5px] font-medium text-[#6e56cf] transition-colors hover:bg-[rgba(110,86,207,0.15)] disabled:opacity-40"
            >
              <Sparkles className="h-3 w-3" />
              {distillingProject
                ? "Distilling…"
                : `Distill from ${projectNoteCount} research note${projectNoteCount === 1 ? "" : "s"}`}
            </button>
          )}
          <textarea
            value={contextPack}
            onChange={(e) => onChangeContextPack(e.target.value)}
            rows={10}
            placeholder={
              effectiveScope === "project"
                ? "Shared thesis, key stats, and quotes inherited by every draft in this project…"
                : "Extra notes, constraints, or source snippets just for this draft…"
            }
            className="w-full resize-y rounded-[8px] border border-[rgba(55,53,47,0.12)] bg-[#f8f8f7] p-3 font-mono text-[11.5px] leading-[1.65] text-[#37352f] placeholder:text-[#9b9a97] outline-none focus:border-[#2383e2] focus:bg-white"
          />
          <p className="text-[11px] leading-snug text-[#9b9a97]">
            {effectiveScope === "project"
              ? "Sent in Tier 1 of the Tab prompt cache across all drafts in this project."
              : "Layered right after any Project Context Pack for Tab and ⌘K."}
          </p>
        </div>
      </div>
    </aside>
  );
}
