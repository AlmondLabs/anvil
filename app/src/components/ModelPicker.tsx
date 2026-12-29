import { useEffect, useMemo, useRef, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  Download,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  Search,
  Sparkles,
} from "lucide-react";
import type {
  CatalogModelInfo,
  ConnectProviderInfo,
  LocalModelStatus,
  ModelSlot,
  ReasoningEffort,
} from "../../../shared/types.ts";

function renderLocalBadge(status?: LocalModelStatus) {
  if (!status) return null;
  if (status === "available") {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#edf3ec] px-1.5 py-0.5 text-[10px] font-medium text-[#2f6b4a]"
        title="Downloaded locally on this device"
      >
        <HardDrive className="h-2.5 w-2.5" />
        Local
      </span>
    );
  }
  if (status === "downloading") {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#e8f1fb] px-1.5 py-0.5 text-[10px] font-medium text-[#1b6ec2]"
        title="Currently downloading"
      >
        <Loader2 className="h-2.5 w-2.5 animate-spin" />
        Downloading
      </span>
    );
  }
  if (status === "partial") {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#fbf3db] px-1.5 py-0.5 text-[10px] font-medium text-[#8f6216]"
        title="Partially downloaded; resumes on use"
      >
        Partial
      </span>
    );
  }
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#f4f3f0] px-1.5 py-0.5 text-[10px] font-medium text-[#6f6e69]"
      title="Not downloaded yet; downloads on first use"
    >
      <Download className="h-2.5 w-2.5" />
      Download
    </span>
  );
}

function normalizeProvider(id: string): string {
  return id === "gemini" ? "google" : id;
}

