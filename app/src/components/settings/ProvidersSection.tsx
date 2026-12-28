import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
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
  WorkspaceSettings,
} from "../../../../shared/types.ts";
import {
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
}

function authBadgeLabel(p: ConnectProviderInfo): string {
  if (p.authType === "oauth") return "Signed in";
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
}: ProvidersSectionProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [addingOpen, setAddingOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [refreshingAll, setRefreshingAll] = useState(false);

  // Poll MLX status while the managed server is starting / downloading weights.
  useEffect(() => {
    if (mlxStatus?.state !== "starting") return;
    const timer = setInterval(() => {
      void onRefreshMlx();
    }, 1500);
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

  const getSlotStatus = (
    slot: ModelSlot,
  ): { label: string; tone: "ok" | "warn" | "info" } => {
    if (slot.provider === "mlx-local") {
      if (!mlxStatus) return { label: "Ready", tone: "ok" };
      if (mlxStatus.state === "running") {
        return {
          label: mlxStatus.managed ? "Running" : "Running (ext)",
          tone: "ok",
        };
      }
      if (mlxStatus.state === "starting") {
        return { label: "Starting…", tone: "info" };
      }
      if (mlxStatus.state === "stopped") {
        return { label: "Auto-starts", tone: "ok" };
      }
      if (mlxStatus.state === "missing_runtime") {
        return { label: "Install mlx-lm", tone: "warn" };
      }
      return { label: "Server error", tone: "warn" };
    }
    const normalized = slot.provider === "gemini" ? "google" : slot.provider;
    const ready = providers.some(
      (p) => (p.id === slot.provider || p.id === normalized) && p.connected,
    );
    return ready
      ? { label: "Ready", tone: "ok" }
      : { label: "Connect provider", tone: "warn" };
  };

  const preferredMlxModel =
    draft.editorialModel.provider === "mlx-local"
      ? draft.editorialModel.model
      : draft.inlineModel.provider === "mlx-local"
        ? draft.inlineModel.model
        : draft.providerConfigs["mlx-local"]?.model ||
          "mlx-community/Qwen2.5-1.5B-Instruct-4bit";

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
              badge.tone === "ok"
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
          onChange={(next) => onUpdateSlot(role, next)}
        />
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
              Chat, ⌘K, and distillation a stronger reasoning model.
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
            "Right Chat (pi-durable SQLite), ⌘K rewrites & Context Pack distillation",
            draft.editorialModel,
            true,
          )}
        </div>
      </div>

      <div className="space-y-2.5 border-t border-[rgba(55,53,47,0.08)] pt-5">
        <div>
          <h3 className="text-[13px] font-semibold text-[#37352f]">
            Connected Providers
          </h3>
          <p className="text-[12.5px] text-[#6f6e69]">
            API keys and OAuth tokens are stored in your OS Keychain. Anthropic
            uses API keys; ChatGPT, OpenRouter, GitHub Copilot, and others also
            support browser sign-in.
          </p>
        </div>

        <div className="divide-y divide-[rgba(55,53,47,0.07)] overflow-hidden rounded-[8px] border border-[rgba(55,53,47,0.1)] bg-white">
          {connected.length === 0 && (
            <div className="px-3.5 py-3 text-[12.5px] text-[#6f6e69]">
              No providers connected yet. Add one below to choose a model.
            </div>
          )}
          {connected.map((p) => (
            <ProviderRow
              key={p.id}
              provider={p}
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

function ProviderRow({
  provider,
  open,
  mlxStatus,
  preferredMlxModel,
  onStartMlx,
  onStopMlx,
  onToggle,
  onChanged,
}: {
  provider: ConnectProviderInfo;
  open: boolean;
  mlxStatus?: MlxServerStatus | null;
  preferredMlxModel: string;
  onStartMlx: (opts?: { model?: string; baseUrl?: string }) => Promise<void>;
  onStopMlx: () => Promise<void>;
  onToggle: () => void;
  onChanged: (payload: {
    providers: ConnectProviderInfo[];
    models: CatalogModelInfo[];
    settings?: WorkspaceSettings;
  }) => void;
}) {
  const defaultMethod = provider.authMethods[0]?.id ?? "api_key";
  const [method, setMethod] = useState<"api_key" | "oauth" | "local">(
    defaultMethod,
  );
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signInState, setSignInState] = useState<{
    url: string;
    instructions: string | null;
    userCode?: string;
  } | null>(null);
  const [manualCode, setManualCode] = useState("");
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    setBaseUrl(provider.baseUrl ?? "");
  }, [provider.baseUrl]);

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

  const handleConnect = async () => {
    setBusy(true);
    setError(null);
    try {
      if (method === "oauth") {
        const res = await apiStartProviderSignIn(provider.id);
        setSignInState(res);
        openExternalUrl(res.url);
        stopPolling();
        pollTimerRef.current = setInterval(() => {
          void apiProviderSignInStatus(provider.id)
            .then(async (status) => {
              if (status.status === "done" || status.connected) {
                stopPolling();
                setSignInState(null);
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
              }
            })
            .catch(() => {});
        }, 1200);
        return;
      }

      const res = await apiConnectProvider(provider.id, {
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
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

  const canSubmit =
    method === "oauth" ||
    method === "local" ||
    apiKey.trim().length > 0 ||
    (provider.supportsBaseUrl && baseUrl.trim() !== (provider.baseUrl ?? ""));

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
            provider.connected ? "bg-[#448361]" : "bg-[#d5d4cf]"
          }`}
        />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[#37352f]">
          {provider.name}
        </span>
        <span className="shrink-0 font-mono text-[10px] text-[#9b9a97]">
          {provider.modelCount > 0 ? `${provider.modelCount} models` : ""}
        </span>
        {provider.connected && (
          <span className="shrink-0 rounded-full bg-[#edf3ec] px-2 py-0.5 text-[10px] font-medium text-[#2f6b4a]">
            {authBadgeLabel(provider)}
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-3 border-t border-[rgba(55,53,47,0.06)] bg-[#fafaf9] px-9 py-3">
          {provider.id === "mlx-local" && mlxStatus && (
            <div className="space-y-2 rounded-[7px] border border-[rgba(55,53,47,0.1)] bg-white p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[11.5px] font-semibold text-[#37352f]">
                    Anvil Managed MLX Server
                  </div>
                  <div className="truncate font-mono text-[10.5px] text-[#6f6e69]">
                    {mlxStatus.state === "running"
                      ? mlxStatus.managed
                        ? `Running (managed · PID ${mlxStatus.pid ?? "?"})`
                        : "Running (external server adopted)"
                      : mlxStatus.state === "starting"
                        ? `Starting & loading ${mlxStatus.model ?? preferredMlxModel}…`
                        : mlxStatus.state === "missing_runtime"
                          ? "mlx-lm not installed"
                          : mlxStatus.state === "error"
                            ? "Server error"
                            : "Stopped (auto-starts on use)"}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {mlxStatus.state === "running" && mlxStatus.managed ? (
                    <button
                      type="button"
                      onClick={() => void onStopMlx()}
                      className="inline-flex items-center gap-1 rounded-[5px] border border-[rgba(212,76,71,0.3)] bg-white px-2.5 py-1 text-[11px] font-medium text-[#c2413c] hover:bg-[#fdebeb]"
                    >
                      <Square className="h-2.5 w-2.5 fill-current" />
                      Stop Server
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={
                        mlxStatus.state === "starting" ||
                        mlxStatus.state === "missing_runtime"
                      }
                      onClick={() =>
                        void onStartMlx({
                          model: preferredMlxModel,
                          baseUrl: baseUrl.trim() || undefined,
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-[5px] bg-[#2383e2] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-50"
                    >
                      <Play className="h-2.5 w-2.5 fill-current" />
                      {mlxStatus.state === "starting"
                        ? "Starting…"
                        : "Start Server"}
                    </button>
                  )}
                </div>
              </div>

              {(mlxStatus.model || mlxStatus.loadedModels.length > 0) && (
                <div className="text-[10.5px] text-[#6f6e69]">
                  Model:{" "}
                  <span className="font-mono text-[#37352f]">
                    {mlxStatus.loadedModels[0] ?? mlxStatus.model}
                  </span>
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
          )}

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
                  {m.id === "oauth" ? "Browser sign-in" : m.label}
                </button>
              ))}
            </div>
          )}

          {provider.supportsBaseUrl && (
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[#6f6e69]">
                Base URL
              </span>
              <input
                type="text"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="http://127.0.0.1:8080/v1"
                className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 py-1.5 font-mono text-[12px] text-[#37352f] outline-none focus:border-[#2383e2]"
              />
            </label>
          )}

          {method !== "oauth" && (
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[#6f6e69]">
                API Key{" "}
                {method === "local" && (
                  <span className="font-normal text-[#9b9a97]">(optional)</span>
                )}
              </span>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && canSubmit && !busy) {
                    void handleConnect();
                  }
                }}
                placeholder={
                  provider.connected && method !== "local"
                    ? "Saved in Keychain — enter to replace"
                    : method === "local"
                      ? "Optional Bearer token"
                      : "Paste API key (checked before saving)"
                }
                className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 py-1.5 font-mono text-[12px] text-[#37352f] outline-none focus:border-[#2383e2]"
              />
            </label>
          )}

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
                  ? "Waiting for browser…"
                  : provider.connected
                    ? "Sign in again"
                    : "Sign in with browser"
                : busy
                  ? "Checking…"
                  : method === "local"
                    ? "Save & refresh models"
                    : provider.connected
                      ? "Replace key"
                      : "Connect"}
            </button>

            {provider.connected && provider.id !== "mlx-local" && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleDisconnect()}
                className="rounded-[6px] px-2.5 py-1.5 text-[12px] font-medium text-[#d44c47] hover:bg-[#fdebeb]"
              >
                Disconnect
              </button>
            )}
          </div>

          {signInState && (
            <div className="space-y-2 rounded-[6px] border border-[rgba(35,131,226,0.2)] bg-white p-2.5 text-[12px]">
              {signInState.instructions && (
                <div className="text-[#37352f]">{signInState.instructions}</div>
              )}
              {signInState.userCode && (
                <div className="font-mono text-[14px] font-semibold tracking-wider text-[#2383e2]">
                  {signInState.userCode}
                </div>
              )}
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
            </div>
          )}

          {error && <p className="text-[11.5px] text-[#c2413c]">{error}</p>}
        </div>
      )}
    </div>
  );
}
