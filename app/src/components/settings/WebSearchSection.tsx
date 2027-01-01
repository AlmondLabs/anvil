import { Check, KeyRound } from "lucide-react";
import type {
  SecretStatus,
  WebSearchProvider,
  WebSearchSecretProvider,
  WebSearchSettings,
} from "../../../../shared/types.ts";
import { DEFAULT_WEB_SEARCH_SETTINGS } from "../../../../shared/defaults.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";

interface WebSearchSectionProps {
  webSearch?: WebSearchSettings;
  secretStatus: SecretStatus;
  clearWebSearch: Set<WebSearchSecretProvider>;
  onChangeWebSearch: (next: WebSearchSettings) => void;
  onMarkClearWebSearch: (provider: WebSearchSecretProvider) => void;
  onUnmarkClearWebSearch: (provider: WebSearchSecretProvider) => void;
}

const PROVIDER_OPTIONS: ReadonlyArray<{
  value: WebSearchProvider;
  label: string;
  description: string;
}> = [
  {
    value: "auto",
    label: "Auto (recommended)",
    description:
      "Uses the first configured backend (Tavily → Exa → Brave → SearXNG), falling back to zero-key DuckDuckGo.",
  },
  {
    value: "duckduckgo",
    label: "DuckDuckGo (free, no key)",
    description:
      "Works out of the box with no API key. Heavy bursts may occasionally hit rate limits or bot checks.",
  },
  {
    value: "tavily",
    label: "Tavily",
    description:
      "AI-oriented web search with 1,000 free monthly credits (no credit card required).",
  },
  {
    value: "exa",
    label: "Exa",
    description:
      "Neural/semantic search with highlighted excerpts and a free starter tier.",
  },
  {
    value: "brave",
    label: "Brave Search",
    description: "Independent web index via the Brave Search REST API.",
  },
  {
    value: "searxng",
    label: "SearXNG (self-hosted)",
    description:
      "Point at your own local or remote SearXNG instance with JSON output enabled.",
  },
];

const API_KEY_FIELDS: ReadonlyArray<{
  provider: WebSearchSecretProvider;
  field: "tavilyApiKey" | "exaApiKey" | "braveApiKey";
  label: string;
  placeholder: string;
  hint: string;
}> = [
  {
    provider: "tavily",
    field: "tavilyApiKey",
    label: "Tavily API key",
    placeholder: "tvly-…",
    hint: "Optional — free tier available at app.tavily.com",
  },
  {
    provider: "exa",
    field: "exaApiKey",
    label: "Exa API key",
    placeholder: "exa-…",
    hint: "Optional — free credits available at dashboard.exa.ai",
  },
  {
    provider: "brave",
    field: "braveApiKey",
    label: "Brave Search API key",
    placeholder: "BSA…",
    hint: "Optional — api.search.brave.com",
  },
];

export function WebSearchSection({
  webSearch,
  secretStatus,
  clearWebSearch,
  onChangeWebSearch,
  onMarkClearWebSearch,
  onUnmarkClearWebSearch,
}: WebSearchSectionProps) {
  const current: WebSearchSettings = {
    ...DEFAULT_WEB_SEARCH_SETTINGS,
    ...webSearch,
  };
  const selectedOption =
    PROVIDER_OPTIONS.find((o) => o.value === current.provider) ??
    PROVIDER_OPTIONS[0];

  const update = (patch: Partial<WebSearchSettings>) => {
    onChangeWebSearch({
      ...current,
      ...patch,
    });
  };

  return (
    <div className="space-y-5">
      <p className="text-[13px] text-ink-secondary">
        Powers the built-in <code className="rounded bg-[rgba(55,53,47,0.06)] px-1 font-mono text-[12px]">search_web</code>{" "}
        tool in Editorial chat across all models (including local MLX). API keys
        are stored securely on this Mac in{" "}
        {secretStatus.backend === "keychain"
          ? "macOS Keychain"
          : secretStatus.backend === "memory"
            ? "memory"
            : "settings.json"}
        .
      </p>

      <div className="space-y-1.5">
        <label
          htmlFor="anvil-web-search-provider"
          className="block text-[12px] font-medium text-ink"
        >
          Search backend
        </label>
        <select
          id="anvil-web-search-provider"
          value={current.provider}
          onChange={(e) =>
            update({ provider: e.target.value as WebSearchProvider })
          }
          className="h-9 w-full rounded-[8px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 text-[13px] text-ink outline-none focus:border-accent"
        >
          {PROVIDER_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        <p className="text-[11.5px] text-ink-muted">
          {selectedOption.description}
        </p>
      </div>

      <div className="space-y-3 border-t border-[rgba(55,53,47,0.08)] pt-4">
        <div className="text-[11.5px] font-medium text-ink-secondary">
          Optional provider keys
        </div>

        {API_KEY_FIELDS.map(({ provider, field, label, placeholder, hint }) => {
          const isCleared = clearWebSearch.has(provider);
          const hasStored =
            Boolean(secretStatus.webSearch?.[provider]) && !isCleared;
          const draftValue = current[field] ?? "";

          return (
            <div key={provider} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor={`anvil-ws-${provider}`}
                  className="text-[12px] font-medium text-ink"
                >
                  {label}
                </label>
                {hasStored && !draftValue.trim() ? (
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center gap-1 rounded-[5px] bg-[#edf3ec] px-1.5 py-0.5 text-[10.5px] font-medium text-[#2f6b4a]">
                      <Check className="h-2.5 w-2.5" />
                      {secretStatus.backend === "keychain"
                        ? "Saved in Keychain"
                        : "Saved"}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => onMarkClearWebSearch(provider)}
                      className="h-6 px-1.5 text-[11px] text-ink-muted hover:text-danger-solid"
                    >
                      Clear
                    </Button>
                  </div>
                ) : isCleared ? (
                  <div className="flex items-center gap-2">
                    <span className="text-[10.5px] text-danger-solid">
                      Will be cleared on save
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => onUnmarkClearWebSearch(provider)}
                      className="h-6 px-1.5 text-[11px] text-ink-secondary"
                    >
                      Keep
                    </Button>
                  </div>
                ) : null}
              </div>
              <div className="relative flex items-center">
                <KeyRound className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-ink-muted" />
                <Input
                  id={`anvil-ws-${provider}`}
                  type="password"
                  value={draftValue}
                  placeholder={
                    hasStored ? "Leave blank to keep stored key" : placeholder
                  }
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    if (nextVal.trim() && isCleared) {
                      onUnmarkClearWebSearch(provider);
                    }
                    update({ [field]: nextVal });
                  }}
                  className="pl-8 font-mono text-[12px]"
                  autoComplete="off"
                />
              </div>
              <p className="text-[11px] text-ink-muted">{hint}</p>
            </div>
          );
        })}

        <div className="space-y-1.5 pt-1">
          <label
            htmlFor="anvil-ws-searxng"
            className="block text-[12px] font-medium text-ink"
          >
            SearXNG URL
          </label>
          <Input
            id="anvil-ws-searxng"
            type="url"
            value={current.searxngUrl ?? ""}
            placeholder="http://localhost:8080"
            onChange={(e) => update({ searxngUrl: e.target.value })}
            className="font-mono text-[12px]"
          />
          <p className="text-[11px] text-ink-muted">
            Optional self-hosted instance URL (must support{" "}
            <code className="font-mono">?format=json</code>).
          </p>
        </div>
      </div>
    </div>
  );
}