export function formatContextWindow(tokens: number): string {
  if (!tokens || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}k`;
}

export function formatPrice(cost: { input: number; output: number }): string {
  if (cost.input === 0 && cost.output === 0) return "";
  const fmt = (v: number) => (v >= 1 ? `$${v.toFixed(0)}` : `$${v.toFixed(2)}`);
  return `${fmt(cost.input)}/${fmt(cost.output)}`;
}

export function effortLabel(effort: ReasoningEffort): string {
  if (effort === "off") return "Off";
  if (effort === "xhigh") return "X-High";
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

interface ModelPickerProps {
  value: ModelSlot;
  models: CatalogModelInfo[];
  providers: ConnectProviderInfo[];
  showEffort?: boolean;
  compact?: boolean;
  align?: "left" | "right";
  onChange: (next: ModelSlot) => void;
}

export function ModelPicker({
  value,
  models,
  providers,
  showEffort = false,
  compact = false,
  align = "left",
  onChange,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showAllProviders, setShowAllProviders] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const connectedSet = useMemo(() => {
    const set = new Set<string>();
    for (const p of providers) {
      if (p.connected) set.add(p.id);
    }
    return set;
  }, [providers]);

  const normalizedCurrentProvider = normalizeProvider(value.provider);
  const currentModel = useMemo(
    () =>
      models.find(
        (m) =>
          normalizeProvider(m.provider) === normalizedCurrentProvider &&
          m.id === value.model,
      ),
    [models, normalizedCurrentProvider, value.model],
  );

  const currentProviderConnected =
    value.provider === "mlx-local" ||
    connectedSet.has(value.provider) ||
    connectedSet.has(normalizedCurrentProvider);

  useEffect(() => {
    if (!open) return;
    setTimeout(() => searchRef.current?.focus(), 20);
    const onMouseDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = models.filter((m) => {
      const isConnected = connectedSet.has(m.provider);
      if (!showAllProviders && !q && !isConnected) return false;
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q) ||
        m.providerName.toLowerCase().includes(q)
      );
    });

    const groups = new Map<
      string,
      { providerId: string; providerName: string; connected: boolean; models: CatalogModelInfo[] }
    >();
    for (const m of filtered) {
      let g = groups.get(m.provider);
      if (!g) {
        g = {
          providerId: m.provider,
          providerName: m.providerName,
          connected: connectedSet.has(m.provider),
          models: [],
        };
        groups.set(m.provider, g);
      }
      if (g.models.length < (q ? 40 : 25)) {
        g.models.push(m);
      }
    }
    return [...groups.values()].sort(
      (a, b) =>
        Number(b.connected) - Number(a.connected) ||
        a.providerName.localeCompare(b.providerName),
    );
  }, [models, connectedSet, query, showAllProviders]);

  const supportedEfforts = currentModel?.supportedThinkingLevels ?? [];
  const hasMultipleEfforts = showEffort && supportedEfforts.length > 1;
  const activeEffort = value.thinkingLevel ?? "off";
  const displayName = currentModel?.name || value.model || "Select model";
  const shortProvider =
    providers.find(
      (p) => p.id === value.provider || p.id === normalizedCurrentProvider,
    )?.name ?? value.provider;

  const trimmedQuery = query.trim();

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={
          compact
            ? "anvil-no-drag flex h-6 max-w-[190px] items-center gap-1 rounded-[5px] px-1.5 text-[11px] font-medium text-[#6f6e69] transition-colors hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
            : "flex w-full items-center justify-between gap-2 rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 py-1.5 text-left text-[12.5px] text-[#37352f] transition-colors hover:border-[rgba(55,53,47,0.28)]"
        }
        title={`${shortProvider} · ${value.model}`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {!compact && (
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                currentProviderConnected ? "bg-[#448361]" : "bg-[#cb912f]"
              }`}
            />
          )}
          <span className="truncate font-medium">{displayName}</span>
          {compact && hasMultipleEfforts && activeEffort !== "off" && (
            <span className="shrink-0 rounded bg-[#f4f3f0] px-1 text-[9.5px] text-[#6f6e69]">
              {effortLabel(activeEffort)}
            </span>
          )}
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {!compact && renderLocalBadge(currentModel?.localStatus)}
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#9b9a97]" />
        </span>
      </button>

      {open && (
        <div
          className={`notion-popover absolute z-50 mt-1.5 flex flex-col overflow-hidden rounded-[10px] ${
            compact
              ? `w-[320px] max-w-[90vw] ${align === "right" ? "right-0" : "left-0"}`
              : "inset-x-0 w-full"
          }`}
        >
          <div className="flex items-center gap-1.5 border-b border-[rgba(55,53,47,0.08)] px-2.5 py-2">
            <Search className="h-3.5 w-3.5 shrink-0 text-[#9b9a97]" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search models or type custom ID…"
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-[#37352f] placeholder:text-[#9b9a97] outline-none"
            />
          </div>

          {hasMultipleEfforts && (
            <div className="flex flex-wrap items-center gap-1 border-b border-[rgba(55,53,47,0.08)] bg-[#f8f8f7] px-2.5 py-1.5">
              <span className="mr-1 text-[10px] font-medium text-[#6f6e69]">
                Effort
              </span>
              {supportedEfforts.map((lvl) => {
                const active = activeEffort === lvl;
                return (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => onChange({ ...value, thinkingLevel: lvl })}
                    className={`rounded-[4px] px-1.5 py-0.5 text-[10.5px] font-medium transition-colors ${
                      active
                        ? "bg-[#2383e2] text-white"
                        : "bg-white text-[#6f6e69] ring-1 ring-[rgba(55,53,47,0.12)] hover:text-[#37352f]"
                    }`}
                  >
                    {effortLabel(lvl)}
                  </button>
                );
              })}
            </div>
          )}

          <div className="max-h-72 overflow-y-auto p-1.5">
            {grouped.length === 0 && !trimmedQuery && (
              <div className="px-2 py-4 text-center text-[12px] text-[#6f6e69]">
                No connected provider models yet.
              </div>
            )}

            {grouped.map((group) => (
              <div key={group.providerId} className="mb-1.5 last:mb-0">
                <div className="flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-[#9b9a97]">
                  <span>{group.providerName}</span>
                  {!group.connected && (
                    <span className="font-normal normal-case text-[#8f6216]">
                      Not connected
                    </span>
                  )}
                </div>
                {group.models.map((m) => {
                  const selected =
                    normalizeProvider(m.provider) === normalizedCurrentProvider &&
                    m.id === value.model;
                  const price = formatPrice(m.cost);
                  const ctx = formatContextWindow(m.contextWindow);
                  return (
                    <button
                      key={`${m.provider}:${m.id}`}
                      type="button"
                      title={m.name === m.id ? m.id : `${m.name} (${m.id})`}
                      onClick={() => {
                        const nextEffort =
                          value.thinkingLevel &&
                          m.supportedThinkingLevels.includes(value.thinkingLevel)
                            ? value.thinkingLevel
                            : showEffort && m.reasoning
                              ? m.supportedThinkingLevels.includes("medium")
                                ? "medium"
                                : m.supportedThinkingLevels[0]
                              : "off";
                        onChange({
                          provider: m.provider,
                          model: m.id,
                          thinkingLevel: nextEffort,
                        });
                        setOpen(false);
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 text-left transition-colors ${
                        selected
                          ? "bg-[rgba(35,131,226,0.09)] text-[#37352f]"
                          : "text-[#37352f] hover:bg-[rgba(55,53,47,0.055)]"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12px] font-medium">
                            {m.name}
                          </span>
                          {m.reasoning && (
                            <Brain className="h-3 w-3 shrink-0 text-[#6e56cf]" />
                          )}
                          {m.supportsImages && (
                            <ImageIcon className="h-3 w-3 shrink-0 text-[#9b9a97]" />
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 font-mono text-[10px] text-[#9b9a97]">
                          {ctx && <span>{ctx}</span>}
                          {price && <span>· {price}/1M</span>}
                          {m.supportsCache && <span>· cache</span>}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {renderLocalBadge(m.localStatus)}
                        {selected && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-[#2383e2]" />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            ))}

            {trimmedQuery && (
              <button
                type="button"
                onClick={() => {
                  onChange({
                    provider: value.provider,
                    model: trimmedQuery,
                    thinkingLevel: value.thinkingLevel,
                  });
                  setOpen(false);
                }}
                className="mt-1 flex w-full items-center gap-1.5 rounded-[6px] border border-dashed border-[rgba(55,53,47,0.16)] px-2 py-1.5 text-left text-[11.5px] text-[#6f6e69] hover:bg-[rgba(55,53,47,0.04)] hover:text-[#37352f]"
              >
                <Sparkles className="h-3 w-3 shrink-0" />
                <span className="truncate">
                  Use custom ID <span className="font-mono text-[#37352f]">{trimmedQuery}</span> on {shortProvider}
                </span>
              </button>
            )}
          </div>

          <div className="flex items-center justify-between border-t border-[rgba(55,53,47,0.08)] bg-[#f8f8f7] px-2.5 py-1.5 text-[10.5px] text-[#6f6e69]">
            <button
              type="button"
              onClick={() => setShowAllProviders((v) => !v)}
              className="font-medium text-[#2383e2] hover:underline"
            >
              {showAllProviders ? "Connected only" : "Show all providers"}
            </button>
            <span>{models.length} models</span>
          </div>
        </div>
      )}
    </div>
  );
}
