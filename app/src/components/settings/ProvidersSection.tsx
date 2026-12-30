import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Square,
} from "lucide-react";
import type {
  CatalogModelInfo,
  ConnectProviderInfo,
  MlxServerStatus,
  ModelSlot,
  ModelSlotRole,
  ProviderErrorSource,
  ProviderSignInStartResponse,
  WorkspaceSettings,
} from "../../../../shared/types.ts";
import {
  apiCancelProviderSignIn,
  apiConnectProvider,
  apiDisconnectProvider,
  apiFinishProviderSignIn,
  apiProviderSignInStatus,
  apiRefreshProviders,
  apiStartProviderSignIn,
} from "../../api.ts";
import { invokeDesktop, isDesktop } from "../../desktop.ts";
import { ModelPicker } from "../ModelPicker.tsx";

const SHORTLIST_IDS = [
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "opencode-go",
  "github-copilot",
  "groq",
  "mlx-local",
  "openai-compatible",
];

interface ProvidersSectionProps {
  draft: WorkspaceSettings;
  providers: ConnectProviderInfo[];
  models: CatalogModelInfo[];
  mlxStatus: MlxServerStatus | null;
  onUpdateSlot: (role: ModelSlotRole, next: ModelSlot) => void;
  onProvidersChanged: (payload: {
    providers: ConnectProviderInfo[];
    models: CatalogModelInfo[];
    settings?: WorkspaceSettings;
  }) => void;
  onRefreshCatalog: () => Promise<void>;
  onRefreshMlx: () => Promise<MlxServerStatus | null>;
  onStartMlx: (opts?: { model?: string; baseUrl?: string }) => Promise<void>;
  onStopMlx: () => Promise<void>;
  onVerifyProvider: (
    providerId: string,
    modelId?: string,
  ) => Promise<{ ok: boolean; error?: string }>;
}

function errorSourceLabel(source: ProviderErrorSource): string {
  if (source === "tab") return "Tab";
  if (source === "chat") return "Chat";
  if (source === "cmd-k") return "⌘K";
  return "Verify";
}

function errorBadgeLabel(message: string): string {
  return /auth|401|403/i.test(message) ? "Auth error" : "Error";
}

