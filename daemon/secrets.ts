import type {
  ClearSecretsInput,
  McpServerConfig,
  SecretStatus,
  TabProviderKind,
  WebSearchSecretProvider,
  WebSearchSettings,
  WorkspaceSettings,
} from "../shared/types.ts";
import { DEFAULT_WEB_SEARCH_SETTINGS } from "../shared/defaults.ts";
import { getSettings, saveSettings } from "./storage.ts";

export interface SecretBackend {
  backend: "keychain" | "memory" | "file";
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<void>;
}

const KEYCHAIN_SERVICE = "anvil";
const DEFAULT_PROVIDER_KINDS: TabProviderKind[] = [
  "anthropic",
  "openai-compatible",
  "gemini",
  "mlx-local",
];

function extractSecretKey(raw: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { type?: string; key?: string; access?: string };
      if (parsed.type === "api_key") return parsed.key?.trim() ?? "";
      if (parsed.type === "oauth") return parsed.access ? "__oauth__" : "";
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function providerSecretAccount(kind: TabProviderKind): string {
  return `provider:${kind}`;
}

export function mcpServerSecretAccount(serverId: string): string {
  return `mcp:${serverId}:token`;
}

export function webSearchSecretAccount(provider: WebSearchSecretProvider): string {
  return `web-search:${provider}`;
}

const WEB_SEARCH_SECRET_FIELDS: ReadonlyArray<{
  provider: WebSearchSecretProvider;
  field: "tavilyApiKey" | "exaApiKey" | "braveApiKey";
}> = [
  { provider: "tavily", field: "tavilyApiKey" },
  { provider: "exa", field: "exaApiKey" },
  { provider: "brave", field: "braveApiKey" },
];

function isNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /not found|no password|no matching|errSecItemNotFound/i.test(msg);
}

export function createMemorySecrets(): SecretBackend & {
  entries: Map<string, string>;
} {
  const entries = new Map<string, string>();
  return {
    backend: "memory",
    entries,
    async get(account) {
      return entries.get(account) ?? null;
    },
    async set(account, value) {
      entries.set(account, value);
    },
    async delete(account) {
      entries.delete(account);
    },
  };
}

export function createFileFallbackSecrets(): SecretBackend {
  return {
    backend: "file",
    async get() {
      return null;
    },
    async set() {
      // No-op: values stay in settings.json when OS keychain is unavailable.
    },
    async delete() {
      // No-op.
    },
  };
}

export async function createKeychainSecrets(): Promise<SecretBackend> {
  try {
    const { Entry } = await import("@napi-rs/keyring");
    // Probe once so headless or sandboxed environments fall back cleanly.
    const probe = new Entry(KEYCHAIN_SERVICE, "__anvil_probe__");
    try {
      probe.getPassword();
    } catch (err) {
      if (!isNotFoundError(err)) {
        return createFileFallbackSecrets();
      }
    }
    return {
      backend: "keychain",
      async get(account) {
        try {
          const entry = new Entry(KEYCHAIN_SERVICE, account);
          const value = entry.getPassword();
          return value ?? null;
        } catch (err) {
          if (isNotFoundError(err)) return null;
          throw err;
        }
      },
      async set(account, value) {
        const entry = new Entry(KEYCHAIN_SERVICE, account);
        entry.setPassword(value);
      },
      async delete(account) {
        try {
          const entry = new Entry(KEYCHAIN_SERVICE, account);
          entry.deletePassword();
        } catch (err) {
          if (isNotFoundError(err)) return;
          throw err;
        }
      },
    };
  } catch {
    return createFileFallbackSecrets();
  }
}

