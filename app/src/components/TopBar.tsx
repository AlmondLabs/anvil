import { useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  Check,
  Clock,
  Copy,
  Download,
  FileText,
  Folder,
  Layers,
  Loader2,
  MoreHorizontal,
  PanelLeft,
  RotateCcw,
  Settings,
  Share,
  Sparkles,
} from "lucide-react";
import type { WorkspaceView } from "./LeftBinder.tsx";
import type { PageFontMode, TabMetrics } from "../editor/RichEditor.tsx";
import type {
  CadenceMode,
  MlxServerStatus,
  PostBundle,
  ProjectBundle,
  ProviderErrorInfo,
  ResearchNote,
} from "../../../shared/types.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Input } from "./ui/input.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Switch } from "./ui/switch.tsx";
import { SimpleTooltip } from "./ui/tooltip.tsx";

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return "< 1 MB";
  if (mb < 1000) return `${Math.round(mb)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

interface TopBarProps {
  leftOpen: boolean;
  macDesktop: boolean;
  activeView: WorkspaceView;
  activePost: PostBundle;
  activeNote: ResearchNote | null;
  viewProject: ProjectBundle | null;
  rightPanel: "none" | "chat" | "context";
  cadence: CadenceMode;
  mlxStatus?: MlxServerStatus | null;
  inlineProvider?: string;
  inlineError?: ProviderErrorInfo | null;
  staleCount: number;
  pageFont: PageFontMode;
  fullWidth: boolean;
  hasProviderKey: boolean;
  stats: { words: number; chars: number };
  tabMetrics: TabMetrics | null;
  copiedLabel: string | null;
  onOpenLeft: () => void;
  onBackToDraft: () => void;
  onCycleCadence: () => void;
  onToggleRightPanel: (panel: "chat" | "context") => void;
  onCreateSnapshot: (name: string) => void;
  onRestoreSnapshot: (snapshotId: string) => void;
  onCopyRichHtml: () => void;
  onCopyPlainText: () => void;
  onDownloadMarkdown: () => void;
  onChangePageFont: (font: PageFontMode) => void;
  onToggleFullWidth: () => void;
  onOpenSettings: () => void;
}

export function TopBar({
  leftOpen,
  macDesktop,
  activeView,
  activePost,
  activeNote,
  viewProject,
  rightPanel,
  cadence,
  mlxStatus,
  inlineProvider,
  inlineError,
  staleCount,
  pageFont,
  fullWidth,
  hasProviderKey,
  stats,
  tabMetrics,
  copiedLabel,
  onOpenLeft,
  onBackToDraft,
  onCycleCadence,
  onToggleRightPanel,
  onCreateSnapshot,
  onRestoreSnapshot,
  onCopyRichHtml,
  onCopyPlainText,
  onDownloadMarkdown,
  onChangePageFont,
  onToggleFullWidth,
  onOpenSettings,
}: TopBarProps) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [snapshotName, setSnapshotName] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <header
      className={cn(
        "anvil-drag flex h-11 shrink-0 items-center justify-between px-3",
        !leftOpen && macDesktop && "pl-[76px]",
      )}
    >
      <div className="anvil-no-drag flex min-w-0 items-center gap-1">
        {!leftOpen && (
          <SimpleTooltip label="Open sidebar" shortcut="⌘\">
            <Button
              variant="ghost"
              size="icon"
              onClick={onOpenLeft}
              aria-label="Open sidebar"
            >
              <PanelLeft className="h-[16px] w-[16px]" />
            </Button>
          </SimpleTooltip>
        )}

        <button
          type="button"
          onClick={onOpenLeft}
          className="hidden items-center gap-1.5 rounded-[5px] px-1.5 py-1 text-[13px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink sm:flex"
        >
          {viewProject ? (
            <>
              <Folder className="h-3.5 w-3.5 text-ink-muted" />
              <span className="max-w-[160px] truncate">
                {viewProject.meta.name}
              </span>
            </>
          ) : (
            <span>Drafts</span>
          )}
        </button>
        <span className="hidden text-ink-muted sm:inline">/</span>
        <span className="flex min-w-0 items-center gap-1.5 truncate px-1.5 py-1 text-[13px] font-medium text-ink">
          {activeView.kind === "research" ? (
            <>
              <BookOpen className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
              <span className="truncate">
                {activeNote?.title || "Research note"}
              </span>
            </>
          ) : activeView.kind === "project-context" ? (
            <>
              <Layers className="h-3.5 w-3.5 shrink-0 text-ai" />
              <span className="truncate">Context Pack</span>
            </>
          ) : (
            <>
              <FileText className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
              <span className="truncate">
                {activePost.meta.title.trim() || "Untitled"}
              </span>
            </>
          )}
        </span>
      </div>

      <div className="anvil-no-drag flex shrink-0 items-center gap-0.5">
        {activeView.kind !== "post" ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={onBackToDraft}
            className="px-2 text-[12.5px] text-ink"
          >
            <ArrowLeft className="h-3.5 w-3.5 text-ink-secondary" />
            <span>Back to draft</span>
          </Button>
        ) : (
          <>
            <SimpleTooltip label="Cycle Tab cadence" shortcut="⌘⇧T">
              <Button
                variant="ghost"
                size="sm"
                onClick={onCycleCadence}
                className="px-2 text-[12.5px] text-ink"
              >
                <span
                  className={cn(
                    "h-1.5 w-1.5 rounded-full",
                    cadence === "standard"
                      ? "bg-success-dot"
                      : cadence === "quiet"
                        ? "bg-warning-dot"
                        : "bg-ink-muted",
                  )}
                />
                <span className="capitalize">Tab {cadence}</span>
              </Button>
            </SimpleTooltip>

            {inlineProvider === "mlx-local" &&
              mlxStatus?.state === "starting" &&
              (() => {
                const dl = mlxStatus.download;
                const isDownloading = mlxStatus.phase === "downloading";
                const isLoading = mlxStatus.phase === "loading";
                const label = isDownloading
                  ? dl?.percent != null
                    ? `Downloading ${dl.percent}%`
                    : "Downloading…"
                  : isLoading
                    ? "Loading model…"
                    : "Starting MLX…";
                const sizePart =
                  dl && dl.downloadedBytes > 0
                    ? dl.totalBytes
                      ? ` · ${formatBytesCompact(dl.downloadedBytes)} / ${formatBytesCompact(dl.totalBytes)}`
                      : ` · ${formatBytesCompact(dl.downloadedBytes)}`
                    : "";
                const tip = `${mlxStatus.model ?? "Local MLX"}${sizePart} — Click to view in Settings`;
                return (
                  <SimpleTooltip label={tip}>
                    <button
                      type="button"
                      onClick={onOpenSettings}
                      className="flex h-7 items-center gap-1.5 rounded-[5px] bg-[#e8f1fb] px-2 text-[11.5px] font-medium text-accent-hover transition-colors hover:bg-[#d8e8f9]"
                    >
                      <Loader2 className="h-3 w-3 animate-spin" />
                      <span>{label}</span>
                    </button>
                  </SimpleTooltip>
                );
              })()}

            {inlineError &&
              !(
                inlineProvider === "mlx-local" && mlxStatus?.state === "starting"
              ) && (
                <SimpleTooltip
                  label={`${inlineError.message} — Click to fix in Settings`}
                >
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="flex h-7 items-center gap-1.5 rounded-[5px] bg-danger-bg px-2 text-[11.5px] font-medium text-danger transition-colors hover:bg-[#fadada]"
                  >
                    <AlertCircle className="h-3 w-3" />
                    <span>Tab error</span>
                  </button>
                </SimpleTooltip>
              )}

            <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
              <SimpleTooltip label="Version snapshots">
                <PopoverTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Version snapshots"
                    className={cn(historyOpen && "bg-active text-ink")}
                  >
                    <Clock className="h-[15px] w-[15px]" />
                  </Button>
                </PopoverTrigger>
              </SimpleTooltip>
              <PopoverContent align="end" className="w-72 p-2.5">
                <div className="mb-2 flex items-center justify-between px-0.5">
                  <span className="text-[12px] font-semibold text-ink">
                    Snapshots
                  </span>
                  <span className="text-[10.5px] tabular-nums text-ink-muted">
                    {activePost.snapshots.length} saved
                  </span>
                </div>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const label =
                      snapshotName.trim() ||
                      `Checkpoint ${new Date().toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}`;
                    onCreateSnapshot(label);
                    setSnapshotName("");
                  }}
                  className="mb-2 flex gap-1.5"
                >
                  <Input
                    variant="subtle"
                    inputSize="sm"
                    value={snapshotName}
                    onChange={(e) => setSnapshotName(e.target.value)}
                    placeholder="Checkpoint name…"
                    autoFocus
                    className="min-w-0 flex-1"
                  />
                  <Button type="submit" variant="primary" size="sm">
                    Save
                  </Button>
                </form>

                {activePost.snapshots.length === 0 ? (
                  <p className="px-1 py-2 text-center text-[11.5px] text-ink-muted">
                    Save a checkpoint before major rewrites.
                  </p>
                ) : (
                  <div className="max-h-60 space-y-0.5 overflow-y-auto">
                    {activePost.snapshots.map((snap) => (
                      <div
                        key={snap.id}
                        className="group flex items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 hover:bg-[rgba(55,53,47,0.055)]"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[12.5px] font-medium text-ink">
                            {snap.name}
                          </div>
                          <div className="text-[10.5px] tabular-nums text-ink-muted">
                            {new Date(snap.createdAt).toLocaleString([], {
                              month: "short",
                              day: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </div>
                        </div>
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            onRestoreSnapshot(snap.id);
                            setHistoryOpen(false);
                          }}
                          className="text-accent hover:bg-[rgba(35,131,226,0.1)] hover:text-accent"
                        >
                          <RotateCcw className="h-3 w-3" />
                          Restore
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </PopoverContent>
            </Popover>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="px-2 text-[12.5px] text-ink"
                >
                  <Share className="h-3.5 w-3.5 text-ink-secondary" />
                  <span>Export</span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuItem onSelect={onCopyRichHtml}>
                  <span className="flex items-center gap-2">
                    {copiedLabel === "HTML" ? (
                      <Check className="h-3.5 w-3.5 text-success-dot" />
                    ) : (
                      <Copy className="h-3.5 w-3.5 text-ink-secondary" />
                    )}
                    Copy rich HTML
                  </span>
                  <DropdownMenuShortcut>Substack</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onCopyPlainText}>
                  <span className="flex items-center gap-2">
                    {copiedLabel === "Text" ? (
                      <Check className="h-3.5 w-3.5 text-success-dot" />
                    ) : (
                      <Copy className="h-3.5 w-3.5 text-ink-secondary" />
                    )}
                    Copy plain text
                  </span>
                  <DropdownMenuShortcut>X / LinkedIn</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onDownloadMarkdown}>
                  <span className="flex items-center gap-2">
                    <Download className="h-3.5 w-3.5 text-ink-secondary" />
                    Download Markdown
                  </span>
                  <DropdownMenuShortcut className="font-mono">.md</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <div className="px-2.5 py-1 text-[11px] tabular-nums text-ink-muted">
                  {stats.words} words · {stats.chars} characters
                </div>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}

        <SimpleTooltip label="Toggle Context & MCP panel">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => onToggleRightPanel("context")}
            aria-label="Toggle Context & MCP panel"
            className={cn(
              "relative",
              rightPanel === "context"
                ? "bg-[rgba(110,86,207,0.1)] text-ai hover:bg-[rgba(110,86,207,0.14)] hover:text-ai"
                : "hover:text-ai",
            )}
          >
            <Layers className="h-[15px] w-[15px]" />
            {staleCount > 0 && (
              <span
                aria-label={`${staleCount} pinned source(s) changed`}
                className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-warning-dot"
              />
            )}
          </Button>
        </SimpleTooltip>

        <SimpleTooltip label="Toggle Editorial Chat" shortcut="⌘⇧\">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => onToggleRightPanel("chat")}
            aria-label="Toggle Editorial Chat"
            className={cn(
              rightPanel === "chat"
                ? "bg-[rgba(110,86,207,0.1)] text-ai hover:bg-[rgba(110,86,207,0.14)] hover:text-ai"
                : "hover:text-ai",
            )}
          >
            <Sparkles className="h-[15px] w-[15px]" />
          </Button>
        </SimpleTooltip>

        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          <SimpleTooltip label="Page options">
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Page options"
                className={cn(menuOpen && "bg-active text-ink")}
              >
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </PopoverTrigger>
          </SimpleTooltip>
          <PopoverContent align="end" className="w-60 p-2">
            <div className="px-1.5 pb-1 text-[10.5px] font-medium text-ink-muted">
              Style
            </div>
            <div className="grid grid-cols-3 gap-1 pb-2">
              {(
                [
                  { id: "default", label: "Default", cls: "font-sans" },
                  { id: "serif", label: "Serif", cls: "font-serif" },
                  { id: "mono", label: "Mono", cls: "font-mono" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onChangePageFont(opt.id)}
                  className={cn(
                    "flex flex-col items-center rounded-[6px] py-2 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent/30",
                    pageFont === opt.id
                      ? "bg-[rgba(35,131,226,0.1)] text-accent"
                      : "text-ink hover:bg-hover",
                  )}
                >
                  <span
                    className={cn("text-[18px] font-medium leading-none", opt.cls)}
                  >
                    Ag
                  </span>
                  <span className="mt-1 text-[10.5px]">{opt.label}</span>
                </button>
              ))}
            </div>

            <div className="border-t border-[rgba(55,53,47,0.08)] py-1">
              <label className="flex w-full cursor-pointer items-center justify-between rounded-[6px] px-2 py-1.5 text-[12.5px] text-ink hover:bg-hover">
                <span>Full width</span>
                <Switch
                  checked={fullWidth}
                  onCheckedChange={() => onToggleFullWidth()}
                  aria-label="Full width"
                />
              </label>

              {!leftOpen && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenSettings();
                  }}
                  className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-[12.5px] text-ink hover:bg-hover"
                >
                  <span className="flex items-center gap-2">
                    <Settings className="h-3.5 w-3.5 text-ink-secondary" />
                    Settings
                  </span>
                  {!hasProviderKey ? (
                    <span className="rounded bg-warning-bg px-1.5 py-0.5 text-[9.5px] font-medium text-warning">
                      Key needed
                    </span>
                  ) : (
                    <span className="font-mono text-[10px] text-ink-muted">
                      ⌘,
                    </span>
                  )}
                </button>
              )}
            </div>

            <div className="border-t border-[rgba(55,53,47,0.08)] px-2 pt-2 text-[11px] tabular-nums text-ink-muted">
              <div>
                {stats.words} words · {stats.chars} chars
              </div>
              {tabMetrics && (
                <div className="mt-0.5 font-mono text-[10px]">
                  Tab: {tabMetrics.latencyMs}ms
                  {tabMetrics.cachedInputTokens
                    ? ` · ${tabMetrics.cachedInputTokens} cached`
                    : ""}
                </div>
              )}
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </header>
  );
}
