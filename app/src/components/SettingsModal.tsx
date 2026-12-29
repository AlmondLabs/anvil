import { useEffect, useState } from "react";
import {
  Cpu,
  FlaskConical,
  KeyRound,
  MessageSquareText,
  Plug,
  Sparkles,
  X,
} from "lucide-react";
import type {
  CatalogModelInfo,
  ClearSecretsInput,
  ConnectProviderInfo,
  MlxServerStatus,
  ModelSlot,
  ModelSlotRole,
  PostType,
  SecretStatus,
  WorkspaceSettings,
} from "../../../shared/types.ts";
import {
  McpServersSection,
  type ServerDraft,
} from "./settings/McpServersSection.tsx";
import { PlaygroundSection } from "./settings/PlaygroundSection.tsx";
import {
  PromptsSection,
  VoiceSection,
} from "./settings/PromptsAndVoiceSection.tsx";
import { ProvidersSection } from "./settings/ProvidersSection.tsx";

export type SettingsSection =
  | "providers"
  | "prompts"
  | "voice"
  | "mcp"
  | "playground";

interface SettingsModalProps {
  initialSettings: WorkspaceSettings;
  secretStatus: SecretStatus;
  providers: ConnectProviderInfo[];
  models: CatalogModelInfo[];
  mlxStatus: MlxServerStatus | null;
  initialSection?: SettingsSection;
  onSave: (
    next: WorkspaceSettings,
    clearSecrets?: ClearSecretsInput,
  ) => Promise<void>;
  onUpdateModelSlot: (role: ModelSlotRole, next: ModelSlot) => Promise<void>;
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
  onClose: () => void;
}

const SECTION_TITLES: Record<SettingsSection, string> = {
  providers: "Providers",
  prompts: "Tab Prompts",
  voice: "Voice Profiles",
  mcp: "MCP Servers",
  playground: "Playground & Telemetry",
};

