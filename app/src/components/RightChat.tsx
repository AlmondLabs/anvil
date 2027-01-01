import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type ClipboardEvent,
  type DragEvent,
} from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  FilePlus2,
  FileText,
  Folder,
  Inbox,
  Loader2,
  MessageSquare,
  Minimize2,
  Paperclip,
  Plus,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Square,
  Undo2,
  Upload,
  Wrench,
  X,
} from "lucide-react";
import { Streamdown } from "streamdown";
import type {
  AppliedResearchWrite,
  CatalogModelInfo,
  ChatActiveDocumentContext,
  ChatAttachment,
  ChatAttachmentInput,
  ChatMessage,
  ChatThreadMeta,
  ChatToolTrace,
  ChatUsageInfo,
  ConnectProviderInfo,
  ModelSlot,
  PostBundle,
  ProjectBundle,
  ProjectMeta,
  ProposedEdit,
  ProposedPostCreation,
  ProposedResearchUpdate,
  ProposedToolCall,
  ResearchNoteMeta,
  ResearchUpdateAction,
} from "../../../shared/types.ts";
import { invokeDesktop, isDesktop } from "../desktop.ts";
import type { StreamingChatReply } from "../hooks/useWorkspace.ts";
import { cn } from "../lib/utils.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible.tsx";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { SimpleTooltip } from "./ui/tooltip.tsx";

const CHAT_WIDTH_STORAGE_KEY = "anvil.chatWidth";
const DEFAULT_CHAT_WIDTH = 360;
const MIN_CHAT_WIDTH = 300;
const MAX_CHAT_WIDTH = 680;
const MAX_ATTACHMENTS = 6;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;
const SUPPORTED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);
const SUPPORTED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const SUPPORTED_TEXT_EXTS = new Set([".md", ".txt", ".csv", ".json"]);

interface PendingAttachment extends ChatAttachmentInput {
  localId: string;
  sizeBytes: number;
  previewUrl?: string;
}

function clampChatWidth(raw: number): number {
  const viewportMax =
    typeof window !== "undefined"
      ? Math.max(MIN_CHAT_WIDTH, window.innerWidth - 420)
      : MAX_CHAT_WIDTH;
  const upper = Math.min(MAX_CHAT_WIDTH, viewportMax);
  return Math.round(Math.min(upper, Math.max(MIN_CHAT_WIDTH, raw)));
}

function readStoredChatWidth(): number {
  try {
    const val = Number(localStorage.getItem(CHAT_WIDTH_STORAGE_KEY));
    if (Number.isFinite(val) && val > 0) return clampChatWidth(val);
  } catch {}
  return DEFAULT_CHAT_WIDTH;
}