export function stripSettingsSecrets(
  settings: WorkspaceSettings,
): WorkspaceSettings {
  const providerConfigs: WorkspaceSettings["providerConfigs"] = {};
  for (const [kind, cfg] of Object.entries(settings.providerConfigs)) {
    providerConfigs[kind] = { ...cfg, apiKey: "" };
  }
  return {
    ...settings,
    providerConfigs,
    mcpServers: settings.mcpServers.map((s) => ({
      ...s,
      bearerToken: "",
    })),
    ...(settings.webSearch
      ? {
          webSearch: {
            ...settings.webSearch,
            tavilyApiKey: "",
            exaApiKey: "",
            braveApiKey: "",
          },
        }
      : {}),
  };
}

function buildSecretStatus(
  backend: SecretBackend["backend"],
  resolved: WorkspaceSettings,
  extraProviders?: Record<string, boolean>,
): SecretStatus {
  const mcpServers: Record<string, boolean> = {};
  for (const server of resolved.mcpServers) {
    mcpServers[server.id] = Boolean(server.bearerToken?.trim());
  }
  const providers: Record<string, boolean> = { ...extraProviders };
  for (const [kind, cfg] of Object.entries(resolved.providerConfigs)) {
    providers[kind] = Boolean(providers[kind] || cfg.apiKey?.trim());
  }
  const webSearch: Partial<Record<WebSearchSecretProvider, boolean>> = {};
  for (const { provider, field } of WEB_SEARCH_SECRET_FIELDS) {
    webSearch[provider] = Boolean(resolved.webSearch?.[field]?.trim());
  }
  return {
    backend,
    providers,
    mcpServers,
    webSearch,
  };
}

export interface LoadedSettingsBundle {
  resolved: WorkspaceSettings;
  publicSettings: WorkspaceSettings;
  secretStatus: SecretStatus;
}

function collectProviderKeys(settings: WorkspaceSettings): string[] {
  const keys = new Set<string>(DEFAULT_PROVIDER_KINDS);
  for (const k of Object.keys(settings.providerConfigs)) keys.add(k);
  if (settings.inlineModel?.provider) keys.add(settings.inlineModel.provider);
  if (settings.editorialModel?.provider) keys.add(settings.editorialModel.provider);
  return Array.from(keys);
}

export async function loadSettingsWithSecrets(
  dataDir: string,
  secrets: SecretBackend,
): Promise<LoadedSettingsBundle> {
  const disk = getSettings(dataDir);
  const providerKeys = collectProviderKeys(disk);

  if (secrets.backend !== "file") {
    let migrated = false;
    for (const kind of providerKeys) {
      const diskKey = disk.providerConfigs[kind]?.apiKey?.trim();
      if (diskKey) {
        await secrets.set(
          providerSecretAccount(kind),
          JSON.stringify({ type: "api_key", key: diskKey }),
        );
        migrated = true;
      }
    }
    for (const server of disk.mcpServers) {
      const diskToken = server.bearerToken?.trim();
      if (diskToken) {
        await secrets.set(mcpServerSecretAccount(server.id), diskToken);
        migrated = true;
      }
    }
    if (disk.webSearch) {
      for (const { provider, field } of WEB_SEARCH_SECRET_FIELDS) {
        const diskKey = disk.webSearch[field]?.trim();
        if (diskKey) {
          await secrets.set(webSearchSecretAccount(provider), diskKey);
          migrated = true;
        }
      }
    }
    if (migrated) {
      saveSettings(dataDir, stripSettingsSecrets(disk));
    }

    const resolved: WorkspaceSettings = structuredClone(stripSettingsSecrets(disk));
    const extraProviders: Record<string, boolean> = {};
    for (const kind of providerKeys) {
      const raw = await secrets.get(providerSecretAccount(kind));
      const val = extractSecretKey(raw);
      if (val === "__oauth__") {
        extraProviders[kind] = true;
        if (resolved.providerConfigs[kind]) {
          resolved.providerConfigs[kind].apiKey = "";
        }
      } else {
        if (resolved.providerConfigs[kind]) {
          resolved.providerConfigs[kind].apiKey = val;
        }
        extraProviders[kind] = Boolean(val);
      }
    }
    for (const server of resolved.mcpServers) {
      const token = await secrets.get(mcpServerSecretAccount(server.id));
      server.bearerToken = token ?? "";
    }
    const resolvedWebSearch: WebSearchSettings = {
      ...DEFAULT_WEB_SEARCH_SETTINGS,
      ...resolved.webSearch,
    };
    for (const { provider, field } of WEB_SEARCH_SECRET_FIELDS) {
      const key = await secrets.get(webSearchSecretAccount(provider));
      resolvedWebSearch[field] = key ?? "";
    }
    resolved.webSearch = resolvedWebSearch;

    return {
      resolved,
      publicSettings: stripSettingsSecrets(resolved),
      secretStatus: buildSecretStatus(secrets.backend, resolved, extraProviders),
    };
  }

  return {
    resolved: disk,
    publicSettings: stripSettingsSecrets(disk),
    secretStatus: buildSecretStatus("file", disk),
  };
}

