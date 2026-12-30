import { useMemo, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  Download,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  Sparkles,
} from "lucide-react";
import type {
  CatalogModelInfo,
  ConnectProviderInfo,
  LocalModelStatus,
  ModelSlot,
  ReasoningEffort,
} from "../../../shared/types.ts";
import { cn } from "../lib/utils.ts";
import { Badge } from "./ui/badge.tsx";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "./ui/command.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";

function renderLocalBadge(status?: LocalModelStatus) {
  if (!status) return null;
  if (status === "available") {
    return (
      <Badge tone="success" title="Downloaded locally on this device">
        <HardDrive className="h-2.5 w-2.5" />
        Local
      </Badge>
    );
  }
  if (status === "downloading") {
    return (
      <Badge tone="accent" title="Currently downloading">
        <Loader2 className="h-2.5 w-2.5 animate-spin" />
        Downloading
      </Badge>
    );
  }
  if (status === "partial") {
    return (
      <Badge tone="warning" title="Partially downloaded; resumes on use">
        Partial
      </Badge>
    );
  }
  return (
    <Badge
      tone="neutral"
      className="bg-[#f4f3f0]"
      title="Not downloaded yet; downloads on first use"
    >
      <Download className="h-2.5 w-2.5" />
      Download
    </Badge>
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
  side?: "top" | "bottom";
  onChange: (next: ModelSlot) => void;
}

export function ModelPicker({
  value,
  models,
  providers,
  showEffort = false,
  compact = false,
  align = "left",
  side = "bottom",
  onChange,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showAllProviders, setShowAllProviders] = useState(false);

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
      {
        providerId: string;
        providerName: string;
        connected: boolean;
        models: CatalogModelInfo[];
      }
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

  const selectModel = (m: CatalogModelInfo) => {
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
  };

  return (
    <Popover modal={false} open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent/30",
            compact
              ? "anvil-no-drag flex h-6 max-w-[190px] items-center gap-1 rounded-[5px] px-1.5 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
              : "flex w-full items-center justify-between gap-2 rounded-[6px] border border-border-strong bg-white px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:border-[rgba(55,53,47,0.28)]",
          )}
          title={`${shortProvider} · ${value.model}`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {!compact && (
              <span
                className={cn(
                  "h-1.5 w-1.5 shrink-0 rounded-full",
                  currentProviderConnected ? "bg-success-dot" : "bg-warning-dot",
                )}
              />
            )}
            <span className="truncate font-medium">{displayName}</span>
            {compact && hasMultipleEfforts && activeEffort !== "off" && (
              <span className="shrink-0 rounded bg-[#f4f3f0] px-1 text-[9.5px] text-ink-secondary">
                {effortLabel(activeEffort)}
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {!compact && renderLocalBadge(currentModel?.localStatus)}
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
          </span>
        </button>
      </PopoverTrigger>

      <PopoverContent
        side={side}
        align={align === "right" ? "end" : "start"}
        className={cn(
          "overflow-hidden p-0",
          compact
            ? "w-[320px] max-w-[90vw]"
            : "w-[var(--radix-popover-trigger-width)]",
        )}
      >
        <Command shouldFilter={false}>
          <CommandInput
            value={query}
            onValueChange={setQuery}
            placeholder="Search models or type custom ID…"
          />

          {hasMultipleEfforts && (
            <div className="flex flex-wrap items-center gap-1 border-b border-[rgba(55,53,47,0.08)] bg-surface-sidebar px-2.5 py-1.5">
              <span className="mr-1 text-[10px] font-medium text-ink-secondary">
                Effort
              </span>
              {supportedEfforts.map((lvl) => {
                const active = activeEffort === lvl;
                return (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => onChange({ ...value, thinkingLevel: lvl })}
                    className={cn(
                      "rounded-[4px] px-1.5 py-0.5 text-[10.5px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/35",
                      active
                        ? "bg-accent text-white"
                        : "bg-white text-ink-secondary ring-1 ring-[rgba(55,53,47,0.12)] hover:text-ink",
                    )}
                  >
                    {effortLabel(lvl)}
                  </button>
                );
              })}
            </div>
          )}

          <CommandList onWheel={(e) => e.stopPropagation()}>
            {grouped.length === 0 && !trimmedQuery && (
              <CommandEmpty>No connected provider models yet.</CommandEmpty>
            )}

            {grouped.map((group) => (
              <CommandGroup
                key={group.providerId}
                heading={
                  <span className="flex items-center justify-between">
                    <span>{group.providerName}</span>
                    {!group.connected && (
                      <span className="font-normal normal-case text-warning">
                        Not connected
                      </span>
                    )}
                  </span>
                }
              >
                {group.models.map((m) => {
                  const selected =
                    normalizeProvider(m.provider) === normalizedCurrentProvider &&
                    m.id === value.model;
                  const price = formatPrice(m.cost);
                  const ctx = formatContextWindow(m.contextWindow);
                  return (
                    <CommandItem
                      key={`${m.provider}:${m.id}`}
                      value={`${m.provider}:${m.id}`}
                      title={m.name === m.id ? m.id : `${m.name} (${m.id})`}
                      onSelect={() => selectModel(m)}
                      className={cn(
                        selected &&
                          "bg-[rgba(35,131,226,0.09)] data-[selected=true]:bg-[rgba(35,131,226,0.13)]",
                      )}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12px] font-medium">
                            {m.name}
                          </span>
                          {m.reasoning && (
                            <Brain className="h-3 w-3 shrink-0 text-ai" />
                          )}
                          {m.supportsImages && (
                            <ImageIcon className="h-3 w-3 shrink-0 text-ink-muted" />
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 font-mono text-[10px] text-ink-muted">
                          {ctx && <span>{ctx}</span>}
                          {price && <span>· {price}/1M</span>}
                          {m.supportsCache && <span>· cache</span>}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {renderLocalBadge(m.localStatus)}
                        {selected && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-accent" />
                        )}
                      </div>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ))}

            {trimmedQuery && (
              <CommandItem
                value={`__custom__:${trimmedQuery}`}
                onSelect={() => {
                  onChange({
                    provider: value.provider,
                    model: trimmedQuery,
                    thinkingLevel: value.thinkingLevel,
                  });
                  setOpen(false);
                }}
                className="mt-1 border border-dashed border-border-strong text-[11.5px] text-ink-secondary"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Sparkles className="h-3 w-3 shrink-0" />
                  <span className="truncate">
                    Use custom ID{" "}
                    <span className="font-mono text-ink">{trimmedQuery}</span> on{" "}
                    {shortProvider}
                  </span>
                </span>
              </CommandItem>
            )}
          </CommandList>

          <div className="flex items-center justify-between border-t border-[rgba(55,53,47,0.08)] bg-surface-sidebar px-2.5 py-1.5 text-[10.5px] text-ink-secondary">
            <button
              type="button"
              onClick={() => setShowAllProviders((v) => !v)}
              className="font-medium text-accent hover:underline"
            >
              {showAllProviders ? "Connected only" : "Show all providers"}
            </button>
            <span>{models.length} models</span>
          </div>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