function isMlxBaseModelId(id: string): boolean {
  const trimmed = id.trim();
  if (!trimmed) return false;
  if (/(?:^|[-_/])(it|instruct|chat)(?:$|[-_/])/i.test(trimmed)) return false;
  if (/(?:^|[-_/])base(?:$|[-_/])/i.test(trimmed)) return true;
  if (/gemma-[234]\b/i.test(trimmed)) return true;
  if (/(?:qwen2\.5|llama-3)/i.test(trimmed)) return true;
  return false;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return "< 1 MB";
  if (mb < 1000) return `${Math.round(mb)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function MlxProgressBar({
  status,
  onCancel,
}: {
  status: MlxServerStatus;
  onCancel?: () => Promise<void>;
}) {
  const isDownloading = status.phase === "downloading";
  const dl = status.download;
  const hasDeterminatePct =
    isDownloading && typeof dl?.percent === "number" && Number.isFinite(dl.percent);
  const clampedPct = hasDeterminatePct
    ? Math.max(2, Math.min(100, dl!.percent!))
    : 0;

  let caption: string;
  if (isDownloading) {
    if (dl && dl.downloadedBytes > 0 && dl.totalBytes) {
      caption = `Downloading weights… ${formatBytes(dl.downloadedBytes)} / ${formatBytes(dl.totalBytes)} (${dl.percent ?? 0}%)`;
    } else if (dl && dl.downloadedBytes > 0) {
      caption = `Downloading weights… ${formatBytes(dl.downloadedBytes)}`;
    } else if (dl?.filesDone !== undefined && dl.filesTotal) {
      caption = `Downloading files (${dl.filesDone}/${dl.filesTotal})…`;
    } else {
      caption = status.statusMessage || "Preparing model download…";
    }
  } else if (status.phase === "loading") {
    caption = status.statusMessage || "Loading weights into memory…";
  } else {
    caption = status.statusMessage || "Starting MLX server…";
  }

  return (
    <div className="space-y-1.5 rounded-[6px] border border-[rgba(35,131,226,0.18)] bg-[#f4f9fe] px-2.5 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-mono text-[10.5px] text-[#1b6ec2]">
          {caption}
        </span>
        {onCancel && (
          <button
            type="button"
            onClick={() => void onCancel()}
            className="shrink-0 text-[10.5px] font-medium text-[#c2413c] hover:underline"
          >
            Cancel
          </button>
        )}
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#e8f1fb]">
        {hasDeterminatePct ? (
          <div
            className="h-full rounded-full bg-[#2383e2] transition-[width] duration-300"
            style={{ width: `${clampedPct}%` }}
          />
        ) : (
          <div className="h-full w-1/3 animate-pulse rounded-full bg-[#2383e2]" />
        )}
      </div>
    </div>
  );
}

function authBadgeLabel(p: ConnectProviderInfo): string {
  if (p.authType === "oauth") {
    return p.authSource && p.authSource !== "OAuth"
      ? `Signed in · ${p.authSource}`
      : "Signed in";
  }
  if (p.authType === "env") return p.authSource ? `Env · ${p.authSource}` : "Env";
  if (p.authType === "local") return p.authSource || "Local";
  return "API key";
}

function openExternalUrl(url: string): void {
  if (isDesktop()) {
    void invokeDesktop("open_url", { url });
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function ProvidersSection({
  draft,
  providers,
  models,
  mlxStatus,
  onUpdateSlot,
  onProvidersChanged,
  onRefreshCatalog,
  onRefreshMlx,
  onStartMlx,
  onStopMlx,
  onVerifyProvider,
}: ProvidersSectionProps) {
  const [expandedId, setExpandedId] = useState<string | null>(() => {
    const errored = providers.find((p) => p.connected && p.lastError);
    if (errored) return errored.id;
    return draft.inlineModel.provider === "mlx-local" ||
      draft.editorialModel.provider === "mlx-local"
      ? "mlx-local"
      : null;
  });
  const [lastTouchedMlxModel, setLastTouchedMlxModel] = useState<string | null>(
    null,
  );
  const [addingOpen, setAddingOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [refreshingAll, setRefreshingAll] = useState(false);

  // Poll MLX status while the managed server is starting / downloading weights.
  useEffect(() => {
    if (mlxStatus?.state !== "starting") return;
    const timer = setInterval(() => {
      void onRefreshMlx();
    }, 1000);
    return () => clearInterval(timer);
  }, [mlxStatus?.state, onRefreshMlx]);

  const connected = useMemo(
    () => providers.filter((p) => p.connected),
    [providers],
  );
  const unconnected = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return providers
      .filter((p) => !p.connected)
      .filter(
        (p) =>
          !q ||
          p.name.toLowerCase().includes(q) ||
          p.id.toLowerCase().includes(q),
      );
  }, [providers, filter]);

  const shortlistPreview = useMemo(
    () =>
      providers
        .filter((p) => SHORTLIST_IDS.includes(p.id) && !p.connected)
        .map((p) => p.name)
        .slice(0, 5),
    [providers],
  );

  const activeMlxModel = mlxStatus
    ? mlxStatus.managed
      ? mlxStatus.model ?? mlxStatus.loadedModels[0] ?? null
      : mlxStatus.loadedModels[0] ?? mlxStatus.model ?? null
    : null;

  const hasDualDifferentMlxModels =
    draft.inlineModel.provider === "mlx-local" &&
    draft.editorialModel.provider === "mlx-local" &&
    draft.inlineModel.model !== draft.editorialModel.model;

  const findProvider = (providerId: string): ConnectProviderInfo | undefined => {
    const normalized = providerId === "gemini" ? "google" : providerId;
    return providers.find(
      (p) => p.id === providerId || p.id === normalized,
    );
  };

  const getSlotStatus = (
    slot: ModelSlot,
  ): { label: string; tone: "ok" | "warn" | "info" | "error" } => {
    const provider = findProvider(slot.provider);
    if (provider?.lastError) {
      return {
        label: errorBadgeLabel(provider.lastError.message),
        tone: "error",
      };
    }
    if (slot.provider === "mlx-local") {
      if (!mlxStatus) return { label: "Ready", tone: "ok" };
      if (mlxStatus.state === "running") {
        if (activeMlxModel && activeMlxModel !== slot.model) {
          return { label: "Will switch on use", tone: "info" };
        }
        return {
          label: mlxStatus.managed ? "Running" : "Running (ext)",
          tone: "ok",
        };
      }
      if (mlxStatus.state === "starting") {
        if (activeMlxModel === slot.model) {
          if (mlxStatus.phase === "downloading") {
            return {
              label:
                mlxStatus.download?.percent != null
                  ? `Downloading ${mlxStatus.download.percent}%`
                  : "Downloading…",
              tone: "info",
            };
          }
          if (mlxStatus.phase === "loading") {
            return { label: "Loading…", tone: "info" };
          }
          return { label: "Starting…", tone: "info" };
        }
        return { label: "Loading other…", tone: "info" };
      }
      if (mlxStatus.state === "stopped") {
        return { label: "Auto-starts", tone: "ok" };
      }
      if (mlxStatus.state === "missing_runtime") {
        return { label: "Install mlx-lm", tone: "warn" };
      }
      return { label: "Server error", tone: "warn" };
    }
    return provider?.connected
      ? { label: "Ready", tone: "ok" }
      : { label: "Connect provider", tone: "warn" };
  };

  const preferredMlxModel =
    (lastTouchedMlxModel &&
      ((draft.inlineModel.provider === "mlx-local" &&
        draft.inlineModel.model === lastTouchedMlxModel) ||
        (draft.editorialModel.provider === "mlx-local" &&
          draft.editorialModel.model === lastTouchedMlxModel))
      ? lastTouchedMlxModel
      : null) ||
    (draft.editorialModel.provider === "mlx-local"
      ? draft.editorialModel.model
      : draft.inlineModel.provider === "mlx-local"
        ? draft.inlineModel.model
        : draft.providerConfigs["mlx-local"]?.model ||
          "mlx-community/Qwen2.5-1.5B-Instruct-4bit");

  const handleRefreshAll = async () => {
    setRefreshingAll(true);
    try {
      const res = await apiRefreshProviders();
      onProvidersChanged({ providers, models: res.models });
      await onRefreshCatalog();
    } finally {
      setRefreshingAll(false);
    }
  };

  const renderSlotCard = (
    role: ModelSlotRole,
    title: string,
    subtitle: string,
    slot: ModelSlot,
    showEffort: boolean,
  ) => {
    const badge = getSlotStatus(slot);
    const slotProvider = findProvider(slot.provider);
    const slotError = slotProvider?.lastError;
    return (
      <div className="space-y-2.5 rounded-[8px] border border-[rgba(55,53,47,0.12)] bg-[#f8f8f7] p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="text-[13px] font-semibold text-[#37352f]">
              {title}
            </div>
            <div className="text-[11.5px] text-[#6f6e69]">{subtitle}</div>
          </div>
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
              badge.tone === "error"
                ? "bg-[#fdebeb] text-[#c2413c]"
                : badge.tone === "ok"
                  ? "bg-[#edf3ec] text-[#2f6b4a]"
                  : badge.tone === "info"
                    ? "bg-[#e8f1fb] text-[#1b6ec2]"
                    : "bg-[#fbf3db] text-[#8f6216]"
            }`}
          >
            {badge.label}
          </span>
        </div>

        <ModelPicker
          value={slot}
          models={models}
          providers={providers}
          showEffort={showEffort}
          onChange={(next) => {
            if (next.provider === "mlx-local") {
              setLastTouchedMlxModel(next.model);
              setExpandedId("mlx-local");
            }
            onUpdateSlot(role, next);
          }}
        />
        {slotError && slotProvider && (
          <div className="flex items-start justify-between gap-2 rounded-[6px] border border-[rgba(212,76,71,0.25)] bg-[#fdebeb] px-2.5 py-2 text-[11.5px] text-[#c2413c]">
            <div className="flex min-w-0 items-start gap-1.5">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div className="min-w-0">
                <span className="mr-1.5 rounded bg-[rgba(212,76,71,0.12)] px-1 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide">
                  {errorSourceLabel(slotError.source)}
                </span>
                <span className="break-words">{slotError.message}</span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setExpandedId(slotProvider.id)}
              className="shrink-0 whitespace-nowrap font-medium underline decoration-[rgba(194,65,60,0.4)] underline-offset-2 hover:decoration-[#c2413c]"
            >
              Fix in provider ↓
            </button>
          </div>
        )}
        {slot.provider === "mlx-local" &&
          mlxStatus?.state === "starting" &&
          activeMlxModel === slot.model && (
            <MlxProgressBar status={mlxStatus} onCancel={onStopMlx} />
          )}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-[13px] font-semibold text-[#37352f]">
              Model Routing
            </h3>
            <p className="text-[12.5px] text-[#6f6e69]">
              Route Tab autocomplete to an ultra-fast model and give Editorial
              Chat, ⌘K, and background research indexing a stronger reasoning model.
            </p>
          </div>
          <button
            type="button"
            disabled={refreshingAll}
            onClick={() => void handleRefreshAll()}
            title="Refresh dynamic model catalogs"
            className="flex shrink-0 items-center gap-1 rounded-[6px] border border-[rgba(55,53,47,0.14)] bg-white px-2 py-1 text-[11px] font-medium text-[#6f6e69] hover:bg-[#f7f6f3] hover:text-[#37352f] disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3 w-3 ${refreshingAll ? "animate-spin" : ""}`}
            />
            Refresh
          </button>
        </div>

        <div className="grid gap-3">
          {renderSlotCard(
            "inline",
            "Fast Inline",
            "Tab autocomplete & block-settled Next-Edit (streaming via pi-ai)",
            draft.inlineModel,
            false,
          )}
          {renderSlotCard(
            "editorial",
            "Editorial",
            "Right Chat (pi-durable SQLite), ⌘K rewrites & background research indexing",
            draft.editorialModel,
            true,
          )}
        </div>

        {hasDualDifferentMlxModels && (
          <div className="rounded-[6px] border border-[rgba(203,145,47,0.28)] bg-[#fbf3db]/60 px-3 py-2 text-[11.5px] text-[#8f6216]">
            Local MLX keeps one model loaded at a time. Using different local
            models for Fast Inline and Editorial will reload the server when
            switching between Tab and Chat/⌘K — pick the same model for both, or
            use a hosted model for Editorial, for instant responses.
          </div>
        )}

        {draft.editorialModel.provider === "mlx-local" &&
          isMlxBaseModelId(draft.editorialModel.model) && (
            <div className="rounded-[6px] border border-[rgba(203,145,47,0.28)] bg-[#fbf3db]/60 px-3 py-2 text-[11.5px] text-[#8f6216]">
              Editorial Chat and ⌘K need an Instruct or hosted model — Base
              models (like Gemma 4 E2B Base) are designed for Fast Inline Tab
              autocomplete.
            </div>
          )}
      </div>

      <div className="space-y-2.5 border-t border-[rgba(55,53,47,0.08)] pt-5">
        <div>
          <h3 className="text-[13px] font-semibold text-[#37352f]">
            Connected Providers
          </h3>
          <p className="text-[12.5px] text-[#6f6e69]">
            API keys and OAuth tokens are stored in your OS Keychain.
            Subscription providers like OpenCode Go, GitHub Copilot, OpenAI
            Codex, Kimi Code, and Meta sign in without an API key; Anthropic
            uses API keys.
          </p>
        </div>

        <div className="divide-y divide-[rgba(55,53,47,0.07)] overflow-hidden rounded-[8px] border border-[rgba(55,53,47,0.1)] bg-white">
          {connected.length === 0 && (
            <div className="px-3.5 py-3 text-[12.5px] text-[#6f6e69]">
              No providers connected yet. Add one below to choose a model.
            </div>
          )}
          {connected.map((p) => {
            const normId = p.id === "google" ? "gemini" : p.id;
            const preferredModel =
              draft.inlineModel.provider === p.id ||
              draft.inlineModel.provider === normId
                ? draft.inlineModel.model
                : draft.editorialModel.provider === p.id ||
                    draft.editorialModel.provider === normId
                  ? draft.editorialModel.model
                  : undefined;
            return (
              <ProviderRow
                key={p.id}
                provider={p}
                models={models}
                open={expandedId === p.id}
                mlxStatus={p.id === "mlx-local" ? mlxStatus : undefined}
                preferredMlxModel={preferredMlxModel}
                preferredModel={preferredModel}
                onVerify={onVerifyProvider}
                onStartMlx={onStartMlx}
                onStopMlx={onStopMlx}
                onToggle={() =>
                  setExpandedId((cur) => (cur === p.id ? null : p.id))
                }
                onChanged={(res) => {
                  onProvidersChanged(res);
                  setExpandedId(null);
                }}
              />
            );
          })}
        </div>
      </div>

      <div className="space-y-2.5 border-t border-[rgba(55,53,47,0.08)] pt-5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-[13px] font-semibold text-[#37352f]">
              Add a Provider
            </h3>
            {!addingOpen && (
              <p className="text-[12px] text-[#6f6e69]">
                {unconnected.length} available
                {shortlistPreview.length > 0
                  ? ` — ${shortlistPreview.join(", ")} and more`
                  : ""}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              setAddingOpen((v) => !v);
              setFilter("");
            }}
            className="rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-3 py-1.5 text-[12px] font-medium text-[#37352f] hover:bg-[#f7f6f3]"
          >
            {addingOpen ? "Hide list" : "Add Provider…"}
          </button>
        </div>

        {addingOpen && (
          <div className="space-y-2">
            <div className="flex items-center gap-2 rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 py-1.5 focus-within:border-[#2383e2]">
              <Search className="h-3.5 w-3.5 shrink-0 text-[#9b9a97]" />
              <input
                type="text"
                autoFocus
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={`Filter ${providers.length - connected.length} providers…`}
                className="min-w-0 flex-1 bg-transparent text-[12.5px] text-[#37352f] placeholder:text-[#9b9a97] outline-none"
              />
            </div>

            <div className="max-h-80 divide-y divide-[rgba(55,53,47,0.07)] overflow-y-auto rounded-[8px] border border-[rgba(55,53,47,0.1)] bg-white">
              {unconnected.length === 0 && (
                <div className="px-3.5 py-3 text-[12px] text-[#6f6e69]">
                  No providers match “{filter}”.
                </div>
              )}
              {unconnected.map((p) => (
                <ProviderRow
                  key={p.id}
                  provider={p}
                  models={models}
                  open={expandedId === p.id}
                  mlxStatus={p.id === "mlx-local" ? mlxStatus : undefined}
                  preferredMlxModel={preferredMlxModel}
                  onStartMlx={onStartMlx}
                  onStopMlx={onStopMlx}
                  onToggle={() =>
                    setExpandedId((cur) => (cur === p.id ? null : p.id))
                  }
                  onChanged={(res) => {
                    onProvidersChanged(res);
                    setExpandedId(null);
                  }}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function formatMlxLabel(models: CatalogModelInfo[], id: string): string {
  return models.find((m) => m.provider === "mlx-local" && m.id === id)?.name ?? id;
}

function shortMlxLabel(models: CatalogModelInfo[], id: string): string {
  const full = formatMlxLabel(models, id);
  const parenIdx = full.indexOf(" (");
  if (parenIdx > 0) return full.slice(0, parenIdx);
  return id.replace(/^mlx-community\//, "");
}

function initialMethodForProvider(
  provider: ConnectProviderInfo,
): "api_key" | "oauth" | "local" {
  if (
    provider.connected &&
    provider.authType === "oauth" &&
    provider.authMethods.some((m) => m.id === "oauth")
  ) {
    return "oauth";
  }
  if (
    provider.connected &&
    provider.authType === "api_key" &&
    provider.authMethods.some((m) => m.id === "api_key")
  ) {
    return "api_key";
  }
  return provider.authMethods[0]?.id ?? "api_key";
}

function ProviderRow({
  provider,
  models,
  open,
  mlxStatus,
  preferredMlxModel,
  preferredModel,
  onVerify,
  onStartMlx,
  onStopMlx,
  onToggle,
  onChanged,
}: {
  provider: ConnectProviderInfo;
  models: CatalogModelInfo[];
  open: boolean;
  mlxStatus?: MlxServerStatus | null;
  preferredMlxModel: string;
  preferredModel?: string;
  onVerify?: (
    providerId: string,
    modelId?: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  onStartMlx: (opts?: { model?: string; baseUrl?: string }) => Promise<void>;
  onStopMlx: () => Promise<void>;
  onToggle: () => void;
  onChanged: (payload: {
    providers: ConnectProviderInfo[];
    models: CatalogModelInfo[];
    settings?: WorkspaceSettings;
  }) => void;
}) {
  const [method, setMethod] = useState<"api_key" | "oauth" | "local">(() =>
    initialMethodForProvider(provider),
  );
  const [apiKey, setApiKey] = useState("");
  const [extraFields, setExtraFields] = useState<Record<string, string>>({});
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl ?? "");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifiedOk, setVerifiedOk] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signInState, setSignInState] =
    useState<ProviderSignInStartResponse | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [manualCode, setManualCode] = useState("");
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const activeAuthMethod =
    provider.authMethods.find((m) => m.id === method) ?? provider.authMethods[0];

  useEffect(() => {
    setBaseUrl(provider.baseUrl ?? "");
  }, [provider.baseUrl]);

  useEffect(() => {
    if (!provider.authMethods.some((m) => m.id === method)) {
      setMethod(initialMethodForProvider(provider));
    }
  }, [provider, method]);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, []);

  const stopPolling = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const handleCancelSignIn = async () => {
    stopPolling();
    setSignInState(null);
    setManualCode("");
    setBusy(false);
    setError(null);
    await apiCancelProviderSignIn(provider.id).catch(() => undefined);
  };

  const handleCopyCode = (code: string) => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    });
  };

  const handleConnect = async () => {
    setBusy(true);
    setError(null);
    try {
      if (method === "oauth") {
        const enterpriseDomain = extraFields.enterpriseDomain?.trim() || undefined;
        const res = await apiStartProviderSignIn(
          provider.id,
          enterpriseDomain ? { enterpriseDomain } : undefined,
        );
        setSignInState(res);
        setCopiedCode(false);
        openExternalUrl(res.url);
        stopPolling();
        pollTimerRef.current = setInterval(() => {
          void apiProviderSignInStatus(provider.id)
            .then(async (status) => {
              if (status.status === "done") {
                stopPolling();
                setSignInState(null);
                setManualCode("");
                setBusy(false);
                const refreshed = await apiConnectProvider(provider.id, {
                  verify: false,
                });
                onChanged({
                  providers: refreshed.providers,
                  models: refreshed.models,
                  settings: refreshed.settings,
                });
              } else if (status.status === "error") {
                stopPolling();
                setBusy(false);
                setSignInState(null);
                setError(status.error ?? "Sign-in failed.");
              } else if (status.status === "idle") {
                stopPolling();
                setBusy(false);
                setSignInState(null);
              }
            })
            .catch(() => {});
        }, 1200);
        return;
      }

      const envPayload: Record<string, string> = {};
      for (const field of activeAuthMethod?.fields ?? []) {
        const val = extraFields[field.key]?.trim();
        if (val) envPayload[field.key] = val;
      }

      const res = await apiConnectProvider(provider.id, {
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(Object.keys(envPayload).length > 0 ? { env: envPayload } : {}),
        ...(provider.supportsBaseUrl && baseUrl.trim()
          ? { baseUrl: baseUrl.trim() }
          : {}),
        verify: method === "api_key",
      });
      setApiKey("");
      onChanged({
        providers: res.providers,
        models: res.models,
        settings: res.settings,
      });
      setBusy(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const handleFinishManualCode = async () => {
    if (!manualCode.trim()) return;
    setError(null);
    try {
      await apiFinishProviderSignIn(provider.id, manualCode.trim());
      setManualCode("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setError(null);
    stopPolling();
    setSignInState(null);
    try {
      const res = await apiDisconnectProvider(provider.id);
      onChanged({ providers: res.providers, models: res.models });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const activeFields = activeAuthMethod?.fields ?? [];
  const hasAnyExtraFieldValue = activeFields.some(
    (f) => (extraFields[f.key]?.trim().length ?? 0) > 0,
  );
  const missingRequiredField = activeFields.some(
    (f) => f.required && !(extraFields[f.key]?.trim().length ?? 0),
  );

  const handleVerify = async () => {
    if (!onVerify) return;
    setVerifying(true);
    setVerifiedOk(false);
    setError(null);
    try {
      const res = await onVerify(provider.id, preferredModel);
      if (res.ok) {
        setVerifiedOk(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifying(false);
    }
  };

  const canSubmit =
    method === "oauth" ||
    method === "local" ||
    (!missingRequiredField &&
      (apiKey.trim().length > 0 ||
        (Boolean(activeAuthMethod?.keyOptional) && hasAnyExtraFieldValue) ||
        (provider.supportsBaseUrl &&
          baseUrl.trim() !== (provider.baseUrl ?? ""))));

  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-[#f8f8f7]"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#9b9a97]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#9b9a97]" />
        )}
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${
            provider.lastError
              ? "bg-[#d44c47]"
              : provider.connected
                ? "bg-[#448361]"
                : "bg-[#d5d4cf]"
          }`}
        />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[#37352f]">
          {provider.name}
        </span>
        <span className="shrink-0 font-mono text-[10px] text-[#9b9a97]">
          {provider.modelCount > 0 ? `${provider.modelCount} models` : ""}
        </span>
        {provider.connected && (
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
              provider.lastError
                ? "bg-[#fdebeb] text-[#c2413c]"
                : "bg-[#edf3ec] text-[#2f6b4a]"
            }`}
          >
            {provider.lastError
              ? errorBadgeLabel(provider.lastError.message)
              : authBadgeLabel(provider)}
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-3 border-t border-[rgba(55,53,47,0.06)] bg-[#fafaf9] px-9 py-3">
          {provider.lastError && (
            <div className="space-y-1 rounded-[6px] border border-[rgba(212,76,71,0.25)] bg-[#fdebeb] px-3 py-2 text-[11.5px] text-[#c2413c]">
              <div className="flex items-start gap-1.5">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="min-w-0">
                  <span className="mr-1.5 rounded bg-[rgba(212,76,71,0.12)] px-1 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide">
                    {errorSourceLabel(provider.lastError.source)}
                  </span>
                  <span className="break-words">{provider.lastError.message}</span>
                </div>
              </div>
              {provider.authType === "env" && (
                <div className="pl-5 text-[11px] opacity-90">
                  Using {provider.authSource || "environment variable"} — paste a
                  valid key below or sign in to override it in Keychain.
                </div>
              )}
            </div>
          )}
          {verifiedOk && !provider.lastError && (
            <div className="flex items-center gap-1.5 rounded-[6px] border border-[rgba(68,131,97,0.22)] bg-[#edf3ec] px-3 py-1.5 text-[11.5px] text-[#2f6b4a]">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>Connection verified</span>
            </div>
          )}
          {provider.id === "mlx-local" && mlxStatus && (() => {
            const activeServerModel = mlxStatus.managed
              ? mlxStatus.model ?? mlxStatus.loadedModels[0] ?? null
              : mlxStatus.loadedModels[0] ?? mlxStatus.model ?? null;
            const isModelMismatch = Boolean(
              activeServerModel &&
                preferredMlxModel &&
                activeServerModel !== preferredMlxModel,
            );
            const shortPreferred = shortMlxLabel(models, preferredMlxModel);
            const isLegacyPort = baseUrl.trim().replace(/\/+$/, "") === "http://127.0.0.1:8080/v1";

            return (
              <div className="space-y-2 rounded-[7px] border border-[rgba(55,53,47,0.1)] bg-white p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[11.5px] font-semibold text-[#37352f]">
                        Anvil Managed MLX Server
                      </span>
                      <span className="font-mono text-[10px] text-[#9b9a97]">
                        127.0.0.1:{mlxStatus.port}
                        {isLegacyPort ? " (legacy)" : ""}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[10.5px] text-[#6f6e69]">
                      {mlxStatus.state === "running"
                        ? mlxStatus.managed
                          ? `Running (managed · PID ${mlxStatus.pid ?? "?"})`
                          : "Running (external server adopted)"
                        : mlxStatus.state === "starting"
                          ? mlxStatus.phase === "downloading"
                            ? `Downloading ${shortMlxLabel(models, mlxStatus.model ?? preferredMlxModel)}…`
                            : `Loading ${shortMlxLabel(models, mlxStatus.model ?? preferredMlxModel)}…`
                          : mlxStatus.state === "missing_runtime"
                            ? "mlx-lm not installed"
                            : mlxStatus.state === "error"
                              ? "Server error"
                              : "Stopped (auto-starts on use)"}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {mlxStatus.state === "starting" ? (
                      <>
                        {isModelMismatch && (
                          <button
                            type="button"
                            onClick={() =>
                              void onStartMlx({
                                model: preferredMlxModel,
                                baseUrl: baseUrl.trim() || undefined,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-[5px] bg-[#2383e2] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2]"
                          >
                            <Play className="h-2.5 w-2.5 fill-current" />
                            Switch to {shortPreferred}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void onStopMlx()}
                          className="inline-flex items-center gap-1 rounded-[5px] border border-[rgba(212,76,71,0.3)] bg-white px-2.5 py-1 text-[11px] font-medium text-[#c2413c] hover:bg-[#fdebeb]"
                        >
                          <Square className="h-2.5 w-2.5 fill-current" />
                          Cancel
                        </button>
                      </>
                    ) : mlxStatus.state === "running" && mlxStatus.managed ? (
                      <>
                        {isModelMismatch && (
                          <button
                            type="button"
                            onClick={() =>
                              void onStartMlx({
                                model: preferredMlxModel,
                                baseUrl: baseUrl.trim() || undefined,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-[5px] bg-[#2383e2] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2]"
                          >
                            <Play className="h-2.5 w-2.5 fill-current" />
                            Switch to {shortPreferred}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void onStopMlx()}
                          className="inline-flex items-center gap-1 rounded-[5px] border border-[rgba(212,76,71,0.3)] bg-white px-2.5 py-1 text-[11px] font-medium text-[#c2413c] hover:bg-[#fdebeb]"
                        >
                          <Square className="h-2.5 w-2.5 fill-current" />
                          Stop Server
                        </button>
                      </>
                    ) : mlxStatus.state === "running" && !mlxStatus.managed ? null : (
                      <button
                        type="button"
                        disabled={mlxStatus.state === "missing_runtime"}
                        onClick={() =>
                          void onStartMlx({
                            model: preferredMlxModel,
                            baseUrl: baseUrl.trim() || undefined,
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-[5px] bg-[#2383e2] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-50"
                      >
                        <Play className="h-2.5 w-2.5 fill-current" />
                        Load {shortPreferred}
                      </button>
                    )}
                  </div>
                </div>

                {activeServerModel && (
                  <div className="space-y-0.5 text-[10.5px] text-[#6f6e69]">
                    <div>
                      {mlxStatus.state === "starting"
                        ? mlxStatus.phase === "downloading"
                          ? "Downloading: "
                          : "Loading: "
                        : "Loaded: "}
                      <span className="font-medium text-[#37352f]">
                        {formatMlxLabel(models, activeServerModel)}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[10px] text-[#9b9a97]">
                      {activeServerModel}
                    </div>
                  </div>
                )}

                {mlxStatus.state === "starting" && (
                  <MlxProgressBar status={mlxStatus} />
                )}

                {mlxStatus.state === "running" &&
                  !mlxStatus.managed &&
                  isModelMismatch && (
                    <div className="rounded-[5px] bg-[#fbf3db] px-2.5 py-1.5 text-[10.5px] text-[#8f6216]">
                      An external server on port {mlxStatus.port} is serving{" "}
                      <span className="font-mono">{activeServerModel}</span>.
                      Stop it externally or use Advanced endpoint settings to
                      switch Anvil to port 42425.
                    </div>
                  )}

                {mlxStatus.state === "missing_runtime" && (
                  <div className="rounded-[5px] bg-[#fbf3db] px-2.5 py-1.5 font-mono text-[10.5px] text-[#8f6216]">
                    uv tool install mlx-lm &nbsp;(or: pip install mlx-lm)
                  </div>
                )}

                {mlxStatus.state === "error" && mlxStatus.error && (
                  <div className="rounded-[5px] bg-[#fdebeb] px-2.5 py-1.5 text-[11px] text-[#c2413c]">
                    <div>{mlxStatus.error}</div>
                    <div className="mt-0.5 font-mono text-[10px] opacity-80">
                      Log: {mlxStatus.logFile}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

          {provider.id === "mlx-local" && (
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              className="flex items-center gap-1 text-[11px] font-medium text-[#6f6e69] hover:text-[#37352f]"
            >
              {advancedOpen ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
              Advanced endpoint settings
            </button>
          )}

          {(provider.id !== "mlx-local" || advancedOpen) && (
            <>
              {provider.authMethods.length > 1 && (
                <div className="inline-flex rounded-[6px] bg-[#eeede9] p-0.5">
                  {provider.authMethods.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        setMethod(m.id);
                        setError(null);
                      }}
                      className={`rounded-[5px] px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                        method === m.id
                          ? "bg-white text-[#37352f] shadow-[0_1px_2px_rgba(15,15,15,0.08)]"
                          : "text-[#6f6e69] hover:text-[#37352f]"
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              )}

              {method === "oauth" && activeAuthMethod?.description && (
                <p className="text-[11.5px] text-[#6f6e69]">
                  {activeAuthMethod.description}
                  {activeAuthMethod.flowType === "device_code"
                    ? " · Opens a sign-in page with a one-time verification code (no API key required)."
                    : " · Opens your browser to sign in (no API key required)."}
                </p>
              )}

              {provider.supportsBaseUrl && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-[#6f6e69]">
                      Base URL
                    </span>
                    {provider.id === "mlx-local" &&
                      baseUrl.trim().replace(/\/+$/, "") ===
                        "http://127.0.0.1:8080/v1" && (
                        <button
                          type="button"
                          onClick={() => setBaseUrl("http://127.0.0.1:42425/v1")}
                          className="text-[10.5px] font-medium text-[#2383e2] hover:underline"
                        >
                          Reset to default port (42425)
                        </button>
                      )}
                  </div>
                  <input
                    type="text"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder={
                      provider.id === "mlx-local"
                        ? "http://127.0.0.1:42425/v1"
                        : "https://api.openai.com/v1"
                    }
                    className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 py-1.5 font-mono text-[12px] text-[#37352f] outline-none focus:border-[#2383e2]"
                  />
                </div>
              )}

              {method !== "oauth" && (
                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-[#6f6e69]">
                    {activeAuthMethod?.description || "API Key"}{" "}
                    {(method === "local" || activeAuthMethod?.keyOptional) && (
                      <span className="font-normal text-[#9b9a97]">(optional)</span>
                    )}
                  </span>
                  <input
                    type="password"
                    value={apiKey}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      setVerifiedOk(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && canSubmit && !busy) {
                        void handleConnect();
                      }
                    }}
                    placeholder={
                      provider.connected &&
                      provider.hasStoredCredential &&
                      method !== "local"
                        ? "Saved in Keychain — enter to replace"
                        : activeAuthMethod?.placeholder ||
                          (method === "local"
                            ? "Optional Bearer token"
                            : "Stored in macOS Keychain")
                    }
                    className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 py-1.5 font-mono text-[12px] text-[#37352f] outline-none focus:border-[#2383e2]"
                  />
                </label>
              )}

              {activeFields.map((field) => (
                <label key={field.key} className="block space-y-1">
                  <span className="text-[11px] font-medium text-[#6f6e69]">
                    {field.label}
                    {field.required && (
                      <span className="ml-0.5 text-[#c2413c]">*</span>
                    )}
                  </span>
                  <input
                    type={field.secret ? "password" : "text"}
                    value={extraFields[field.key] ?? ""}
                    onChange={(e) =>
                      setExtraFields((prev) => ({
                        ...prev,
                        [field.key]: e.target.value,
                      }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && canSubmit && !busy) {
                        void handleConnect();
                      }
                    }}
                    placeholder={field.placeholder}
                    className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 py-1.5 font-mono text-[12px] text-[#37352f] outline-none focus:border-[#2383e2]"
                  />
                  {field.help && (
                    <span className="block text-[10.5px] text-[#9b9a97]">
                      {field.help}
                    </span>
                  )}
                </label>
              ))}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy || !canSubmit}
                  onClick={() => void handleConnect()}
                  className="inline-flex items-center gap-1.5 rounded-[6px] bg-[#2383e2] px-3 py-1.5 text-[12px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-50"
                >
                  {method === "oauth" && <ExternalLink className="h-3 w-3" />}
                  {method === "oauth"
                    ? busy
                      ? "Waiting for approval…"
                      : provider.connected && provider.authType === "oauth"
                        ? "Sign in again"
                        : activeAuthMethod?.label || "Sign in with browser"
                    : busy
                      ? "Connecting…"
                      : method === "local"
                        ? "Save & refresh models"
                        : provider.connected && provider.hasStoredCredential
                          ? "Update credentials"
                          : "Connect"}
                </button>

                {provider.connected && provider.id !== "mlx-local" && onVerify && (
                  <button
                    type="button"
                    disabled={verifying || busy}
                    onClick={() => void handleVerify()}
                    className="inline-flex items-center gap-1.5 rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 py-1.5 text-[12px] font-medium text-[#37352f] hover:bg-[#f7f6f3] disabled:opacity-50"
                  >
                    {verifying && <Loader2 className="h-3 w-3 animate-spin" />}
                    {verifying ? "Testing…" : "Test connection"}
                  </button>
                )}

                {provider.connected &&
                  provider.id !== "mlx-local" &&
                  provider.hasStoredCredential !== false && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDisconnect()}
                      className="rounded-[6px] px-2.5 py-1.5 text-[12px] font-medium text-[#d44c47] hover:bg-[#fdebeb]"
                    >
                      Disconnect
                    </button>
                  )}

                {provider.connected &&
                  provider.id !== "mlx-local" &&
                  provider.authType === "env" &&
                  provider.hasStoredCredential === false && (
                    <span className="text-[11px] text-[#6f6e69]">
                      Using {provider.authSource ?? "environment variable"} (saving
                      credentials above overrides it)
                    </span>
                  )}
              </div>
            </>
          )}

          {signInState && (
            <div className="space-y-2.5 rounded-[6px] border border-[rgba(35,131,226,0.22)] bg-white p-3 text-[12px]">
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1">
                  {signInState.instructions && (
                    <div className="text-[#37352f]">{signInState.instructions}</div>
                  )}
                  {signInState.flowType === "device_code" && (
                    <div className="text-[11px] text-[#6f6e69]">
                      Approve the sign-in in your browser — Anvil will finish
                      automatically.
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void handleCancelSignIn()}
                  className="shrink-0 rounded-[5px] px-2 py-0.5 text-[11px] font-medium text-[#6f6e69] hover:bg-[#f4f3f0] hover:text-[#37352f]"
                >
                  Cancel
                </button>
              </div>

              {signInState.userCode && (
                <div className="flex items-center gap-2">
                  <div className="rounded-[5px] bg-[#f4f3f0] px-2.5 py-1 font-mono text-[14px] font-semibold tracking-wider text-[#2383e2]">
                    {signInState.userCode}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleCopyCode(signInState.userCode!)}
                    className="inline-flex items-center gap-1 rounded-[5px] border border-[rgba(55,53,47,0.16)] bg-white px-2 py-1 text-[11px] font-medium text-[#37352f] hover:bg-[#f7f6f3]"
                  >
                    {copiedCode ? (
                      <>
                        <Check className="h-3 w-3 text-[#2f6b4a]" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3 text-[#6f6e69]" />
                        Copy code
                      </>
                    )}
                  </button>
                </div>
              )}

              <div>
                <button
                  type="button"
                  onClick={() => openExternalUrl(signInState.url)}
                  className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[#2383e2] hover:underline"
                >
                  <ExternalLink className="h-3 w-3" />
                  Open sign-in page
                </button>
              </div>

              {signInState.supportsManualCode && (
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={manualCode}
                    onChange={(e) => setManualCode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleFinishManualCode();
                    }}
                    placeholder="Browser didn’t return? Paste redirect URL…"
                    className="min-w-0 flex-1 rounded-[5px] border border-[rgba(55,53,47,0.16)] px-2 py-1 font-mono text-[11px] outline-none focus:border-[#2383e2]"
                  />
                  <button
                    type="button"
                    disabled={!manualCode.trim()}
                    onClick={() => void handleFinishManualCode()}
                    className="rounded-[5px] bg-[#37352f] px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-40"
                  >
                    Finish
                  </button>
                </div>
              )}
            </div>
          )}

          {error && <p className="text-[11.5px] text-[#c2413c]">{error}</p>}
        </div>
      )}
    </div>
  );
}