export async function saveSettingsWithSecrets(
  dataDir: string,
  secrets: SecretBackend,
  patch: Partial<WorkspaceSettings>,
  clearSecrets?: ClearSecretsInput,
): Promise<LoadedSettingsBundle> {
  const currentDisk = getSettings(dataDir);
  const allKinds = new Set<string>(collectProviderKeys(currentDisk));
  if (patch.providerConfigs) {
    for (const k of Object.keys(patch.providerConfigs)) allKinds.add(k);
  }

  if (secrets.backend !== "file") {
    // Write newly supplied non-empty provider secrets; empty/undefined preserves stored value.
    if (patch.providerConfigs) {
      for (const kind of allKinds) {
        const nextKey = patch.providerConfigs[kind]?.apiKey;
        if (typeof nextKey === "string" && nextKey.trim().length > 0) {
          await secrets.set(
            providerSecretAccount(kind),
            JSON.stringify({ type: "api_key", key: nextKey.trim() }),
          );
        }
      }
    }

    // Write newly supplied non-empty MCP server tokens; delete tokens for removed servers.
    if (Array.isArray(patch.mcpServers)) {
      const nextIds = new Set(patch.mcpServers.map((s) => s.id));
      for (const oldServer of currentDisk.mcpServers) {
        if (!nextIds.has(oldServer.id)) {
          await secrets.delete(mcpServerSecretAccount(oldServer.id));
        }
      }
      for (const server of patch.mcpServers) {
        const nextToken = server.bearerToken;
        if (typeof nextToken === "string" && nextToken.trim().length > 0) {
          await secrets.set(mcpServerSecretAccount(server.id), nextToken.trim());
        }
      }
    }

    // Write newly supplied non-empty web search API keys.
    if (patch.webSearch) {
      for (const { provider, field } of WEB_SEARCH_SECRET_FIELDS) {
        const nextKey = patch.webSearch[field];
        if (typeof nextKey === "string" && nextKey.trim().length > 0) {
          await secrets.set(webSearchSecretAccount(provider), nextKey.trim());
        }
      }
    }

    // Explicitly delete cleared secrets.
    if (clearSecrets?.providers) {
      for (const kind of clearSecrets.providers) {
        await secrets.delete(providerSecretAccount(kind));
      }
    }
    if (clearSecrets?.mcpServers) {
      for (const serverId of clearSecrets.mcpServers) {
        await secrets.delete(mcpServerSecretAccount(serverId));
      }
    }
    if (clearSecrets?.webSearch) {
      for (const provider of clearSecrets.webSearch) {
        await secrets.delete(webSearchSecretAccount(provider));
      }
    }

    const sanitizedServers: McpServerConfig[] | undefined = Array.isArray(patch.mcpServers)
      ? patch.mcpServers.map((s) => ({ ...s, bearerToken: "" }))
      : undefined;

    const sanitizedWebSearch: WebSearchSettings | undefined = patch.webSearch
      ? {
          ...DEFAULT_WEB_SEARCH_SETTINGS,
          ...currentDisk.webSearch,
          ...patch.webSearch,
          tavilyApiKey: "",
          exaApiKey: "",
          braveApiKey: "",
        }
      : undefined;

    const sanitizedProviderConfigs: WorkspaceSettings["providerConfigs"] | undefined =
      patch.providerConfigs ? {} : undefined;
    if (sanitizedProviderConfigs && patch.providerConfigs) {
      for (const kind of allKinds) {
        const prev = currentDisk.providerConfigs[kind];
        const inc = patch.providerConfigs[kind];
        sanitizedProviderConfigs[kind] = {
          baseUrl: inc?.baseUrl ?? prev?.baseUrl ?? "",
          model: inc?.model ?? prev?.model ?? "",
          apiKey: "",
        };
      }
    }

    const sanitizedPatch: Partial<WorkspaceSettings> = {
      ...patch,
      ...(sanitizedProviderConfigs ? { providerConfigs: sanitizedProviderConfigs } : {}),
      ...(sanitizedServers ? { mcpServers: sanitizedServers } : {}),
      ...(sanitizedWebSearch ? { webSearch: sanitizedWebSearch } : {}),
    };
    saveSettings(dataDir, sanitizedPatch);
    return loadSettingsWithSecrets(dataDir, secrets);
  }

  // File fallback mode: keep non-empty values, apply explicit clears.
  const nextProviderConfigs = structuredClone(currentDisk.providerConfigs);
  if (patch.providerConfigs) {
    for (const kind of allKinds) {
      const incoming = patch.providerConfigs[kind];
      if (!incoming) continue;
      const prev = currentDisk.providerConfigs[kind] ?? { baseUrl: "", model: "", apiKey: "" };
      const incomingKey =
        typeof incoming.apiKey === "string" && incoming.apiKey.trim().length > 0
          ? incoming.apiKey.trim()
          : prev.apiKey;
      nextProviderConfigs[kind] = {
        ...prev,
        ...incoming,
        apiKey: incomingKey,
      };
    }
  }
  if (clearSecrets?.providers) {
    for (const kind of clearSecrets.providers) {
      if (nextProviderConfigs[kind]) {
        nextProviderConfigs[kind].apiKey = "";
      }
    }
  }

  const clearedMcpIds = new Set(clearSecrets?.mcpServers ?? []);
  const prevServerById = new Map(currentDisk.mcpServers.map((s) => [s.id, s]));
  const nextMcpServers = Array.isArray(patch.mcpServers)
    ? patch.mcpServers.map((incoming) => {
        if (clearedMcpIds.has(incoming.id)) {
          return { ...incoming, bearerToken: "" };
        }
        const incomingToken = incoming.bearerToken?.trim();
        if (incomingToken) {
          return { ...incoming, bearerToken: incomingToken };
        }
        const prev = prevServerById.get(incoming.id);
        return { ...incoming, bearerToken: prev?.bearerToken ?? "" };
      })
    : currentDisk.mcpServers.map((s) =>
        clearedMcpIds.has(s.id) ? { ...s, bearerToken: "" } : s,
      );

  const clearedWebSearch = new Set(clearSecrets?.webSearch ?? []);
  const nextWebSearch: WebSearchSettings = {
    ...DEFAULT_WEB_SEARCH_SETTINGS,
    ...currentDisk.webSearch,
    ...patch.webSearch,
  };
  for (const { provider, field } of WEB_SEARCH_SECRET_FIELDS) {
    if (clearedWebSearch.has(provider)) {
      nextWebSearch[field] = "";
    } else {
      const incomingKey = patch.webSearch?.[field]?.trim();
      nextWebSearch[field] = incomingKey || currentDisk.webSearch?.[field] || "";
    }
  }

  saveSettings(dataDir, {
    ...patch,
    providerConfigs: nextProviderConfigs,
    mcpServers: nextMcpServers,
    webSearch: nextWebSearch,
  });
  return loadSettingsWithSecrets(dataDir, secrets);
}