export function SettingsModal({
  initialSettings,
  secretStatus,
  providers,
  models,
  mlxStatus,
  initialSection = "providers",
  onSave,
  onUpdateModelSlot,
  onProvidersChanged,
  onRefreshCatalog,
  onRefreshMlx,
  onStartMlx,
  onStopMlx,
  onVerifyProvider,
  onClose,
}: SettingsModalProps) {
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [draft, setDraft] = useState<WorkspaceSettings>(
    structuredClone(initialSettings),
  );
  const [voiceTab, setVoiceTab] = useState<PostType>("long-form");
  const [saving, setSaving] = useState(false);
  const [clearMcpIds, setClearMcpIds] = useState<Set<string>>(() => new Set());
  const [serverForm, setServerForm] = useState<ServerDraft | null>(null);
  const [importOpen, setImportOpen] = useState(false);

  // Escape closes nested MCP sub-forms before dismissing the modal.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (serverForm) {
        setServerForm(null);
      } else if (importOpen) {
        setImportOpen(false);
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, serverForm, importOpen]);

  const buildClearSecrets = (): ClearSecretsInput | undefined => {
    const clearSecrets: ClearSecretsInput = {};
    if (clearMcpIds.size > 0) {
      clearSecrets.mcpServers = Array.from(clearMcpIds);
    }
    return clearSecrets.mcpServers ? clearSecrets : undefined;
  };

  const hasUnsavedNonProviderChanges =
    clearMcpIds.size > 0 ||
    draft.coreTabPrompt !== initialSettings.coreTabPrompt ||
    JSON.stringify(draft.voiceProfiles) !==
      JSON.stringify(initialSettings.voiceProfiles) ||
    JSON.stringify(draft.mcpServers) !==
      JSON.stringify(initialSettings.mcpServers);

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave(draft, buildClearSecrets());
      onClose();
    } catch {
      // Error toast is shown by workspace handler; keep modal open.
    } finally {
      setSaving(false);
    }
  };

  const navItemClass = (id: SettingsSection) =>
    `flex h-7 w-full items-center gap-2 rounded-[6px] px-2 text-left text-[13px] transition-colors ${
      section === id
        ? "bg-[rgba(55,53,47,0.08)] font-medium text-[#37352f]"
        : "text-[#6f6e69] hover:bg-[rgba(55,53,47,0.055)] hover:text-[#37352f]"
    }`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(15,15,15,0.4)] p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="notion-dialog flex h-[min(82vh,700px)] w-full max-w-4xl overflow-hidden rounded-[12px]">
        <nav className="flex w-52 shrink-0 flex-col border-r border-[rgba(55,53,47,0.09)] bg-[#f8f8f7] p-3">
          <div className="mb-3 px-2 text-[12px] font-semibold text-[#37352f]">
            Settings
          </div>

          <div className="space-y-4">
            <div className="space-y-0.5">
              <div className="px-2 pb-1 text-[10.5px] font-medium text-[#9b9a97]">
                Writing &amp; AI
              </div>
              <button
                type="button"
                onClick={() => setSection("providers")}
                className={navItemClass("providers")}
              >
                <Cpu className="h-3.5 w-3.5 shrink-0" />
                Providers
              </button>
              <button
                type="button"
                onClick={() => setSection("prompts")}
                className={navItemClass("prompts")}
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                Tab Prompts
              </button>
              <button
                type="button"
                onClick={() => setSection("voice")}
                className={navItemClass("voice")}
              >
                <MessageSquareText className="h-3.5 w-3.5 shrink-0" />
                Voice Profiles
              </button>
            </div>

            <div className="space-y-0.5">
              <div className="px-2 pb-1 text-[10.5px] font-medium text-[#9b9a97]">
                Connections
              </div>
              <button
                type="button"
                onClick={() => setSection("mcp")}
                className={navItemClass("mcp")}
              >
                <Plug className="h-3.5 w-3.5 shrink-0" />
                MCP Servers
              </button>
            </div>

            <div className="space-y-0.5">
              <div className="px-2 pb-1 text-[10.5px] font-medium text-[#9b9a97]">
                Tuning
              </div>
              <button
                type="button"
                onClick={() => setSection("playground")}
                className={navItemClass("playground")}
              >
                <FlaskConical className="h-3.5 w-3.5 shrink-0" />
                Playground
              </button>
            </div>
          </div>

          <div className="mt-auto flex items-center gap-1.5 rounded-[6px] bg-[rgba(55,53,47,0.04)] px-2 py-1.5 text-[10.5px] text-[#6f6e69]">
            <KeyRound className="h-3 w-3 shrink-0" />
            <span>
              {secretStatus.backend === "keychain"
                ? "macOS Keychain"
                : secretStatus.backend === "memory"
                  ? "In-memory"
                  : "settings.json"}
            </span>
          </div>
        </nav>

        <div className="flex min-w-0 flex-1 flex-col bg-white">
          <div className="flex h-12 shrink-0 items-center justify-between border-b border-[rgba(55,53,47,0.08)] px-7">
            <h2 className="text-[15px] font-semibold text-[#37352f]">
              {SECTION_TITLES[section]}
            </h2>
            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-7 items-center justify-center rounded-[5px] text-[#9b9a97] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-7 py-5">
            {section === "providers" && (
              <ProvidersSection
                draft={draft}
                providers={providers}
                models={models}
                mlxStatus={mlxStatus}
                onUpdateSlot={(role, nextSlot: ModelSlot) => {
                  setDraft((prev) => {
                    const key = role === "inline" ? "inlineModel" : "editorialModel";
                    return {
                      ...prev,
                      [key]: nextSlot,
                      ...(role === "inline"
                        ? { activeProvider: nextSlot.provider }
                        : {}),
                    };
                  });
                  void onUpdateModelSlot(role, nextSlot);
                }}
                onProvidersChanged={(payload) => {
                  onProvidersChanged(payload);
                  if (payload.settings) {
                    setDraft((prev) => ({
                      ...prev,
                      providerConfigs: payload.settings!.providerConfigs,
                      customEndpoints: payload.settings!.customEndpoints,
                    }));
                  }
                }}
                onRefreshCatalog={onRefreshCatalog}
                onRefreshMlx={onRefreshMlx}
                onStartMlx={onStartMlx}
                onStopMlx={onStopMlx}
                onVerifyProvider={onVerifyProvider}
              />
            )}

            {section === "prompts" && (
              <PromptsSection
                coreTabPrompt={draft.coreTabPrompt}
                onChangePrompt={(coreTabPrompt) =>
                  setDraft((prev) => ({ ...prev, coreTabPrompt }))
                }
              />
            )}

            {section === "voice" && (
              <VoiceSection
                voiceTab={voiceTab}
                profile={draft.voiceProfiles[voiceTab]}
                onSelectVoiceTab={setVoiceTab}
                onUpdateProfile={(patch) =>
                  setDraft((prev) => ({
                    ...prev,
                    voiceProfiles: {
                      ...prev.voiceProfiles,
                      [voiceTab]: {
                        ...prev.voiceProfiles[voiceTab],
                        ...patch,
                      },
                    },
                  }))
                }
              />
            )}

            {section === "mcp" && (
              <McpServersSection
                mcpServers={draft.mcpServers}
                secretStatus={secretStatus}
                clearMcpIds={clearMcpIds}
                serverForm={serverForm}
                importOpen={importOpen}
                onChangeServerForm={setServerForm}
                onChangeImportOpen={setImportOpen}
                onChangeServers={(mcpServers) =>
                  setDraft((prev) => ({ ...prev, mcpServers }))
                }
                onMarkClearMcpId={(id) =>
                  setClearMcpIds((prev) => {
                    const next = new Set(prev);
                    next.add(id);
                    return next;
                  })
                }
                onUnmarkClearMcpId={(id) =>
                  setClearMcpIds((prev) => {
                    const next = new Set(prev);
                    next.delete(id);
                    return next;
                  })
                }
              />
            )}

            {section === "playground" && <PlaygroundSection draft={draft} />}
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[rgba(55,53,47,0.08)] px-7 py-3">
            {section === "providers" && !hasUnsavedNonProviderChanges ? (
              <>
                <span className="text-[11.5px] text-[#9b9a97]">
                  Provider &amp; model changes apply immediately
                </span>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-[6px] bg-[#2383e2] px-4 py-1.5 text-[12.5px] font-medium text-white hover:bg-[#1b6ec2]"
                >
                  Done
                </button>
              </>
            ) : (
              <>
                <span />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onClose}
                    className="rounded-[6px] px-3 py-1.5 text-[12.5px] font-medium text-[#6f6e69] hover:bg-[rgba(55,53,47,0.06)] hover:text-[#37352f]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSave()}
                    className="rounded-[6px] bg-[#2383e2] px-4 py-1.5 text-[12.5px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-50"
                  >
                    {saving ? "Saving…" : "Save Changes"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
