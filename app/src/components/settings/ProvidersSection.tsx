import { useState } from "react";
import type {
  ModelSlot,
  ModelSlotRole,
  SecretStatus,
  TabProviderKind,
  WorkspaceSettings,
} from "../../../../shared/types.ts";

const PROVIDER_OPTIONS: Array<{ kind: TabProviderKind; label: string; short: string }> = [
  { kind: "anthropic", label: "Anthropic (prompt-cached)", short: "Anthropic" },
  { kind: "openai-compatible", label: "OpenAI-Compatible", short: "OpenAI-Compat" },
  { kind: "gemini", label: "Google Gemini", short: "Gemini" },
  { kind: "mlx-local", label: "Local Apple Silicon MLX (HTTP)", short: "Local MLX" },
];

interface ProvidersSectionProps {
  draft: WorkspaceSettings;
  secretStatus: SecretStatus;
  clearProviders: Set<TabProviderKind>;
  onUpdateSlot: (role: ModelSlotRole, patch: Partial<ModelSlot>) => void;
  onUpdateProviderConfig: (
    kind: TabProviderKind,
    patch: Partial<{ baseUrl: string; model: string; apiKey: string }>,
  ) => void;
  onClearStoredKey: (kind: TabProviderKind) => void;
}

export function ProvidersSection({
  draft,
  secretStatus,
  clearProviders,
  onUpdateSlot,
  onUpdateProviderConfig,
  onClearStoredKey,
}: ProvidersSectionProps) {
  const [credTab, setCredTab] = useState<TabProviderKind>(
    draft.inlineModel.provider,
  );
  const credConfig = draft.providerConfigs[credTab];
  const hasStoredKey =
    secretStatus.providers[credTab] && !clearProviders.has(credTab);

  const renderSlotCard = (
    role: ModelSlotRole,
    title: string,
    subtitle: string,
    slot: ModelSlot,
  ) => {
    const ready =
      slot.provider === "mlx-local" ||
      (secretStatus.providers[slot.provider] &&
        !clearProviders.has(slot.provider)) ||
      Boolean(draft.providerConfigs[slot.provider].apiKey?.trim());

    return (
      <div className="space-y-3 rounded-[8px] border border-[rgba(55,53,47,0.12)] bg-[#f8f8f7] p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="text-[13px] font-semibold text-[#37352f]">
              {title}
            </div>
            <div className="text-[11.5px] text-[#6f6e69]">{subtitle}</div>
          </div>
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
              ready
                ? "bg-[#edf3ec] text-[#2f6b4a]"
                : "bg-[#fbf3db] text-[#8f6216]"
            }`}
          >
            {ready ? "Ready" : "Key needed"}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-[#6f6e69]">
              Provider
            </span>
            <select
              value={slot.provider}
              onChange={(e) => {
                const nextProvider = e.target.value as TabProviderKind;
                onUpdateSlot(role, {
                  provider: nextProvider,
                  model: draft.providerConfigs[nextProvider].model,
                });
                setCredTab(nextProvider);
              }}
              className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 py-1.5 text-[12.5px] text-[#37352f] outline-none focus:border-[#2383e2]"
            >
              {PROVIDER_OPTIONS.map((opt) => (
                <option key={opt.kind} value={opt.kind}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-[#6f6e69]">Model</span>
            <input
              type="text"
              value={slot.model}
              onChange={(e) => onUpdateSlot(role, { model: e.target.value })}
              className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 py-1.5 font-mono text-[12px] text-[#37352f] outline-none focus:border-[#2383e2]"
            />
          </label>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <div>
          <h3 className="text-[13px] font-semibold text-[#37352f]">
            Model Routing
          </h3>
          <p className="text-[12.5px] text-[#6f6e69]">
            Keep inline completions ultra-fast while giving critique chat, ⌘K,
            and distillation a stronger model. Both slots share Keychain keys.
          </p>
        </div>

        <div className="grid gap-3">
          {renderSlotCard(
            "inline",
            "Fast Inline",
            "Tab autocomplete & block-settled Next-Edit (streaming fetch)",
            draft.inlineModel,
          )}
          {renderSlotCard(
            "editorial",
            "Editorial",
            "Right Chat (pi-durable), ⌘K rewrites & Context Pack distillation",
            draft.editorialModel,
          )}
        </div>
      </div>

      <div className="space-y-3 border-t border-[rgba(55,53,47,0.08)] pt-5">
        <div>
          <h3 className="text-[13px] font-semibold text-[#37352f]">
            Provider Credentials &amp; Endpoints
          </h3>
          <p className="text-[12.5px] text-[#6f6e69]">
            API keys are stored securely in macOS Keychain.
          </p>
        </div>

        <div className="inline-flex flex-wrap rounded-[7px] bg-[#f7f6f3] p-0.5">
          {PROVIDER_OPTIONS.map((opt) => {
            const configured =
              opt.kind === "mlx-local" ||
              (secretStatus.providers[opt.kind] && !clearProviders.has(opt.kind)) ||
              Boolean(draft.providerConfigs[opt.kind].apiKey?.trim());
            return (
              <button
                key={opt.kind}
                type="button"
                onClick={() => setCredTab(opt.kind)}
                className={`inline-flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-[12px] font-medium transition-colors ${
                  credTab === opt.kind
                    ? "bg-white text-[#37352f] shadow-[0_1px_2px_rgba(15,15,15,0.08)]"
                    : "text-[#6f6e69] hover:text-[#37352f]"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    configured ? "bg-[#448361]" : "bg-[#cfcec9]"
                  }`}
                />
                <span>{opt.short}</span>
              </button>
            );
          })}
        </div>

        <div className="max-w-lg space-y-3">
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-[#37352f]">
              Base URL
            </span>
            <input
              type="text"
              value={credConfig.baseUrl}
              onChange={(e) =>
                onUpdateProviderConfig(credTab, { baseUrl: e.target.value })
              }
              className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-3 py-2 font-mono text-[12px] text-[#37352f] outline-none focus:border-[#2383e2]"
            />
          </label>

          <label className="block space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[12px] font-medium text-[#37352f]">
                API Key{" "}
                {credTab === "mlx-local" && (
                  <span className="font-normal text-[#9b9a97]">(optional)</span>
                )}
              </span>
              {hasStoredKey && (
                <button
                  type="button"
                  onClick={() => onClearStoredKey(credTab)}
                  className="text-[11px] font-medium text-[#d44c47] hover:underline"
                >
                  Clear saved
                </button>
              )}
            </div>
            <input
              type="password"
              value={credConfig.apiKey ?? ""}
              onChange={(e) =>
                onUpdateProviderConfig(credTab, { apiKey: e.target.value })
              }
              placeholder={
                hasStoredKey
                  ? "Saved in Keychain — enter to replace"
                  : credTab === "mlx-local"
                    ? "Not required for localhost"
                    : "sk-..."
              }
              className="w-full rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-3 py-2 font-mono text-[12px] text-[#37352f] outline-none focus:border-[#2383e2]"
            />
          </label>
        </div>
      </div>
    </div>
  );
}
