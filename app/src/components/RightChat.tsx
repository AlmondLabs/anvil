import { useState, type AnchorHTMLAttributes } from "react";
import {
  ArrowUp,
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  Layers,
  Minimize2,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { Streamdown } from "streamdown";
import type {
  CatalogModelInfo,
  ChatMessage,
  ChatToolTrace,
  ChatUsageInfo,
  ConnectProviderInfo,
  ModelSlot,
  ProposedEdit,
  ProposedResearchUpdate,
  ProposedToolCall,
  ResearchUpdateAction,
} from "../../../shared/types.ts";
import { invokeDesktop, isDesktop } from "../desktop.ts";
import { cn } from "../lib/utils.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible.tsx";
import { SimpleTooltip } from "./ui/tooltip.tsx";

function SafeChatLink({
  href,
  children,
  title,
  className,
}: AnchorHTMLAttributes<HTMLAnchorElement>) {
  if (!href) return <span className={className}>{children}</span>;
  const isSafe =
    href.startsWith("https://") ||
    href.startsWith("http://") ||
    href.startsWith("mailto:");
  if (!isSafe) return <span className={className}>{children}</span>;
  return (
    <a
      href={href}
      title={title ?? href}
      className={className}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        if (isDesktop()) {
          e.preventDefault();
          void invokeDesktop("open_url", { url: href });
        }
      }}
    >
      {children}
    </a>
  );
}

const STREAMDOWN_COMPONENTS = { a: SafeChatLink };

