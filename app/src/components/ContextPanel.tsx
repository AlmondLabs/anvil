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
import { cn } from "../lib/utils.ts";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Textarea } from "./ui/input.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select.tsx";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs.tsx";
import { SimpleTooltip } from "./ui/tooltip.tsx";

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
    <aside className="flex h-full w-[336px] shrink-0 flex-col border-l border-border bg-white">
      <div className="anvil-drag flex h-11 shrink-0 items-center justify-between px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <Layers className="h-4 w-4 shrink-0 text-ai" />
          <h2 className="truncate text-[13px] font-semibold text-ink">
            Context &amp; MCP
          </h2>
          {effectiveScope === "project" && projectName && (
            <Badge tone="neutral" className="max-w-[110px] truncate px-1.5">
              {projectName}
            </Badge>
          )}
        </div>
        <SimpleTooltip label="Close context panel">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Close context panel"
            onClick={onClose}
            className="anvil-no-drag text-ink-muted hover:text-ink"
          >
            <X className="h-4 w-4" />
          </Button>
        </SimpleTooltip>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-6 pt-2">
        {/* Scope toggle when active draft belongs to a project */}
        {hasProject && showDraftScope && (
          <Tabs
            value={effectiveScope}
            onValueChange={(v) => setScope(v as ContextScope)}
            className="w-full"
          >
            <TabsList className="w-full">
              <TabsTrigger value="project" className="flex-1">
                Project Context
              </TabsTrigger>
              <TabsTrigger value="draft" className="flex-1">
                Draft Context
              </TabsTrigger>
            </TabsList>
          </Tabs>
        )}

        {/* MCP status pill & actions */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={onOpenMcpSettings}
              className="inline-flex items-center gap-1.5 rounded-full bg-surface-subtle px-2 py-0.5 text-[11px] font-medium text-ink-secondary outline-none transition-colors hover:bg-active hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/30"
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  connectedServers.length > 0 ? "bg-success-dot" : "bg-ink-muted",
                )}
              />
              <Plug className="h-3 w-3" />
              <span className="tabular-nums">
                {connectedServers.length > 0
                  ? `${connectedServers.length} MCP connected`
                  : "No MCP connected"}
              </span>
            </button>

            {staleIds.size > 0 && (
              <Badge tone="warning" className="tabular-nums text-[10.5px]">
                {staleIds.size} stale
              </Badge>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                mcpStatuses.length === 0
                  ? onOpenMcpSettings()
                  : setBrowseOpen((v) => !v)
              }
              className="flex-1"
            >
              <Plus className="h-3.5 w-3.5 text-ink-secondary" />
              {mcpStatuses.length === 0
                ? "Connect MCP"
                : browseOpen
                  ? "Hide MCP browser"
                  : "Browse MCP"}
            </Button>
            <SimpleTooltip label="Refresh pinned MCP sources">
              <Button
                variant="secondary"
                size="sm"
                disabled={refreshingPack || pinnedSources.length === 0}
                onClick={() => void onRefreshContextPack()}
                className={cn(
                  staleIds.size > 0
                    ? "border-[rgba(203,145,47,0.45)] bg-warning-bg text-warning hover:bg-[#f8eac3]"
                    : "text-ink-secondary hover:text-ink",
                )}
              >
                <RefreshCw
                  className={cn("h-3.5 w-3.5", refreshingPack && "animate-spin")}
                />
                <span>Refresh</span>
              </Button>
            </SimpleTooltip>
          </div>
        </div>

        {/* Expandable generic MCP browser */}
        {browseOpen && activeServer && (
          <div className="space-y-2.5 rounded-[10px] border border-[rgba(55,53,47,0.12)] bg-surface-sidebar p-3">
            <Select
              value={activeServer.id}
              onValueChange={(v) => setSelectedServerId(v)}
            >
              <SelectTrigger size="sm" aria-label="MCP server" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {mcpStatuses.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name} (
                    {s.connected ? `${s.tools.length} tools` : "offline"})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {!activeServer.connected ? (
              <p className="text-[11.5px] leading-snug text-ink-secondary">
                {activeServer.error || "Server is offline or disabled."}
              </p>
            ) : (
              <>
                {activeServer.resources.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[10.5px] font-medium text-ink-secondary">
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
                            <span className="truncate text-[11.5px] text-ink">
                              {r.name || r.uri}
                            </span>
                            <Button
                              variant="ghost"
                              size="xs"
                              disabled={pinningId === key}
                              onClick={() =>
                                void handlePinResource(activeServer.id, r)
                              }
                              className="h-5 px-2 text-[10.5px] text-accent hover:bg-[rgba(35,131,226,0.1)] hover:text-accent"
                            >
                              {pinningId === key ? "…" : "Pin"}
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {activeServer.tools.length > 0 && activeTool && (
                  <div className="space-y-1.5">
                    <div className="text-[10.5px] font-medium text-ink-secondary">
                      Tools
                    </div>
                    <Select
                      value={activeTool.name}
                      onValueChange={(v) => setSelectedToolName(v)}
                    >
                      <SelectTrigger
                        size="sm"
                        aria-label="MCP tool"
                        className="w-full font-mono text-[11px]"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {activeServer.tools.map((t) => (
                          <SelectItem
                            key={t.name}
                            value={t.name}
                            className="font-mono text-[11px]"
                          >
                            {t.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {activeTool.description && (
                      <p className="text-[11px] leading-snug text-ink-secondary">
                        {activeTool.description}
                      </p>
                    )}
                    <Textarea
                      variant="default"
                      inputSize="sm"
                      value={toolArgsText}
                      onChange={(e) => setToolArgsText(e.target.value)}
                      rows={3}
                      className="font-mono text-[10.5px]"
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={toolRunning}
                      onClick={() => void handleRunTool()}
                      className="w-full text-[11.5px]"
                    >
                      {toolRunning ? "Running…" : "Run Tool"}
                    </Button>
                    {toolError && (
                      <p className="text-[11px] leading-snug text-danger-solid">
                        {toolError}
                      </p>
                    )}
                    {toolPreview && (
                      <div className="space-y-1.5 rounded-[6px] border border-[rgba(55,53,47,0.08)] bg-white p-2">
                        <pre className="max-h-32 overflow-auto whitespace-pre-wrap font-mono text-[10px] leading-snug text-ink">
                          {toolPreview.text.slice(0, 800)}
                          {toolPreview.text.length > 800 ? "…" : ""}
                        </pre>
                        <Button
                          variant="ghost"
                          size="xs"
                          disabled={
                            pinningId ===
                            `tool:${toolPreview.serverId}:${toolPreview.toolName}`
                          }
                          onClick={() => void handlePinToolPreview()}
                          className="w-full bg-success-bg text-success hover:bg-[#dce9da] hover:text-success"
                        >
                          Pin to{" "}
                          {effectiveScope === "project" ? "Project" : "Draft"}{" "}
                          Context
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                {activeServer.resources.length === 0 &&
                  activeServer.tools.length === 0 && (
                    <p className="text-[11.5px] text-ink-muted">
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
            <div className="flex items-center justify-between text-[11px] font-medium text-ink-secondary">
              <span>Pinned sources</span>
              <span className="tabular-nums text-ink-muted">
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
                      <Pin className="h-3 w-3 shrink-0 text-ink-muted" />
                      <span className="truncate text-[12px] text-ink">
                        {src.title}
                      </span>
                      {isStale && (
                        <SimpleTooltip label="Source changed — click Refresh">
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning-dot" />
                        </SimpleTooltip>
                      )}
                    </div>
                    <SimpleTooltip label="Unpin">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Unpin ${src.title}`}
                        onClick={() => void onUnpinSource(src.id)}
                        className="hidden text-ink-muted hover:bg-active hover:text-ink group-hover:flex"
                      >
                        <X className="h-3 w-3" />
                      </Button>
                    </SimpleTooltip>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Spacious editable Context Pack */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-ink-secondary">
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
                  className="inline-flex items-center gap-1 text-[10.5px] font-medium text-accent hover:underline"
                >
                  <span>Open full</span>
                  <ExternalLink className="h-2.5 w-2.5" />
                </button>
              )}
              <span className="text-[10.5px] font-normal text-ink-muted">
                auto-saved
              </span>
            </div>
          </div>

          {effectiveScope === "project" && onDistillProject && (
            <Button
              variant="ai"
              size="sm"
              disabled={distillingProject || projectNoteCount === 0}
              onClick={() => void onDistillProject()}
              className="w-full text-[11.5px]"
            >
              <Sparkles className="h-3 w-3" />
              {distillingProject
                ? "Distilling…"
                : `Distill from ${projectNoteCount} research note${projectNoteCount === 1 ? "" : "s"}`}
            </Button>
          )}
          <Textarea
            value={contextPack}
            onChange={(e) => onChangeContextPack(e.target.value)}
            rows={10}
            placeholder={
              effectiveScope === "project"
                ? "Shared thesis, key stats, and quotes inherited by every draft in this project…"
                : "Extra notes, constraints, or source snippets just for this draft…"
            }
            className="resize-y rounded-[8px] p-3 font-mono text-[11.5px] leading-[1.65]"
          />
          <p className="text-[11px] leading-snug text-ink-muted">
            {effectiveScope === "project"
              ? "Sent in Tier 1 of the Tab prompt cache across all drafts in this project."
              : "Layered right after any Project Context Pack for Tab and ⌘K."}
          </p>
        </div>
      </div>
    </aside>
  );
}
