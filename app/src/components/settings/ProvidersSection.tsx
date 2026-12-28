import type { TabProviderKind, WorkspaceSettings } from "../../../../shared/types.ts";

const PROVIDER_LABELS: Record<TabProviderKind, string> = {
  anthropic: "Anthropic (prompt-cached)",
  "openai-compatible": "OpenAI-Compatible (GPT-mini / Mercury / etc.)",
  gemini: "Google Gemini",
  "mlx-local": "Local Apple Silicon MLX (HTTP)",
};

interface ProvidersSectionProps {
  draft: WorkspaceSettings;
  hasStoredKey: boolean;
  onChangeProvider: (kind: TabProviderKind) => void;
  onUpdateConfig: (patch: Partial<{ baseUrl: string; model: string; apiKey: string }>) => void;
  onClearStoredKey: () => void;
}

export function ProvidersSection({
  draft,
  hasStoredKey,
  onChangeProvider,
  onUpdateConfig,
  onClearStoredKey,
}: ProvidersSectionProps) {
  const activeConfig = draft.providerConfigs[draft.activeProvider];

  return (
    <div className="max-w-lg space-y-5">
      <p className="text-[13px] text-[#6f6e69]">
        Choose the model used for Tab autocomplete, Next-Edit, ⌘K, and Editorial
        Chat. API keys are saved in macOS Keychain.
      </p>

      <div className="space-y-4">
        <label className="block space-y-1.5">
          <span className="text-[12px] font-medium text-[#37352f]">
            Active Provider
          </span>
          <select
            value={draft.activeProvider}
            onChange={(e) => onChangeProvider(e.target.value as TabProviderKind)}
            className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-3 py-2 text-[13px] text-[#37352f] outline-none focus:border-[#2383e2]"
          >
            {(Object.keys(PROVIDER_LABELS) as TabProviderKind[]).map((kind) => (
              <option key={kind} value={kind}>
                {PROVIDER_LABELS[kind]}
              </option>
            ))}
          </select>
        </label>

        <label className="block space-y-1.5">
          <span className="text-[12px] font-medium text-[#37352f]">Model</span>
          <input
            type="text"
            value={activeConfig.model}
            onChange={(e) => onUpdateConfig({ model: e.target.value })}
            className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-3 py-2 font-mono text-[12.5px] text-[#37352f] outline-none focus:border-[#2383e2]"
          />
        </label>

        <label className="block space-y-1.5">
          <span className="text-[12px] font-medium text-[#37352f]">Base URL</span>
          <input
            type="text"
            value={activeConfig.baseUrl}
            onChange={(e) => onUpdateConfig({ baseUrl: e.target.value })}
            className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-3 py-2 font-mono text-[12.5px] text-[#37352f] outline-none focus:border-[#2383e2]"
          />
        </label>

        <label className="block space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-[#37352f]">
              API Key{" "}
              {draft.activeProvider === "mlx-local" && (
                <span className="font-normal text-[#9b9a97]">(optional)</span>
              )}
            </span>
            {hasStoredKey && (
              <button
                type="button"
                onClick={onClearStoredKey}
                className="text-[11px] font-medium text-[#d44c47] hover:underline"
              >
                Clear saved
              </button>
            )}
          </div>
          <input
            type="password"
            value={activeConfig.apiKey ?? ""}
            onChange={(e) => onUpdateConfig({ apiKey: e.target.value })}
            placeholder={
              hasStoredKey
                ? "Saved in Keychain — enter to replace"
                : draft.activeProvider === "mlx-local"
                  ? "Not required for localhost"
                  : "sk-..."
            }
            className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-3 py-2 font-mono text-[12.5px] text-[#37352f] outline-none focus:border-[#2383e2]"
          />
        </label>
      </div>
    </div>
  );
}