function fileExt(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function normalizeProvider(id: string): string {
  return id === "gemini" ? "google" : id;
}

async function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      const comma = res.indexOf(",");
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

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

function ToolTimeline({
  traces,
  keyPrefix,
}: {
  traces: ChatToolTrace[];
  keyPrefix: string;
}) {
  if (traces.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1 pl-5">
      {traces.map((trace, idx) => {
        const status = trace.status ?? "done";
        return (
          <span
            key={trace.id ?? `${keyPrefix}-trace-${idx}`}
            className={cn(
              "inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 font-mono text-[10px]",
              status === "error"
                ? "bg-danger-bg text-danger"
                : status === "running"
                  ? "bg-[rgba(110,86,207,0.09)] text-ai"
                  : "bg-[#f7f6f3] text-ink-secondary",
            )}
          >
            {status === "running" ? (
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
            ) : status === "error" ? (
              <AlertCircle className="h-2.5 w-2.5" />
            ) : (
              <Wrench className="h-2.5 w-2.5 text-ink-muted" />
            )}
            <span className="max-w-[240px] truncate">{trace.summary}</span>
            {status === "done" && (
              <Check className="h-2.5 w-2.5 shrink-0 text-[#2f6b4a]" />
            )}
          </span>
        );
      })}
    </div>
  );
}

const STARTER_PROMPTS = [
  "Critique my opening hook",
  "Find weak transitions across this draft",
  "Summarize key takeaways into a Research note",
];

const ACTION_LABELS: Record<ResearchUpdateAction, string> = {
  create_note: "New research note",
  append_note: "Append to note",
  replace_note: "Replace note",
};

interface RightChatProps {
  projectId: string;
  projectName: string;
  isInboxProject?: boolean;
  projectThreads: ChatThreadMeta[];
  activeThreadId?: string;
  activeThreadTitle?: string;
  activeThreadMeta?: ChatThreadMeta;
  movingChat?: boolean;
  onMoveThreadToThisMac?: () => void;
  activeDocument: ChatActiveDocumentContext;
  projectResearchNotes: ResearchNoteMeta[];
  projects?: ProjectMeta[];
  projectBundles?: Record<string, ProjectBundle>;
  messages: ChatMessage[];
  sending: boolean;
  streamingReply?: StreamingChatReply | null;
  editorialModel: ModelSlot;
  catalogModels: CatalogModelInfo[];
  providers: ConnectProviderInfo[];
  chatUsage?: ChatUsageInfo | null;
  draftInput: string;
  onChangeDraftInput: (value: string) => void;
  onChangeEditorialModel: (next: ModelSlot) => void;
  onSelectThread: (threadId: string) => void;
  onCreateThread: () => void;
  onCompactChat?: () => void;
  onSend: (content: string, attachments: ChatAttachmentInput[]) => void;
  onRetry?: (assistantMessageId: string) => void;
  onCancel?: () => void;
  onPreviewEdit: (edit: ProposedEdit) => boolean;
  onDismissProposal: (proposalId: string) => void;
  onApprovePostCreation: (proposalId: string) => Promise<PostBundle | null>;
  onOpenPost?: (postId: string) => void;
  onApplyResearchUpdate: (
    update: ProposedResearchUpdate,
  ) => Promise<{ projectId: string; noteId?: string } | null>;
  onUndoResearchWrite: (writeId: string) => Promise<boolean>;
  onResolveToolCall: (
    callId: string,
    decision: "approve" | "reject",
  ) => Promise<void>;
  onOpenResearchTarget?: (projectId: string, noteId?: string) => void;
  onClose: () => void;
}

export function RightChat({
  projectId,
  projectName,
  isInboxProject = false,
  projectThreads,
  activeThreadId,
  activeThreadTitle,
  activeThreadMeta,
  movingChat = false,
  onMoveThreadToThisMac,
  activeDocument,
  projectResearchNotes,
  projects = [],
  projectBundles = {},
  messages,
  sending,
  streamingReply,
  editorialModel,
  catalogModels,
  providers,
  chatUsage,
  draftInput,
  onChangeDraftInput,
  onChangeEditorialModel,
  onSelectThread,
  onCreateThread,
  onCompactChat,
  onSend,
  onRetry,
  onCancel,
  onPreviewEdit,
  onDismissProposal,
  onApprovePostCreation,
  onOpenPost,
  onApplyResearchUpdate,
  onUndoResearchWrite,
  onResolveToolCall,
  onOpenResearchTarget,
  onClose,
}: RightChatProps) {
  const [panelWidth, setPanelWidth] = useState<number>(readStoredChatWidth);
  const [resizing, setResizing] = useState(false);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [approvingPostId, setApprovingPostId] = useState<string | null>(null);
  const [undoingWriteId, setUndoingWriteId] = useState<string | null>(null);
  const [resolvingToolId, setResolvingToolId] = useState<string | null>(null);
  const [missingMatchId, setMissingMatchId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [draggingOver, setDraggingOver] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ url: string; filename: string } | null>(null);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const previewUrlsRef = useRef<Set<string>>(new Set());

  const currentModelInfo = useMemo(() => {
    const norm = normalizeProvider(editorialModel.provider);
    return catalogModels.find(
      (m) => normalizeProvider(m.provider) === norm && m.id === editorialModel.model,
    );
  }, [catalogModels, editorialModel.provider, editorialModel.model]);

  const modelSupportsVision = currentModelInfo ? currentModelInfo.supportsImages : true;
  const hasPendingImages = pendingAttachments.some((a) => a.kind === "image");

  // Auto-focus composer on mount and when switching threads.
  useEffect(() => {
    const id = requestAnimationFrame(() => composerRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [projectId, activeThreadId]);

  // Clear pending ephemeral attachments when switching projects (keep across docs inside the same project).
  useEffect(() => {
    setPendingAttachments((prev) => {
      for (const a of prev) {
        if (a.previewUrl) {
          URL.revokeObjectURL(a.previewUrl);
          previewUrlsRef.current.delete(a.previewUrl);
        }
      }
      return [];
    });
    setAttachError(null);
  }, [projectId]);

  // Revoke any object URLs created for composer thumbnails on unmount.
  useEffect(() => {
    const urls = previewUrlsRef.current;
    return () => {
      for (const u of urls) URL.revokeObjectURL(u);
      urls.clear();
    };
  }, []);

  // Auto-grow composer textarea smoothly up to 180px.
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(180, Math.max(32, el.scrollHeight))}px`;
  }, [draftInput, panelWidth]);

  // Clamp width on viewport resize.
  useEffect(() => {
    const onResize = () => {
      setPanelWidth((prev) => clampChatWidth(prev));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Persist width when done resizing.
  const startResize = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = panelWidth;
      setResizing(true);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      let latestWidth = startWidth;
      const onMove = (ev: MouseEvent) => {
        latestWidth = clampChatWidth(startWidth + (startX - ev.clientX));
        setPanelWidth(latestWidth);
      };
      const onUp = () => {
        setResizing(false);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        try {
          localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, String(latestWidth));
        } catch {}
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [panelWidth],
  );

  // Smart auto-scroll: follow stream while near bottom; pause when user scrolls up.
  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
  }, []);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < 64;
    isNearBottomRef.current = near;
    setShowJumpToBottom(!near);
  };

  useEffect(() => {
    if (isNearBottomRef.current) {
      scrollToBottom("auto");
    }
  }, [
    messages.length,
    streamingReply?.content,
    streamingReply?.thinking,
    streamingReply?.toolTraces.length,
    streamingReply?.proposedEdits.length,
    streamingReply?.proposedPostCreations.length,
    streamingReply?.appliedResearchWrites.length,
    streamingReply?.proposedToolCalls.length,
    scrollToBottom,
  ]);

  // Reset scroll to bottom when switching threads.
  useEffect(() => {
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
    const id = requestAnimationFrame(() => scrollToBottom("auto"));
    return () => cancelAnimationFrame(id);
  }, [activeThreadId, projectId, scrollToBottom]);

  const ingestFiles = useCallback(
    async (fileList: File[]) => {
      setAttachError(null);
      if (fileList.length === 0) return;

      const availableSlots = MAX_ATTACHMENTS - pendingAttachments.length;
      if (availableSlots <= 0) {
        setAttachError(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
        return;
      }

      const slice = fileList.slice(0, availableSlots);
      const errors: string[] = [];
      if (fileList.length > availableSlots) {
        errors.push(`Only ${MAX_ATTACHMENTS} attachments allowed per message.`);
      }

      const added: PendingAttachment[] = [];
      for (const file of slice) {
        const ext = fileExt(file.name);
        const mime = (file.type || "").toLowerCase();
        const isImage = SUPPORTED_IMAGE_TYPES.has(mime) || SUPPORTED_IMAGE_EXTS.has(ext);
        const isText = SUPPORTED_TEXT_EXTS.has(ext);

        if (isImage) {
          if (file.size > MAX_IMAGE_BYTES) {
            errors.push(`${file.name} exceeds 10 MB image limit.`);
            continue;
          }
          try {
            const base64 = await readFileAsBase64(file);
            const previewUrl = URL.createObjectURL(file);
            previewUrlsRef.current.add(previewUrl);
            added.push({
              localId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              kind: "image",
              filename: file.name || `image${ext || ".png"}`,
              mimeType: mime || (ext === ".jpg" ? "image/jpeg" : `image/${ext.slice(1) || "png"}`),
              sizeBytes: file.size,
              base64,
              previewUrl,
            });
          } catch {
            errors.push(`Could not read ${file.name}.`);
          }
          continue;
        }

        if (isText) {
          if (file.size > MAX_TEXT_BYTES) {
            errors.push(`${file.name} exceeds 512 KB text limit.`);
            continue;
          }
          try {
            const textContent = await file.text();
            added.push({
              localId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              kind: "text",
              filename: file.name,
              mimeType: mime || "text/plain",
              sizeBytes: file.size,
              textContent,
            });
          } catch {
            errors.push(`Could not read ${file.name}.`);
          }
          continue;
        }

        errors.push(
          `Unsupported file "${file.name}". Use PNG, JPEG, WebP, GIF, .md, .txt, .csv, or .json.`,
        );
      }

      if (added.length > 0) {
        setPendingAttachments((prev) => [...prev, ...added]);
      }
      if (errors.length > 0) {
        setAttachError(errors[0]);
      }
    },
    [pendingAttachments.length],
  );

  const removePendingAttachment = (localId: string) => {
    setPendingAttachments((prev) => {
      const target = prev.find((a) => a.localId === localId);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
        previewUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((a) => a.localId !== localId);
    });
    setAttachError(null);
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) {
          const ext = f.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
          const named =
            f.name && f.name !== "image.png"
              ? f
              : new File([f], `pasted-${Date.now()}.${ext}`, { type: f.type });
          files.push(named);
        }
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void ingestFiles(files);
    }
  };

  const handleDragEnter = (e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDraggingOver(true);
  };

  const handleDragOver = (e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDraggingOver(false);
  };

  const handleDrop = (e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDraggingOver(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    void ingestFiles(files);
  };

  const handleCopyMessage = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMsgId(id);
      setTimeout(() => setCopiedMsgId((cur) => (cur === id ? null : cur)), 1400);
    } catch {}
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftInput.trim();
    if ((!trimmed && pendingAttachments.length === 0) || sending) return;
    const payload: ChatAttachmentInput[] = pendingAttachments.map((a) => ({
      kind: a.kind,
      filename: a.filename,
      mimeType: a.mimeType,
      ...(a.base64 ? { base64: a.base64 } : {}),
      ...(a.textContent !== undefined ? { textContent: a.textContent } : {}),
    }));
    for (const a of pendingAttachments) {
      if (a.previewUrl) {
        URL.revokeObjectURL(a.previewUrl);
        previewUrlsRef.current.delete(a.previewUrl);
      }
    }
    setPendingAttachments([]);
    setAttachError(null);
    onChangeDraftInput("");
    isNearBottomRef.current = true;
    onSend(trimmed, payload);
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

  const handleApprovePost = async (proposalId: string) => {
    setApprovingPostId(proposalId);
    try {
      await onApprovePostCreation(proposalId);
    } finally {
      setApprovingPostId(null);
    }
  };

  const handleUndoWrite = async (writeId: string) => {
    setUndoingWriteId(writeId);
    try {
      await onUndoResearchWrite(writeId);
    } finally {
      setUndoingWriteId(null);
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

  const notesById = useMemo(() => {
    const map = new Map<string, ResearchNoteMeta>();
    for (const n of projectResearchNotes) map.set(n.id, n);
    return map;
  }, [projectResearchNotes]);

  const projectsById = useMemo(() => {
    const map = new Map<string, ProjectMeta>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const contextWindow = chatUsage?.contextWindow ?? currentModelInfo?.contextWindow ?? 128_000;
  const contextTokens = chatUsage?.contextTokens ?? 0;
  const fillPct =
    contextWindow > 0 ? Math.min(100, Math.round((contextTokens / contextWindow) * 100)) : 0;

  const renderProposedEdits = (edits: ProposedEdit[]) => (
    <div className="space-y-2 pl-5">
      {edits.map((edit) => {
        const status = edit.status ?? "pending";
        return (
          <div
            key={edit.id}
            className="rounded-[10px] border border-[rgba(55,53,47,0.12)] bg-white p-2.5 text-[12px]"
          >
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="font-medium text-ink">{edit.rationale}</span>
              {status !== "pending" && (
                <span
                  className={cn(
                    "shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium",
                    status === "accepted"
                      ? "bg-[#edf3ec] text-[#2f6b4a]"
                      : "bg-[#f4f3f0] text-ink-secondary",
                  )}
                >
                  {status === "accepted" ? "Accepted" : "Dismissed"}
                </span>
              )}
            </div>
            {edit.postTitle && (
              <div className="mb-1 flex items-center gap-1 text-[10.5px] text-ink-muted">
                <FileText className="h-2.5 w-2.5 shrink-0" />
                <span className="truncate">{edit.postTitle}</span>
                {edit.projectId && edit.projectId !== projectId && (
                  <span className="ml-auto shrink-0 rounded-[4px] bg-[rgba(55,53,47,0.06)] px-1.5 py-0.5 text-[9.5px] font-medium text-ink-secondary">
                    {edit.projectName || projectsById.get(edit.projectId)?.name || edit.projectId}
                  </span>
                )}
              </div>
            )}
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
                  className="flex items-center gap-1 rounded-[6px] bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2]"
                >
                  <Eye className="h-3 w-3" />
                  Preview in draft
                </button>
                <button
                  type="button"
                  onClick={() => onDismissProposal(edit.id)}
                  className="rounded-[6px] px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  Dismiss
                </button>
              </div>
            )}
            {missingMatchId === edit.id && (
              <p className="mt-1 text-[10.5px] text-danger-solid">
                Target snippet no longer matches the draft.
              </p>
            )}
          </div>
        );
      })}
    </div>
  );

  const renderProposedPosts = (posts: ProposedPostCreation[]) => (
    <div className="space-y-2 pl-5">
      {posts.map((post) => {
        const status = post.status ?? "pending";
        const targetProjectName =
          post.projectName ||
          projectsById.get(post.projectId)?.name ||
          (post.projectId === projectId ? projectName : post.projectId);
        return (
          <div
            key={post.id}
            className="rounded-[10px] border border-[rgba(55,53,47,0.12)] bg-white p-2.5 text-[12px]"
          >
            <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-medium text-accent">
              <FilePlus2 className="h-3 w-3" />
              <span>New post in {targetProjectName}</span>
            </div>
            <div className="font-medium text-ink">{post.title}</div>
            {post.rationale && (
              <div className="mt-0.5 text-[11px] text-ink-secondary">
                {post.rationale}
              </div>
            )}
            {post.markdown && (
              <pre className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap rounded-[6px] border border-[rgba(55,53,47,0.08)] bg-surface-sidebar p-2 font-mono text-[10px] leading-snug text-ink">
                {post.markdown.slice(0, 400)}
                {post.markdown.length > 400 ? "…" : ""}
              </pre>
            )}
            <div className="mt-2 flex items-center gap-1.5">
              {status === "created" ? (
                <>
                  <span className="inline-flex items-center gap-1 rounded-[5px] bg-[#edf3ec] px-2 py-1 text-[11px] font-medium text-[#2f6b4a]">
                    <Check className="h-3 w-3" />
                    Created
                  </span>
                  {post.createdPostId && onOpenPost && (
                    <button
                      type="button"
                      onClick={() => onOpenPost(post.createdPostId!)}
                      className="rounded-[6px] px-2 py-1 text-[11px] font-medium text-accent hover:bg-[rgba(35,131,226,0.1)]"
                    >
                      Open
                    </button>
                  )}
                </>
              ) : status === "dismissed" ? (
                <span className="inline-flex items-center rounded-[5px] bg-[#f4f3f0] px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary">
                  Dismissed
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={approvingPostId === post.id}
                    onClick={() => void handleApprovePost(post.id)}
                    className="rounded-[6px] bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-50"
                  >
                    {approvingPostId === post.id ? "Creating…" : "Create Post"}
                  </button>
                  <button
                    type="button"
                    onClick={() => onDismissProposal(post.id)}
                    className="rounded-[6px] px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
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
  );

  const renderResearchWrites = (writes: AppliedResearchWrite[]) => (
    <div className="space-y-2 pl-5">
      {writes.map((write) => {
        const isOtherProject = write.projectId !== projectId;
        const targetBundle = isOtherProject
          ? projectBundles[write.projectId]
          : undefined;
        const note = isOtherProject
          ? targetBundle?.researchNotes.find((n) => n.id === write.noteId)
          : notesById.get(write.noteId);
        const targetProjectName =
          write.projectName ||
          projectsById.get(write.projectId)?.name ||
          targetBundle?.meta.name ||
          write.projectId;
        const bundleLoaded = !isOtherProject || Boolean(targetBundle);
        const manuallyEdited =
          write.status === "applied" &&
          bundleLoaded &&
          (!note || note.updatedAt !== write.writtenUpdatedAt);
        const canOpen = Boolean(onOpenResearchTarget && (!bundleLoaded || note));
        return (
          <div
            key={write.id}
            className="rounded-[10px] border border-[rgba(110,86,207,0.2)] bg-[#faf9fd] p-2.5 text-[12px]"
          >
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-[10.5px] font-medium text-ai">
                <BookOpen className="h-3 w-3" />
                <span>
                  {write.status === "undone"
                    ? "Research write undone"
                    : write.action === "create_note"
                      ? "Created research note"
                      : write.action === "replace_note"
                        ? "Updated research note"
                        : "Appended to research note"}
                </span>
              </span>
              <div className="flex items-center gap-1.5">
                {isOtherProject && (
                  <span className="rounded-[4px] bg-[rgba(110,86,207,0.1)] px-1.5 py-0.5 text-[9.5px] font-medium text-ai">
                    {targetProjectName}
                  </span>
                )}
                {write.status === "applied" && (
                  <Check className="h-3 w-3 text-[#2f6b4a]" />
                )}
              </div>
            </div>
            <div className="font-medium text-ink">{write.title}</div>
            {write.rationale && (
              <div className="mt-0.5 text-[11px] text-ink-secondary">
                {write.rationale}
              </div>
            )}
            <div className="mt-2 flex items-center gap-1.5">
              {write.status === "applied" ? (
                <>
                  {canOpen && (
                    <button
                      type="button"
                      onClick={() =>
                        onOpenResearchTarget!(write.projectId, write.noteId)
                      }
                      className="rounded-[6px] bg-white px-2 py-1 text-[11px] font-medium text-accent ring-1 ring-[rgba(55,53,47,0.12)] hover:bg-[rgba(35,131,226,0.06)]"
                    >
                      Open
                    </button>
                  )}
                  <SimpleTooltip
                    label={
                      manuallyEdited
                        ? "Disabled because this note was edited manually"
                        : "Revert this research write"
                    }
                  >
                    <span>
                      <button
                        type="button"
                        disabled={manuallyEdited || undoingWriteId === write.id}
                        onClick={() => void handleUndoWrite(write.id)}
                        className="inline-flex items-center gap-1 rounded-[6px] px-2 py-1 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        <Undo2 className="h-3 w-3" />
                        {undoingWriteId === write.id ? "Undoing…" : "Undo"}
                      </button>
                    </span>
                  </SimpleTooltip>
                </>
              ) : (
                <span className="inline-flex items-center rounded-[5px] bg-[#f4f3f0] px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary">
                  Undone
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );

  const renderProposedToolCalls = (calls: ProposedToolCall[], isLive = false) => (
    <div className="space-y-2 pl-5">
      {calls.map((call) => {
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
            <div className="font-mono text-[11px] font-medium text-ink">
              {call.toolName}
            </div>
            <pre className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap rounded-[6px] border border-[rgba(55,53,47,0.08)] bg-white p-2 font-mono text-[10px] leading-snug text-ink">
              {JSON.stringify(call.arguments, null, 2)}
            </pre>
            {status === "pending" && (
              <div className="mt-2 flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={resolvingToolId === call.id}
                  onClick={() => void handleToolDecision(call.id, "approve")}
                  className="rounded-[6px] bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-50"
                >
                  {resolvingToolId === call.id
                    ? isLive
                      ? "Approving…"
                      : "Running…"
                    : "Approve & Run"}
                </button>
                <button
                  type="button"
                  disabled={resolvingToolId === call.id}
                  onClick={() => void handleToolDecision(call.id, "reject")}
                  className="rounded-[6px] px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  Reject
                </button>
              </div>
            )}
            {status === "approved" && (
              <div className="mt-2 space-y-1.5">
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-[5px] px-2 py-0.5 text-[10.5px] font-medium",
                    call.isError
                      ? "bg-[#fdebeb] text-[#c2413c]"
                      : "bg-[#edf3ec] text-[#2f6b4a]",
                  )}
                >
                  <Check className="h-3 w-3" />
                  {isLive
                    ? "Approved — continuing…"
                    : call.isError
                      ? "Approved (error)"
                      : "Approved & ran"}
                </span>
                {call.resultPreview && (
                  <pre className="max-h-24 overflow-auto whitespace-pre-wrap rounded-[6px] border border-[rgba(55,53,47,0.08)] bg-white p-2 font-mono text-[10px] leading-snug text-ink">
                    {call.resultPreview}
                  </pre>
                )}
              </div>
            )}
            {status === "rejected" && (
              <div className="mt-2">
                <span className="inline-flex items-center rounded-[5px] bg-[#f4f3f0] px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary">
                  Rejected
                </span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  const renderMessageAttachments = (attachments: ChatAttachment[]) => (
    <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
      {attachments.map((att) =>
        att.kind === "image" && att.url ? (
          <button
            key={att.id}
            type="button"
            onClick={() => setLightboxImage({ url: att.url!, filename: att.filename })}
            className="group relative overflow-hidden rounded-[8px] border border-[rgba(55,53,47,0.12)] bg-white"
            title={`View ${att.filename}`}
          >
            <img
              src={att.url}
              alt={att.filename}
              className="h-16 w-16 object-cover transition-transform group-hover:scale-105"
            />
          </button>
        ) : (
          <span
            key={att.id}
            title={att.textPreview || att.filename}
            className="inline-flex max-w-[200px] items-center gap-1 rounded-[6px] border border-[rgba(55,53,47,0.12)] bg-white px-2 py-1 text-[11px] text-ink"
          >
            <FileText className="h-3 w-3 shrink-0 text-ink-muted" />
            <span className="truncate">{att.filename}</span>
          </span>
        ),
      )}
    </div>
  );

  return (
    <aside
      style={{ width: panelWidth }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="relative flex h-full shrink-0 flex-col border-l border-[rgba(55,53,47,0.09)] bg-white"
    >
      {/* Left-edge drag resize handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize side chat"
        onMouseDown={startResize}
        onDoubleClick={() => {
          setPanelWidth(DEFAULT_CHAT_WIDTH);
          try {
            localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, String(DEFAULT_CHAT_WIDTH));
          } catch {}
        }}
        title="Drag to resize (double-click to reset)"
        className={cn(
          "absolute bottom-0 left-0 top-0 z-20 w-1.5 -translate-x-1/2 cursor-col-resize transition-colors",
          resizing ? "bg-accent/60" : "hover:bg-accent/35",
        )}
      />

      {/* Drag-and-drop overlay */}
      {draggingOver && (
        <div className="pointer-events-none absolute inset-0 z-40 flex flex-col items-center justify-center gap-2 border-2 border-dashed border-accent bg-white/90 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[rgba(35,131,226,0.12)] text-accent">
            <Upload className="h-5 w-5" />
          </div>
          <p className="text-[13px] font-semibold text-ink">
            Drop files into this chat
          </p>
          <p className="px-6 text-[11.5px] text-ink-secondary">
            Images (PNG, JPEG, WebP, GIF) and text files (.md, .txt, .csv, .json).
            Ephemeral to this thread.
          </p>
        </div>
      )}

      {/* Header row: prominent Project badge + Thread switcher + New chat + Close */}
      <div className="anvil-drag flex h-11 shrink-0 items-center justify-between gap-1.5 px-3">
        <div className="anvil-no-drag flex min-w-0 flex-1 items-center gap-1.5">
          <Badge
            tone="accent"
            className="max-w-[140px] shrink-0 gap-1 bg-[rgba(110,86,207,0.1)] px-2 py-0.5 text-[11px] font-semibold text-ai"
            title={`Scoped strictly to project: ${projectName}`}
          >
            {isInboxProject ? (
              <Inbox className="h-3 w-3 shrink-0" />
            ) : (
              <Folder className="h-3 w-3 shrink-0" />
            )}
            <span className="truncate">{projectName}</span>
          </Badge>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="flex min-w-0 max-w-[160px] items-center gap-1 rounded-[5px] px-1.5 py-1 text-[12px] font-medium text-ink transition-colors hover:bg-hover"
                title="Switch project chat thread"
              >
                <span className="truncate">
                  {activeThreadTitle || "New chat"}
                </span>
                <ChevronDown className="h-3 w-3 shrink-0 text-ink-muted" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-60">
              <DropdownMenuItem onSelect={onCreateThread} className="justify-start text-[12px] font-medium text-accent">
                <Plus className="h-3.5 w-3.5" />
                <span>New chat</span>
              </DropdownMenuItem>
              {projectThreads.length > 0 && <DropdownMenuSeparator />}
              <div className="max-h-60 overflow-y-auto">
                {projectThreads.map((t) => (
                  <DropdownMenuItem
                    key={t.id}
                    onSelect={() => onSelectThread(t.id)}
                    className={cn(
                      "justify-between gap-2 text-[12px]",
                      t.id === activeThreadId && "bg-active font-medium",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <MessageSquare className="h-3 w-3 shrink-0 text-ink-muted" />
                      <span className="truncate">{t.title || "New chat"}</span>
                      {t.isRemote && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-surface-subtle px-1 py-0.5 text-[9.5px] font-medium text-ink-muted">
                          <span
                            className={cn(
                              "h-1.5 w-1.5 rounded-full",
                              t.reachable ? "bg-success" : "bg-ink-muted/50",
                            )}
                          />
                          {t.homeMacName || "Remote"}
                        </span>
                      )}
                    </span>
                    {t.id === activeThreadId && (
                      <Check className="h-3 w-3 shrink-0 text-accent" />
                    )}
                  </DropdownMenuItem>
                ))}
              </div>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        <div className="anvil-no-drag flex shrink-0 items-center gap-0.5">
          <SimpleTooltip label="New chat in project">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="New chat"
              onClick={onCreateThread}
              className="text-ink-muted hover:text-ink"
            >
              <Plus className="h-3.5 w-3.5" />
            </Button>
          </SimpleTooltip>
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

      {/* Sub-strip: Active document indicator + Context window fill meter + Compact */}
      <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-[rgba(55,53,47,0.07)] px-3 text-[11px]">
        <div className="flex min-w-0 items-center gap-1 text-ink-secondary">
          {activeDocument.kind === "research" ? (
            <>
              <BookOpen className="h-3 w-3 shrink-0 text-ink-muted" />
              <span className="truncate">{activeDocument.title || "Untitled note"}</span>
            </>
          ) : activeDocument.kind === "post" ? (
            <>
              <FileText className="h-3 w-3 shrink-0 text-ink-muted" />
              <span className="truncate">{activeDocument.title || "Untitled"}</span>
            </>
          ) : (
            <span className="truncate text-ink-muted">No document open</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <SimpleTooltip
            label={`Context: ${formatCompactTokens(contextTokens)} / ${formatCompactTokens(contextWindow)} tokens (${fillPct}%)${
              chatUsage && chatUsage.totalCostUsd > 0
                ? ` · $${chatUsage.totalCostUsd.toFixed(3)} total`
                : ""
            }`}
          >
            <div className="flex items-center gap-1.5">
              <div className="h-1.5 w-12 overflow-hidden rounded-full bg-[rgba(55,53,47,0.1)]">
                <div
                  style={{ width: `${Math.max(contextTokens > 0 ? 4 : 0, fillPct)}%` }}
                  className={cn(
                    "h-full rounded-full transition-all",
                    fillPct >= 90
                      ? "bg-danger-solid"
                      : fillPct >= 70
                        ? "bg-warning-dot"
                        : "bg-ai",
                  )}
                />
              </div>
              <span className="font-mono text-[10px] tabular-nums text-ink-muted">
                {fillPct}%
              </span>
            </div>
          </SimpleTooltip>

          {onCompactChat && !activeThreadMeta?.isRemote && (
            <SimpleTooltip label="Compact thread context">
              <button
                type="button"
                disabled={sending || messages.length === 0}
                onClick={onCompactChat}
                aria-label="Compact thread context"
                className="flex h-5 w-5 items-center justify-center rounded text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-35"
              >
                <Minimize2 className="h-3 w-3" />
              </button>
            </SimpleTooltip>
          )}
        </div>
      </div>

      {/* Scrollable message timeline + floating jump-to-bottom button */}
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="h-full space-y-4 overflow-y-auto px-4 pb-4 pt-3"
        >
          {messages.length === 0 && !sending && activeThreadMeta?.isRemote && (
            <div className="pt-8 text-center">
              <div className="mx-auto mb-2 flex h-9 w-9 items-center justify-center rounded-full bg-surface-subtle">
                <MessageSquare className="h-4 w-4 text-ink-muted" />
              </div>
              <h3 className="text-[13.5px] font-semibold text-ink">
                {activeThreadMeta.reachable
                  ? `No messages yet on ${activeThreadMeta.homeMacName || "paired Mac"}`
                  : `On ${activeThreadMeta.homeMacName || "paired Mac"} (offline)`}
              </h3>
              <p className="mx-auto mt-1 max-w-[240px] text-[12px] leading-relaxed text-ink-secondary">
                {activeThreadMeta.reachable
                  ? "Move this chat to this Mac to continue the conversation here."
                  : "Connect that Mac to Tailscale to view or move this chat."}
              </p>
            </div>
          )}

          {messages.length === 0 && !sending && !activeThreadMeta?.isRemote && (
            <div className="pt-6">
              <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-full bg-[rgba(110,86,207,0.09)]">
                <Sparkles className="h-4 w-4 text-ai" />
              </div>
              <h3 className="text-[14px] font-semibold text-ink">
                {projectName} chat
              </h3>
              <p className="mt-1 text-[12.5px] leading-relaxed text-ink-secondary">
                Bounded to <strong>{projectName}</strong>. Critique any post,
                drop screenshots or text files, save takeaways straight to
                Research, or propose diff-gated edits.
              </p>
              <div className="mt-4 space-y-1">
                {STARTER_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    disabled={sending}
                    onClick={() => onSend(prompt, [])}
                    className="flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-[rgba(55,53,47,0.055)]"
                  >
                    <Sparkles className="h-3 w-3 shrink-0 text-ink-muted" />
                    <span>{prompt}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((msg) => {
            if (msg.kind === "compaction") {
              return (
                <div
                  key={msg.id}
                  className="flex items-center gap-2 py-1 text-[10.5px] font-medium text-ink-muted"
                >
                  <div className="h-px flex-1 bg-[rgba(55,53,47,0.1)]" />
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#f4f3f0] px-2 py-0.5">
                    <Minimize2 className="h-2.5 w-2.5" />
                    Context compacted
                  </span>
                  <div className="h-px flex-1 bg-[rgba(55,53,47,0.1)]" />
                </div>
              );
            }

            if (msg.role === "user") {
              return (
                <div key={msg.id} className="group/msg flex flex-col items-end gap-1">
                  {msg.attachments && msg.attachments.length > 0 &&
                    renderMessageAttachments(msg.attachments)}
                  {msg.content && (
                    <div className="max-w-[88%] rounded-[14px] bg-[#f4f3f0] px-3 py-2 text-[13px] leading-relaxed text-ink whitespace-pre-wrap">
                      {msg.content}
                    </div>
                  )}
                  <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover/msg:opacity-100">
                    <button
                      type="button"
                      onClick={() => void handleCopyMessage(msg.id, msg.content)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-ink-muted hover:bg-hover hover:text-ink"
                    >
                      {copiedMsgId === msg.id ? (
                        <Check className="h-2.5 w-2.5 text-[#2f6b4a]" />
                      ) : (
                        <Copy className="h-2.5 w-2.5" />
                      )}
                      {copiedMsgId === msg.id ? "Copied" : "Copy"}
                    </button>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={msg.id}
                className="group/msg space-y-2 text-[13px] leading-relaxed text-ink"
              >
                {msg.toolTraces && msg.toolTraces.length > 0 && (
                  <ToolTimeline traces={msg.toolTraces} keyPrefix={msg.id} />
                )}

                {msg.thinking && <ThinkingBlock thinking={msg.thinking} />}

                {msg.content && (
                  <div className="flex items-start gap-2">
                    <Sparkles className="mt-1 h-3.5 w-3.5 shrink-0 text-ai" />
                    <div className="anvil-chat-md min-w-0 flex-1">
                      <Streamdown components={STREAMDOWN_COMPONENTS}>
                        {msg.content}
                      </Streamdown>
                    </div>
                  </div>
                )}

                {msg.proposedToolCalls && msg.proposedToolCalls.length > 0 &&
                  renderProposedToolCalls(msg.proposedToolCalls)}

                {msg.proposedEdits && msg.proposedEdits.length > 0 &&
                  renderProposedEdits(msg.proposedEdits)}

                {msg.proposedPostCreations && msg.proposedPostCreations.length > 0 &&
                  renderProposedPosts(msg.proposedPostCreations)}

                {msg.appliedResearchWrites && msg.appliedResearchWrites.length > 0 &&
                  renderResearchWrites(msg.appliedResearchWrites)}

                {/* Legacy proposed research update cards (migrated threads) */}
                {msg.proposedResearchUpdates && msg.proposedResearchUpdates.length > 0 && (
                  <div className="space-y-2 pl-5">
                    {msg.proposedResearchUpdates.map((update) => {
                      const status = update.status ?? "pending";
                      const applied = update.appliedTarget;
                      return (
                        <div
                          key={update.id}
                          className="rounded-[10px] border border-[rgba(55,53,47,0.12)] bg-surface-sidebar p-2.5 text-[12px]"
                        >
                          <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-medium text-ai">
                            <BookOpen className="h-3 w-3" />
                            <span>{ACTION_LABELS[update.action]}</span>
                          </div>
                          <div className="font-medium text-ink">{update.title}</div>
                          {update.rationale && (
                            <div className="mt-0.5 text-[11px] text-ink-secondary">
                              {update.rationale}
                            </div>
                          )}
                          <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap rounded-[6px] border border-[rgba(55,53,47,0.08)] bg-white p-2 font-mono text-[10px] leading-snug text-ink">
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
                                      onOpenResearchTarget(applied.projectId, applied.noteId)
                                    }
                                    className="rounded-[6px] px-2 py-1 text-[11px] font-medium text-accent hover:bg-[rgba(35,131,226,0.1)]"
                                  >
                                    Open
                                  </button>
                                )}
                              </>
                            ) : status === "dismissed" ? (
                              <span className="inline-flex items-center rounded-[5px] bg-[#f4f3f0] px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary">
                                Dismissed
                              </span>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  disabled={applyingId === update.id}
                                  onClick={() => void handleApplyResearch(update)}
                                  className="rounded-[6px] bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-50"
                                >
                                  {applyingId === update.id ? "Saving…" : "Save to Research"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onDismissProposal(update.id)}
                                  className="rounded-[6px] px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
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

                {/* Copy & Retry actions */}
                <div className="flex items-center gap-1 pl-5 opacity-0 transition-opacity group-hover/msg:opacity-100">
                  {msg.content && (
                    <button
                      type="button"
                      onClick={() => void handleCopyMessage(msg.id, msg.content)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-ink-muted hover:bg-hover hover:text-ink"
                    >
                      {copiedMsgId === msg.id ? (
                        <Check className="h-2.5 w-2.5 text-[#2f6b4a]" />
                      ) : (
                        <Copy className="h-2.5 w-2.5" />
                      )}
                      {copiedMsgId === msg.id ? "Copied" : "Copy"}
                    </button>
                  )}
                  {onRetry && !activeThreadMeta?.isRemote && (
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => onRetry(msg.id)}
                      title="Regenerate with currently selected model"
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-40"
                    >
                      <RotateCcw className="h-2.5 w-2.5" />
                      Retry
                    </button>
                  )}
                  {msg.model && (
                    <span className="ml-1 truncate font-mono text-[9.5px] text-ink-muted/75">
                      {msg.model.split("/").pop()}
                    </span>
                  )}
                </div>
              </div>
            );
          })}

          {sending && (
            <div className="space-y-2 text-[13px] leading-relaxed text-ink">
              {streamingReply && streamingReply.toolTraces.length > 0 && (
                <ToolTimeline traces={streamingReply.toolTraces} keyPrefix="stream" />
              )}
              {streamingReply?.thinking && (
                <ThinkingBlock thinking={streamingReply.thinking} streaming />
              )}
              {streamingReply && streamingReply.proposedToolCalls.length > 0 &&
                renderProposedToolCalls(streamingReply.proposedToolCalls, true)}
              <div className="flex items-start gap-2">
                <Sparkles className="mt-1 h-3.5 w-3.5 shrink-0 animate-pulse text-ai" />
                {streamingReply?.content ? (
                  <div className="anvil-chat-md min-w-0 flex-1">
                    <Streamdown components={STREAMDOWN_COMPONENTS} isAnimating>
                      {streamingReply.content}
                    </Streamdown>
                  </div>
                ) : (
                  <span className="text-[12.5px] text-ink-muted">Thinking…</span>
                )}
              </div>
              {streamingReply && streamingReply.proposedEdits.length > 0 &&
                renderProposedEdits(streamingReply.proposedEdits)}
              {streamingReply && streamingReply.proposedPostCreations.length > 0 &&
                renderProposedPosts(streamingReply.proposedPostCreations)}
              {streamingReply && streamingReply.appliedResearchWrites.length > 0 &&
                renderResearchWrites(streamingReply.appliedResearchWrites)}
            </div>
          )}
        </div>

        {showJumpToBottom && (
          <button
            type="button"
            onClick={() => scrollToBottom("smooth")}
            className="notion-popover absolute bottom-2 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full bg-white px-2.5 py-1 text-[11px] font-medium text-ink transition-colors hover:bg-surface-sidebar"
          >
            <ArrowDown className="h-3 w-3" />
            Jump to bottom
          </button>
        )}
      </div>

      {/* Composer (or read-only remote chat banner with Move to this Mac) */}
      {activeThreadMeta?.isRemote ? (
        <div className="shrink-0 p-3 pt-2">
          <div className="flex items-center justify-between gap-3 rounded-[12px] border border-[rgba(55,53,47,0.12)] bg-surface-subtle/60 px-3.5 py-2.5 text-[12px]">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 font-medium text-ink">
                <span
                  className={cn(
                    "h-1.5 w-1.5 shrink-0 rounded-full",
                    activeThreadMeta.reachable ? "bg-success" : "bg-ink-muted/50",
                  )}
                />
                <span className="truncate">
                  {activeThreadMeta.reachable
                    ? `Read-only · Lives on ${activeThreadMeta.homeMacName || "paired Mac"}`
                    : `On ${activeThreadMeta.homeMacName || "paired Mac"} (offline)`}
                </span>
              </div>
              {!activeThreadMeta.reachable && (
                <div className="mt-0.5 text-[11px] text-ink-muted">
                  Connect it to Tailscale to view or move this chat.
                </div>
              )}
            </div>
            {activeThreadMeta.reachable && onMoveThreadToThisMac && (
              <Button
                variant="primary"
                size="xs"
                disabled={movingChat}
                onClick={onMoveThreadToThisMac}
              >
                {movingChat ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : null}
                Move to this Mac
              </Button>
            )}
          </div>
        </div>
      ) : (
      <form onSubmit={handleSubmit} className="shrink-0 p-3 pt-2">
        <div className="rounded-[14px] border border-[rgba(55,53,47,0.14)] bg-white p-2 shadow-[0_1px_2px_rgba(15,15,15,0.04)] transition-colors focus-within:border-accent">
          {pendingAttachments.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-1.5 px-1">
              {pendingAttachments.map((att) => (
                <div
                  key={att.localId}
                  className="group relative flex items-center gap-1.5 rounded-[7px] border border-[rgba(55,53,47,0.12)] bg-surface-sidebar p-1 pr-2 text-[11px]"
                >
                  {att.kind === "image" && att.previewUrl ? (
                    <img
                      src={att.previewUrl}
                      alt={att.filename}
                      className="h-9 w-9 rounded-[4px] object-cover"
                    />
                  ) : (
                    <FileText className="ml-1 h-3.5 w-3.5 shrink-0 text-ink-muted" />
                  )}
                  <div className="min-w-0 max-w-[120px]">
                    <div className="truncate font-medium text-ink">
                      {att.filename}
                    </div>
                    <div className="text-[9.5px] text-ink-muted">
                      {formatBytes(att.sizeBytes)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => removePendingAttachment(att.localId)}
                    aria-label={`Remove ${att.filename}`}
                    className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-ink text-white shadow-sm hover:bg-danger-solid"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {hasPendingImages && !modelSupportsVision && (
            <div className="mb-1.5 flex items-start gap-1.5 rounded-[7px] border border-[rgba(203,145,47,0.3)] bg-[#fdfaf2] px-2 py-1.5 text-[11px] leading-snug text-[#8f6216]">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                The selected model doesn&apos;t support image inputs. Switch to a
                vision model below before sending.
              </span>
            </div>
          )}

          {attachError && (
            <div className="mb-1.5 flex items-center justify-between gap-2 rounded-[7px] bg-danger-bg px-2 py-1 text-[11px] text-danger">
              <span>{attachError}</span>
              <button
                type="button"
                onClick={() => setAttachError(null)}
                className="shrink-0 text-danger/80 hover:text-danger"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}

          <textarea
            ref={composerRef}
            value={draftInput}
            onChange={(e) => onChangeDraftInput(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSubmit(e);
              }
            }}
            rows={1}
            placeholder="Ask, drop images or files, or request an edit…"
            className="max-h-[180px] min-h-[32px] w-full resize-none overflow-y-auto bg-transparent px-1 py-0.5 text-[13px] leading-snug text-ink placeholder:text-ink-muted outline-none"
          />

          <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-[rgba(55,53,47,0.06)] pt-1.5">
            <ModelPicker
              compact
              showEffort
              side="top"
              align="left"
              value={editorialModel}
              models={catalogModels}
              providers={providers}
              onChange={onChangeEditorialModel}
            />

            <div className="flex shrink-0 items-center gap-1">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/png,image/jpeg,image/webp,image/gif,.md,.txt,.csv,.json"
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = "";
                  void ingestFiles(files);
                }}
                className="hidden"
              />
              <SimpleTooltip label="Attach image or text file">
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => fileInputRef.current?.click()}
                  aria-label="Attach file"
                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
                >
                  <Paperclip className="h-3.5 w-3.5" />
                </button>
              </SimpleTooltip>

              {sending && onCancel ? (
                <button
                  type="button"
                  onClick={onCancel}
                  title="Stop generation"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ink text-white transition-colors hover:bg-[#1f1e1a]"
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={
                    sending || (!draftInput.trim() && pendingAttachments.length === 0)
                  }
                  title="Send message"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent text-white transition-colors hover:bg-[#1b6ec2] disabled:bg-[rgba(55,53,47,0.12)] disabled:text-ink-muted"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </form>
      )}

      {/* Lightbox for viewing attached images at full size */}
      <Dialog
        open={Boolean(lightboxImage)}
        onOpenChange={(open) => {
          if (!open) setLightboxImage(null);
        }}
      >
        <DialogContent showCloseButton className="max-w-3xl bg-white p-4">
          <DialogTitle className="mb-2 truncate pr-8 text-[13px] font-medium text-ink">
            {lightboxImage?.filename}
          </DialogTitle>
          {lightboxImage && (
            <img
              src={lightboxImage.url}
              alt={lightboxImage.filename}
              className="max-h-[75vh] w-full rounded-[6px] object-contain"
            />
          )}
        </DialogContent>
      </Dialog>
    </aside>
  );
}