function ThinkingBlock({
  thinking,
  streaming = false,
}: {
  thinking: string;
  streaming?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (!thinking.trim()) return null;
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="ml-5 rounded-[7px] border border-[rgba(55,53,47,0.08)] bg-surface-sidebar"
    >
      <CollapsibleTrigger className="flex w-full items-center gap-1.5 rounded-[7px] px-2.5 py-1 text-left text-[11px] font-medium text-ink-secondary outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/30">
        {open ? (
          <ChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0" />
        )}
        <Brain
          className={cn("h-3 w-3 shrink-0 text-ai", streaming && "animate-pulse")}
        />
        <span>{streaming ? "Thinking…" : "Thought process"}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="max-h-40 overflow-y-auto whitespace-pre-wrap border-t border-[rgba(55,53,47,0.06)] px-2.5 py-1.5 font-mono text-[10.5px] leading-relaxed text-ink-secondary">
        {thinking}
      </CollapsibleContent>
    </Collapsible>
  );
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

interface RightChatProps {
  messages: ChatMessage[];
  sending: boolean;
  streamingReply?: {
    content: string;
    thinking: string;
    toolTraces: ChatToolTrace[];
    proposedToolCalls: ProposedToolCall[];
  } | null;
  editorialModel: ModelSlot;
  catalogModels: CatalogModelInfo[];
  providers: ConnectProviderInfo[];
  chatUsage?: ChatUsageInfo | null;
  projectName?: string;
  activeDraftTitle?: string;
  showActiveDraftBanner?: boolean;
  onJumpToActiveDraft?: () => void;
  draftInput: string;
  onChangeDraftInput: (value: string) => void;
  onChangeEditorialModel: (next: ModelSlot) => void;
  onCompactChat?: () => void;
  onResetChat?: () => void;
  onSend: (content: string) => void;
  onCancel?: () => void;
  onPreviewEdit: (edit: ProposedEdit) => boolean;
  onDismissProposal: (proposalId: string) => void;
  onApplyResearchUpdate: (
    update: ProposedResearchUpdate,
  ) => Promise<{ projectId: string; noteId?: string } | null>;
  onResolveToolCall: (
    callId: string,
    decision: "approve" | "reject",
  ) => Promise<void>;
  onOpenResearchTarget?: (projectId: string, noteId?: string) => void;
  onClose: () => void;
}

const STARTER_PROMPTS = [
  "Critique my opening hook",
  "Find weak transitions",
  "Save key takeaways to project research",
];

const ACTION_LABELS: Record<ResearchUpdateAction, string> = {
  create_note: "New research note",
  append_note: "Append to note",
  replace_note: "Replace note",
  update_context_pack: "Update project notes",
};

export function RightChat({
  messages,
  sending,
  streamingReply,
  editorialModel,
  catalogModels,
  providers,
  chatUsage,
  projectName,
  activeDraftTitle,
  showActiveDraftBanner = false,
  onJumpToActiveDraft,
  draftInput,
  onChangeDraftInput,
  onChangeEditorialModel,
  onCompactChat,
  onResetChat,
  onSend,
  onCancel,
  onPreviewEdit,
  onDismissProposal,
  onApplyResearchUpdate,
  onResolveToolCall,
  onOpenResearchTarget,
  onClose,
}: RightChatProps) {
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [resolvingToolId, setResolvingToolId] = useState<string | null>(null);
  const [missingMatchId, setMissingMatchId] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftInput.trim();
    if (!trimmed || sending) return;
    onChangeDraftInput("");
    onSend(trimmed);
  };

  const handlePreview = (edit: ProposedEdit) => {
    const found = onPreviewEdit(edit);
    if (!found) {
      setMissingMatchId(edit.id);
      setTimeout(
        () => setMissingMatchId((cur) => (cur === edit.id ? null : cur)),
        2500,
      );
    } else {
      setMissingMatchId(null);
    }
  };

  const handleApplyResearch = async (update: ProposedResearchUpdate) => {
    setApplyingId(update.id);
    try {
      await onApplyResearchUpdate(update);
    } finally {
      setApplyingId(null);
    }
  };

  const handleToolDecision = async (
    callId: string,
    decision: "approve" | "reject",
  ) => {
    setResolvingToolId(callId);
    try {
      await onResolveToolCall(callId, decision);
    } finally {
      setResolvingToolId(null);
    }
  };

  return (
    <aside className="flex h-full w-[336px] shrink-0 flex-col border-l border-[rgba(55,53,47,0.09)] bg-white">
      <div className="anvil-drag flex h-11 shrink-0 items-center justify-between gap-1 px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <Sparkles className="h-4 w-4 shrink-0 text-ai" />
          <h2 className="truncate text-[13px] font-semibold text-ink">
            Editorial
          </h2>
          {projectName && (
            <Badge tone="neutral" className="max-w-[120px] truncate px-1.5">
              {projectName}
            </Badge>
          )}
        </div>
        <div className="anvil-no-drag flex shrink-0 items-center gap-0.5">
          {onCompactChat && (
            <SimpleTooltip label="Compact thread context">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Compact thread context"
                disabled={sending || messages.length === 0}
                onClick={onCompactChat}
                className="text-ink-muted hover:text-ink"
              >
                <Minimize2 className="h-3.5 w-3.5" />
              </Button>
            </SimpleTooltip>
          )}
          {onResetChat && (
            <SimpleTooltip label="Reset model context">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Reset model context"
                disabled={sending || messages.length === 0}
                onClick={onResetChat}
                className="text-ink-muted hover:text-ink"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </Button>
            </SimpleTooltip>
          )}
          <SimpleTooltip label="Close panel" shortcut="⌘⇧\">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close panel"
              onClick={onClose}
              className="text-ink-muted hover:text-ink"
            >
              <X className="h-4 w-4" />
            </Button>
          </SimpleTooltip>
        </div>
      </div>

      <div className="flex items-center justify-between border-b border-[rgba(55,53,47,0.06)] px-3 pb-1.5">
        <ModelPicker
          compact
          showEffort
          align="left"
          value={editorialModel}
          models={catalogModels}
          providers={providers}
          onChange={onChangeEditorialModel}
        />
        {chatUsage && (chatUsage.inputTokens > 0 || chatUsage.outputTokens > 0) && (
          <span
            className="font-mono text-[10px] tabular-nums text-[#9b9a97]"
            title={`Input: ${chatUsage.inputTokens} · Cache read: ${chatUsage.cacheReadTokens} · Output: ${chatUsage.outputTokens}`}
          >
            {formatCompactTokens(chatUsage.inputTokens + chatUsage.cacheReadTokens + chatUsage.outputTokens)} tok
            {chatUsage.totalCostUsd > 0 ? ` · $${chatUsage.totalCostUsd.toFixed(3)}` : ""}
          </span>
        )}
      </div>

      {showActiveDraftBanner && (
        <div className="flex items-center justify-between gap-2 border-b border-[rgba(55,53,47,0.06)] bg-[#f8f8f7] px-3 py-1.5 text-[11.5px]">
          <span className="truncate text-[#6f6e69]">
            Critiquing post:{" "}
            <strong className="font-medium text-[#37352f]">
              {activeDraftTitle?.trim() || "Untitled"}
            </strong>
          </span>
          {onJumpToActiveDraft && (
            <button
              type="button"
              onClick={onJumpToActiveDraft}
              className="shrink-0 rounded-[4px] px-1.5 py-0.5 font-medium text-[#2383e2] hover:bg-[rgba(35,131,226,0.1)]"
            >
              Open
            </button>
          )}
        </div>
      )}

      <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4 pt-2">
        {messages.length === 0 && (
          <div className="pt-8">
            <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-full bg-[rgba(110,86,207,0.09)]">
              <Sparkles className="h-4 w-4 text-[#6e56cf]" />
            </div>
            <h3 className="text-[14px] font-semibold text-[#37352f]">
              Critique &amp; organize research
            </h3>
            <p className="mt-1 text-[12.5px] leading-relaxed text-[#6f6e69]">
              Stress-test arguments, query MCP tools, propose draft edits, or
              save/update notes in this project’s research folder.
            </p>
            <div className="mt-4 space-y-1">
              {STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={sending}
                  onClick={() => onSend(prompt)}
                  className="flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-[#37352f] transition-colors hover:bg-[rgba(55,53,47,0.055)]"
                >
                  <Sparkles className="h-3 w-3 shrink-0 text-[#9b9a97]" />
                  <span>{prompt}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg) =>
          msg.role === "user" ? (
            <div key={msg.id} className="flex justify-end">
              <div className="max-w-[88%] rounded-[14px] bg-[#f4f3f0] px-3 py-2 text-[13px] leading-relaxed text-[#37352f] whitespace-pre-wrap">
                {msg.content}
              </div>
            </div>
          ) : (
            <div
              key={msg.id}
              className="space-y-2 text-[13px] leading-relaxed text-[#37352f]"
            >
              {msg.toolTraces && msg.toolTraces.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {msg.toolTraces.map((trace, idx) => (
                    <span
                      key={`${msg.id}-trace-${idx}`}
                      className="inline-flex items-center gap-1 rounded-[5px] bg-[#f7f6f3] px-1.5 py-0.5 font-mono text-[10px] text-[#6f6e69]"
                    >
                      <Wrench className="h-2.5 w-2.5" />
                      {trace.summary}
                    </span>
                  ))}
                </div>
              )}

              {msg.thinking && <ThinkingBlock thinking={msg.thinking} />}

              {msg.content && (
                <div className="flex items-start gap-2">
                  <Sparkles className="mt-1 h-3.5 w-3.5 shrink-0 text-[#6e56cf]" />
                  <div className="anvil-chat-md min-w-0 flex-1">
                    <Streamdown components={STREAMDOWN_COMPONENTS}>
                      {msg.content}
                    </Streamdown>
                  </div>
                </div>
              )}

              {/* Approval-gated non-read-only MCP tool calls */}
              {msg.proposedToolCalls && msg.proposedToolCalls.length > 0 && (
                <div className="space-y-2 pl-5">
                  {msg.proposedToolCalls.map((call) => {
                    const status = call.status ?? "pending";
                    return (
                      <div
                        key={call.id}
                        className="rounded-[10px] border border-[rgba(203,145,47,0.3)] bg-[#fdfaf2] p-2.5 text-[12px]"
                      >
                        <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-medium text-[#8f6216]">
                          <ShieldAlert className="h-3 w-3 shrink-0" />
                          <span>Approval required · {call.serverName}</span>
                        </div>
                        <div className="font-mono text-[11px] font-medium text-[#37352f]">
                          {call.toolName}
                        </div>
                        <pre className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap rounded-[6px] border border-[rgba(55,53,47,0.08)] bg-white p-2 font-mono text-[10px] leading-snug text-[#37352f]">
                          {JSON.stringify(call.arguments, null, 2)}
                        </pre>

                        {status === "pending" && (
                          <div className="mt-2 flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={resolvingToolId === call.id}
                              onClick={() =>
                                void handleToolDecision(call.id, "approve")
                              }
                              className="rounded-[6px] bg-[#2383e2] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-50"
                            >
                              {resolvingToolId === call.id
                                ? "Running…"
                                : "Approve & Run"}
                            </button>
                            <button
                              type="button"
                              disabled={resolvingToolId === call.id}
                              onClick={() =>
                                void handleToolDecision(call.id, "reject")
                              }
                              className="rounded-[6px] px-2 py-1 text-[11px] text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
                            >
                              Reject
                            </button>
                          </div>
                        )}

                        {status === "approved" && (
                          <div className="mt-2 space-y-1.5">
                            <span
                              className={`inline-flex items-center gap-1 rounded-[5px] px-2 py-0.5 text-[10.5px] font-medium ${
                                call.isError
                                  ? "bg-[#fdebeb] text-[#c2413c]"
                                  : "bg-[#edf3ec] text-[#2f6b4a]"
                              }`}
                            >
                              <Check className="h-3 w-3" />
                              {call.isError ? "Approved (error)" : "Approved & ran"}
                            </span>
                            {call.resultPreview && (
                              <pre className="max-h-24 overflow-auto whitespace-pre-wrap rounded-[6px] border border-[rgba(55,53,47,0.08)] bg-white p-2 font-mono text-[10px] leading-snug text-[#37352f]">
                                {call.resultPreview}
                              </pre>
                            )}
                          </div>
                        )}

                        {status === "rejected" && (
                          <div className="mt-2">
                            <span className="inline-flex items-center gap-1 rounded-[5px] bg-[#f4f3f0] px-2 py-0.5 text-[10.5px] font-medium text-[#6f6e69]">
                              Rejected
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Proposed draft edits */}
              {msg.proposedEdits && msg.proposedEdits.length > 0 && (
                <div className="space-y-2 pl-5">
                  {msg.proposedEdits.map((edit) => {
                    const status = edit.status ?? "pending";
                    return (
                      <div
                        key={edit.id}
                        className="rounded-[10px] border border-[rgba(55,53,47,0.12)] bg-white p-2.5 text-[12px]"
                      >
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <span className="font-medium text-[#37352f]">
                            {edit.rationale}
                          </span>
                          {status !== "pending" && (
                            <span
                              className={`shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium ${
                                status === "accepted"
                                  ? "bg-[#edf3ec] text-[#2f6b4a]"
                                  : "bg-[#f4f3f0] text-[#6f6e69]"
                              }`}
                            >
                              {status === "accepted" ? "Accepted" : "Dismissed"}
                            </span>
                          )}
                        </div>
                        <div className="space-y-1 font-mono text-[10.5px] leading-snug">
                          <div className="rounded-[5px] bg-[#fdebeb] px-2 py-1 text-[#c2413c] line-through">
                            {edit.targetText.slice(0, 180)}
                          </div>
                          <div className="rounded-[5px] bg-[#edf3ec] px-2 py-1 text-[#2f6b4a]">
                            {edit.replacementText.slice(0, 180)}
                          </div>
                        </div>
                        {status === "pending" && (
                          <div className="mt-2 flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handlePreview(edit)}
                              className="flex items-center gap-1 rounded-[6px] bg-[#2383e2] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2]"
                            >
                              <Eye className="h-3 w-3" />
                              Preview in draft
                            </button>
                            <button
                              type="button"
                              onClick={() => onDismissProposal(edit.id)}
                              className="rounded-[6px] px-2 py-1 text-[11px] text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
                            >
                              Dismiss
                            </button>
                          </div>
                        )}
                        {missingMatchId === edit.id && (
                          <p className="mt-1 text-[10.5px] text-[#d44c47]">
                            Target snippet no longer matches the draft.
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Proposed project research updates */}
              {msg.proposedResearchUpdates &&
                msg.proposedResearchUpdates.length > 0 && (
                  <div className="space-y-2 pl-5">
                    {msg.proposedResearchUpdates.map((update) => {
                      const status = update.status ?? "pending";
                      const applied = update.appliedTarget;
                      const isContextPack =
                        update.action === "update_context_pack";
                      return (
                        <div
                          key={update.id}
                          className="rounded-[10px] border border-[rgba(55,53,47,0.12)] bg-[#f8f8f7] p-2.5 text-[12px]"
                        >
                          <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-medium text-[#6e56cf]">
                            {isContextPack ? (
                              <Layers className="h-3 w-3" />
                            ) : (
                              <BookOpen className="h-3 w-3" />
                            )}
                            <span>{ACTION_LABELS[update.action]}</span>
                          </div>
                          <div className="font-medium text-[#37352f]">
                            {update.title}
                          </div>
                          {update.rationale && (
                            <div className="mt-0.5 text-[11px] text-[#6f6e69]">
                              {update.rationale}
                            </div>
                          )}
                          <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap rounded-[6px] border border-[rgba(55,53,47,0.08)] bg-white p-2 font-mono text-[10px] leading-snug text-[#37352f]">
                            {update.content.slice(0, 500)}
                            {update.content.length > 500 ? "…" : ""}
                          </pre>

                          <div className="mt-2 flex items-center gap-1.5">
                            {status === "applied" ? (
                              <>
                                <span className="inline-flex items-center gap-1 rounded-[5px] bg-[#edf3ec] px-2 py-1 text-[11px] font-medium text-[#2f6b4a]">
                                  <Check className="h-3 w-3" />
                                  Saved
                                </span>
                                {applied && onOpenResearchTarget && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onOpenResearchTarget(
                                        applied.projectId,
                                        applied.noteId,
                                      )
                                    }
                                    className="rounded-[6px] px-2 py-1 text-[11px] font-medium text-[#2383e2] hover:bg-[rgba(35,131,226,0.1)]"
                                  >
                                    Open
                                  </button>
                                )}
                              </>
                            ) : status === "dismissed" ? (
                              <span className="inline-flex items-center gap-1 rounded-[5px] bg-[#f4f3f0] px-2 py-0.5 text-[10.5px] font-medium text-[#6f6e69]">
                                Dismissed
                              </span>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  disabled={applyingId === update.id}
                                  onClick={() => void handleApplyResearch(update)}
                                  className="rounded-[6px] bg-[#2383e2] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-50"
                                >
                                  {applyingId === update.id
                                    ? "Saving…"
                                    : isContextPack
                                      ? "Save to project"
                                      : "Save to Research"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onDismissProposal(update.id)}
                                  className="rounded-[6px] px-2 py-1 text-[11px] text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
                                >
                                  Dismiss
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
            </div>
          ),
        )}

        {sending && (
          <div className="space-y-2 text-[13px] leading-relaxed text-[#37352f]">
            {streamingReply && streamingReply.toolTraces.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {streamingReply.toolTraces.map((trace, idx) => (
                  <span
                    key={`stream-trace-${idx}`}
                    className="inline-flex items-center gap-1 rounded-[5px] bg-[#f7f6f3] px-1.5 py-0.5 font-mono text-[10px] text-[#6f6e69]"
                  >
                    <Wrench className="h-2.5 w-2.5" />
                    {trace.summary}
                  </span>
                ))}
              </div>
            )}
            {streamingReply?.thinking && (
              <ThinkingBlock thinking={streamingReply.thinking} streaming />
            )}
            {streamingReply && streamingReply.proposedToolCalls.length > 0 && (
              <div className="space-y-2 pl-5">
                {streamingReply.proposedToolCalls.map((call) => {
                  const status = call.status ?? "pending";
                  return (
                    <div
                      key={call.id}
                      className="rounded-[10px] border border-[rgba(203,145,47,0.3)] bg-[#fdfaf2] p-2.5 text-[12px]"
                    >
                      <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-medium text-[#8f6216]">
                        <ShieldAlert className="h-3 w-3 shrink-0" />
                        <span>Approval required · {call.serverName}</span>
                      </div>
                      <div className="font-mono text-[11px] font-medium text-[#37352f]">
                        {call.toolName}
                      </div>
                      <pre className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap rounded-[6px] border border-[rgba(55,53,47,0.08)] bg-white p-2 font-mono text-[10px] leading-snug text-[#37352f]">
                        {JSON.stringify(call.arguments, null, 2)}
                      </pre>
                      {status === "pending" && (
                        <div className="mt-2 flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={resolvingToolId === call.id}
                            onClick={() =>
                              void handleToolDecision(call.id, "approve")
                            }
                            className="rounded-[6px] bg-[#2383e2] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-50"
                          >
                            {resolvingToolId === call.id
                              ? "Approving…"
                              : "Approve & Run"}
                          </button>
                          <button
                            type="button"
                            disabled={resolvingToolId === call.id}
                            onClick={() =>
                              void handleToolDecision(call.id, "reject")
                            }
                            className="rounded-[6px] px-2 py-1 text-[11px] text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
                          >
                            Reject
                          </button>
                        </div>
                      )}
                      {status !== "pending" && (
                        <div className="mt-2 text-[10.5px] font-medium text-[#6f6e69]">
                          {status === "approved" ? "Approved — continuing…" : "Rejected"}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            <div className="flex items-start gap-2">
              <Sparkles className="mt-1 h-3.5 w-3.5 shrink-0 animate-pulse text-[#6e56cf]" />
              {streamingReply?.content ? (
                <div className="anvil-chat-md min-w-0 flex-1">
                  <Streamdown components={STREAMDOWN_COMPONENTS} isAnimating>
                    {streamingReply.content}
                  </Streamdown>
                </div>
              ) : (
                <span className="text-[12.5px] text-[#9b9a97]">Thinking…</span>
              )}
            </div>
          </div>
        )}
      </div>

      <form onSubmit={handleSubmit} className="p-3">
        <div className="flex items-end gap-2 rounded-[14px] border border-[rgba(55,53,47,0.14)] bg-white p-2 shadow-[0_1px_2px_rgba(15,15,15,0.04)] transition-colors focus-within:border-[#2383e2]">
          <textarea
            value={draftInput}
            onChange={(e) => onChangeDraftInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSubmit(e);
              }
            }}
            rows={2}
            placeholder="Critique §2, save to research, or request a rewrite…"
            className="min-w-0 flex-1 resize-none bg-transparent px-1 py-0.5 text-[13px] leading-snug text-[#37352f] placeholder:text-[#9b9a97] outline-none"
          />
          {sending && onCancel ? (
            <button
              type="button"
              onClick={onCancel}
              title="Stop generation"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#37352f] text-white transition-colors hover:bg-[#1f1e1a]"
            >
              <Square className="h-3 w-3 fill-current" />
            </button>
          ) : (
            <button
              type="submit"
              disabled={sending || !draftInput.trim()}
              title="Send message"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#2383e2] text-white transition-colors hover:bg-[#1b6ec2] disabled:bg-[rgba(55,53,47,0.12)] disabled:text-[#9b9a97]"
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          )}
        </div>
      </form>
    </aside>
  );
}
