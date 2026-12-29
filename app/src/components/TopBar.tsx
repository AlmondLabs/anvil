import { useEffect, useRef, useState } from "react";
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
  const [exportOpen, setExportOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const popoversRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!exportOpen && !menuOpen && !historyOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        popoversRef.current &&
        !popoversRef.current.contains(e.target as Node)
      ) {
        setExportOpen(false);
        setMenuOpen(false);
        setHistoryOpen(false);
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, [exportOpen, menuOpen, historyOpen]);

  return (
    <header
      className={`anvil-drag flex h-11 shrink-0 items-center justify-between px-3 ${
        !leftOpen && macDesktop ? "pl-[76px]" : ""
      }`}
    >
      <div className="anvil-no-drag flex min-w-0 items-center gap-1">
        {!leftOpen && (
          <button
            type="button"
            onClick={onOpenLeft}
            title="Open sidebar (⌘\)"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[5px] text-[#6f6e69] transition-colors hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
          >
            <PanelLeft className="h-[16px] w-[16px]" />
          </button>
        )}

        <button
          type="button"
          onClick={onOpenLeft}
          className="hidden items-center gap-1.5 rounded-[5px] px-1.5 py-1 text-[13px] text-[#6f6e69] transition-colors hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f] sm:flex"
        >
          {viewProject ? (
            <>
              <Folder className="h-3.5 w-3.5 text-[#9b9a97]" />
              <span className="max-w-[160px] truncate">
                {viewProject.meta.name}
              </span>
            </>
          ) : (
            <span>Drafts</span>
          )}
        </button>
        <span className="hidden text-[#9b9a97] sm:inline">/</span>
        <span className="flex min-w-0 items-center gap-1.5 truncate px-1.5 py-1 text-[13px] font-medium text-[#37352f]">
          {activeView.kind === "research" ? (
            <>
              <BookOpen className="h-3.5 w-3.5 shrink-0 text-[#9b9a97]" />
              <span className="truncate">
                {activeNote?.title || "Research note"}
              </span>
            </>
          ) : activeView.kind === "project-context" ? (
            <>
              <Layers className="h-3.5 w-3.5 shrink-0 text-[#6e56cf]" />
              <span className="truncate">Context Pack</span>
            </>
          ) : (
            <>
              <FileText className="h-3.5 w-3.5 shrink-0 text-[#9b9a97]" />
              <span className="truncate">
                {activePost.meta.title.trim() || "Untitled"}
              </span>
            </>
          )}
        </span>
      </div>

      <div
        ref={popoversRef}
        className="anvil-no-drag relative flex shrink-0 items-center gap-0.5"
      >
        {activeView.kind !== "post" ? (
          <button
            type="button"
            onClick={onBackToDraft}
            className="flex h-7 items-center gap-1.5 rounded-[5px] px-2 text-[12.5px] font-medium text-[#37352f] transition-colors hover:bg-[rgba(55,53,47,0.06)]"
          >
            <ArrowLeft className="h-3.5 w-3.5 text-[#6f6e69]" />
            <span>Back to draft</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={onCycleCadence}
              title="Cycle Tab cadence (⌘⇧T)"
              className="flex h-7 items-center gap-1.5 rounded-[5px] px-2 text-[12.5px] font-medium text-[#37352f] transition-colors hover:bg-[rgba(55,53,47,0.06)]"
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  cadence === "standard"
                    ? "bg-[#448361]"
                    : cadence === "quiet"
                      ? "bg-[#cb912f]"
                      : "bg-[#9b9a97]"
                }`}
              />
              <span className="capitalize">Tab {cadence}</span>
            </button>

            {inlineProvider === "mlx-local" && mlxStatus?.state === "starting" && (() => {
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
                <button
                  type="button"
                  onClick={onOpenSettings}
                  title={tip}
                  className="flex h-7 items-center gap-1.5 rounded-[5px] bg-[#e8f1fb] px-2 text-[11.5px] font-medium text-[#1b6ec2] transition-colors hover:bg-[#d8e8f9]"
                >
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>{label}</span>
                </button>
              );
            })()}

            {inlineError &&
              !(inlineProvider === "mlx-local" && mlxStatus?.state === "starting") && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  title={`${inlineError.message} — Click to fix in Settings`}
                  className="flex h-7 items-center gap-1.5 rounded-[5px] bg-[#fdebeb] px-2 text-[11.5px] font-medium text-[#c2413c] transition-colors hover:bg-[#fadada]"
                >
                  <AlertCircle className="h-3 w-3" />
                  <span>Tab error</span>
                </button>
              )}

            <button
              type="button"
              onClick={() => {
                setHistoryOpen((v) => !v);
                setExportOpen(false);
                setMenuOpen(false);
              }}
              title="Version snapshots"
              className={`flex h-7 w-7 items-center justify-center rounded-[5px] transition-colors ${
                historyOpen
                  ? "bg-[rgba(55,53,47,0.08)] text-[#37352f]"
                  : "text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
              }`}
            >
              <Clock className="h-[15px] w-[15px]" />
            </button>

            <button
              type="button"
              onClick={() => {
                setExportOpen((v) => !v);
                setHistoryOpen(false);
                setMenuOpen(false);
              }}
              className="flex h-7 items-center gap-1.5 rounded-[5px] px-2 text-[12.5px] font-medium text-[#37352f] transition-colors hover:bg-[rgba(55,53,47,0.06)]"
            >
              <Share className="h-3.5 w-3.5 text-[#6f6e69]" />
              <span>Export</span>
            </button>
          </>
        )}

        <button
          type="button"
          onClick={() => onToggleRightPanel("context")}
          title="Toggle Context & MCP panel"
          className={`relative flex h-7 w-7 items-center justify-center rounded-[5px] transition-colors ${
            rightPanel === "context"
              ? "bg-[rgba(110,86,207,0.1)] text-[#6e56cf]"
              : "text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#6e56cf]"
          }`}
        >
          <Layers className="h-[15px] w-[15px]" />
          {staleCount > 0 && (
            <span
              title={`${staleCount} pinned source(s) changed`}
              className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[#cb912f]"
            />
          )}
        </button>

        <button
          type="button"
          onClick={() => onToggleRightPanel("chat")}
          title="Toggle Editorial Chat (⌘⇧\)"
          className={`flex h-7 w-7 items-center justify-center rounded-[5px] transition-colors ${
            rightPanel === "chat"
              ? "bg-[rgba(110,86,207,0.1)] text-[#6e56cf]"
              : "text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#6e56cf]"
          }`}
        >
          <Sparkles className="h-[15px] w-[15px]" />
        </button>

        <button
          type="button"
          onClick={() => {
            setMenuOpen((v) => !v);
            setExportOpen(false);
            setHistoryOpen(false);
          }}
          title="Page options"
          className="relative flex h-7 w-7 items-center justify-center rounded-[5px] text-[#6f6e69] transition-colors hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>

        {historyOpen && activeView.kind === "post" && (
          <div className="notion-popover absolute right-0 top-9 z-40 w-72 rounded-[10px] p-2.5">
            <div className="mb-2 flex items-center justify-between px-0.5">
              <span className="text-[12px] font-semibold text-[#37352f]">
                Snapshots
              </span>
              <span className="text-[10.5px] tabular-nums text-[#9b9a97]">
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
              <input
                type="text"
                value={snapshotName}
                onChange={(e) => setSnapshotName(e.target.value)}
                placeholder="Checkpoint name…"
                autoFocus
                className="min-w-0 flex-1 rounded-[6px] border border-[rgba(55,53,47,0.14)] bg-[#f8f8f7] px-2 py-1 text-[12px] text-[#37352f] placeholder:text-[#9b9a97] outline-none focus:border-[#2383e2] focus:bg-white"
              />
              <button
                type="submit"
                className="rounded-[6px] bg-[#2383e2] px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-[#1b6ec2]"
              >
                Save
              </button>
            </form>

            {activePost.snapshots.length === 0 ? (
              <p className="px-1 py-2 text-center text-[11.5px] text-[#9b9a97]">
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
                      <div className="truncate text-[12.5px] font-medium text-[#37352f]">
                        {snap.name}
                      </div>
                      <div className="text-[10.5px] tabular-nums text-[#9b9a97]">
                        {new Date(snap.createdAt).toLocaleString([], {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        onRestoreSnapshot(snap.id);
                        setHistoryOpen(false);
                      }}
                      title="Restore snapshot"
                      className="flex shrink-0 items-center gap-1 rounded-[5px] px-2 py-1 text-[11px] font-medium text-[#2383e2] hover:bg-[rgba(35,131,226,0.1)]"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Restore
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {exportOpen && activeView.kind === "post" && (
          <div className="notion-popover absolute right-0 top-9 z-40 w-60 rounded-[10px] p-1.5">
            <button
              type="button"
              onClick={onCopyRichHtml}
              className="flex w-full items-center justify-between rounded-[6px] px-2.5 py-2 text-left text-[12.5px] text-[#37352f] hover:bg-[rgba(55,53,47,0.06)]"
            >
              <span className="flex items-center gap-2">
                {copiedLabel === "HTML" ? (
                  <Check className="h-3.5 w-3.5 text-[#448361]" />
                ) : (
                  <Copy className="h-3.5 w-3.5 text-[#6f6e69]" />
                )}
                Copy rich HTML
              </span>
              <span className="text-[10.5px] text-[#9b9a97]">Substack</span>
            </button>
            <button
              type="button"
              onClick={onCopyPlainText}
              className="flex w-full items-center justify-between rounded-[6px] px-2.5 py-2 text-left text-[12.5px] text-[#37352f] hover:bg-[rgba(55,53,47,0.06)]"
            >
              <span className="flex items-center gap-2">
                {copiedLabel === "Text" ? (
                  <Check className="h-3.5 w-3.5 text-[#448361]" />
                ) : (
                  <Copy className="h-3.5 w-3.5 text-[#6f6e69]" />
                )}
                Copy plain text
              </span>
              <span className="text-[10.5px] text-[#9b9a97]">X / LinkedIn</span>
            </button>
            <button
              type="button"
              onClick={() => {
                onDownloadMarkdown();
                setExportOpen(false);
              }}
              className="flex w-full items-center justify-between rounded-[6px] px-2.5 py-2 text-left text-[12.5px] text-[#37352f] hover:bg-[rgba(55,53,47,0.06)]"
            >
              <span className="flex items-center gap-2">
                <Download className="h-3.5 w-3.5 text-[#6f6e69]" />
                Download Markdown
              </span>
              <span className="font-mono text-[10.5px] text-[#9b9a97]">.md</span>
            </button>
            <div className="mt-1 border-t border-[rgba(55,53,47,0.08)] px-2.5 py-1.5 text-[11px] tabular-nums text-[#9b9a97]">
              {stats.words} words · {stats.chars} characters
            </div>
          </div>
        )}

        {menuOpen && (
          <div className="notion-popover absolute right-0 top-9 z-40 w-60 rounded-[10px] p-2">
            <div className="px-1.5 pb-1 text-[10.5px] font-medium text-[#9b9a97]">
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
                  className={`flex flex-col items-center rounded-[6px] py-2 transition-colors ${
                    pageFont === opt.id
                      ? "bg-[rgba(35,131,226,0.1)] text-[#2383e2]"
                      : "text-[#37352f] hover:bg-[rgba(55,53,47,0.06)]"
                  }`}
                >
                  <span className={`text-[18px] leading-none font-medium ${opt.cls}`}>
                    Ag
                  </span>
                  <span className="mt-1 text-[10.5px]">{opt.label}</span>
                </button>
              ))}
            </div>

            <div className="border-t border-[rgba(55,53,47,0.08)] py-1">
              <button
                type="button"
                onClick={onToggleFullWidth}
                className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-[12.5px] text-[#37352f] hover:bg-[rgba(55,53,47,0.06)]"
              >
                <span>Full width</span>
                <span
                  className={`flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${
                    fullWidth
                      ? "bg-[#2383e2] justify-end"
                      : "bg-[rgba(55,53,47,0.2)] justify-start"
                  }`}
                >
                  <span className="h-3 w-3 rounded-full bg-white shadow-sm" />
                </span>
              </button>

              {!leftOpen && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenSettings();
                  }}
                  className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-[12.5px] text-[#37352f] hover:bg-[rgba(55,53,47,0.06)]"
                >
                  <span className="flex items-center gap-2">
                    <Settings className="h-3.5 w-3.5 text-[#6f6e69]" />
                    Settings
                  </span>
                  {!hasProviderKey ? (
                    <span className="rounded bg-[#fbf3db] px-1.5 py-0.5 text-[9.5px] font-medium text-[#8f6216]">
                      Key needed
                    </span>
                  ) : (
                    <span className="font-mono text-[10px] text-[#9b9a97]">⌘,</span>
                  )}
                </button>
              )}
            </div>

            <div className="border-t border-[rgba(55,53,47,0.08)] px-2 pt-2 text-[11px] tabular-nums text-[#9b9a97]">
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
          </div>
        )}
      </div>
    </header>
  );
}
