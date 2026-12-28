import type {
  ClearSecretsInput,
  McpServerConfig,
  SecretStatus,
  TabProviderKind,
  WorkspaceSettings,
} from "../shared/types.ts";
import { getSettings, saveSettings } from "./storage.ts";

export interface SecretBackend {
  backend: "keychain" | "memory" | "file";
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<void>;
}

const KEYCHAIN_SERVICE = "anvil";
const PROVIDER_KINDS: TabProviderKind[] = [
  "anthropic",
  "openai-compatible",
  "gemini",
  "mlx-local",
];

export function providerSecretAccount(kind: TabProviderKind): string {
  return `provider:${kind}`;
}

export function mcpServerSecretAccount(serverId: string): string {
  return `mcp:${serverId}:token`;
}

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
  return {
    ...settings,
    providerConfigs: {
      anthropic: { ...settings.providerConfigs.anthropic, apiKey: "" },
      "openai-compatible": {
        ...settings.providerConfigs["openai-compatible"],
        apiKey: "",
      },
      gemini: { ...settings.providerConfigs.gemini, apiKey: "" },
      "mlx-local": { ...settings.providerConfigs["mlx-local"], apiKey: "" },
    },
    mcpServers: settings.mcpServers.map((s) => ({
      ...s,
      bearerToken: "",
    })),
  };
}

function buildSecretStatus(
  backend: SecretBackend["backend"],
  resolved: WorkspaceSettings,
): SecretStatus {
  const mcpServers: Record<string, boolean> = {};
  for (const server of resolved.mcpServers) {
    mcpServers[server.id] = Boolean(server.bearerToken?.trim());
  }
  return {
    backend,
    providers: {
      anthropic: Boolean(resolved.providerConfigs.anthropic.apiKey?.trim()),
      "openai-compatible": Boolean(
        resolved.providerConfigs["openai-compatible"].apiKey?.trim(),
      ),
      gemini: Boolean(resolved.providerConfigs.gemini.apiKey?.trim()),
      "mlx-local": Boolean(resolved.providerConfigs["mlx-local"].apiKey?.trim()),
    },
    mcpServers,
  };
}

export interface LoadedSettingsBundle {
  resolved: WorkspaceSettings;
  publicSettings: WorkspaceSettings;
  secretStatus: SecretStatus;
}

export async function loadSettingsWithSecrets(
  dataDir: string,
  secrets: SecretBackend,
): Promise<LoadedSettingsBundle> {
  const disk = getSettings(dataDir);

  if (secrets.backend !== "file") {
    let migrated = false;
    for (const kind of PROVIDER_KINDS) {
      const diskKey = disk.providerConfigs[kind].apiKey?.trim();
      if (diskKey) {
        await secrets.set(providerSecretAccount(kind), diskKey);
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
    if (migrated) {
      saveSettings(dataDir, stripSettingsSecrets(disk));
    }

    const resolved: WorkspaceSettings = structuredClone(stripSettingsSecrets(disk));
    for (const kind of PROVIDER_KINDS) {
      const val = await secrets.get(providerSecretAccount(kind));
      resolved.providerConfigs[kind].apiKey = val ?? "";
    }
    for (const server of resolved.mcpServers) {
      const token = await secrets.get(mcpServerSecretAccount(server.id));
      server.bearerToken = token ?? "";
    }

    return {
      resolved,
      publicSettings: stripSettingsSecrets(resolved),
      secretStatus: buildSecretStatus(secrets.backend, resolved),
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

  if (secrets.backend !== "file") {
    // Write newly supplied non-empty provider secrets; empty/undefined preserves stored value.
    if (patch.providerConfigs) {
      for (const kind of PROVIDER_KINDS) {
        const nextKey = patch.providerConfigs[kind]?.apiKey;
        if (typeof nextKey === "string" && nextKey.trim().length > 0) {
          await secrets.set(providerSecretAccount(kind), nextKey.trim());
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

    const sanitizedServers: McpServerConfig[] | undefined = Array.isArray(patch.mcpServers)
      ? patch.mcpServers.map((s) => ({ ...s, bearerToken: "" }))
      : undefined;

    const sanitizedPatch: Partial<WorkspaceSettings> = {
      ...patch,
      ...(patch.providerConfigs
        ? {
            providerConfigs: {
              anthropic: {
                ...currentDisk.providerConfigs.anthropic,
                ...patch.providerConfigs.anthropic,
                apiKey: "",
              },
              "openai-compatible": {
                ...currentDisk.providerConfigs["openai-compatible"],
                ...patch.providerConfigs["openai-compatible"],
                apiKey: "",
              },
              gemini: {
                ...currentDisk.providerConfigs.gemini,
                ...patch.providerConfigs.gemini,
                apiKey: "",
              },
              "mlx-local": {
                ...currentDisk.providerConfigs["mlx-local"],
                ...patch.providerConfigs["mlx-local"],
                apiKey: "",
              },
            },
          }
        : {}),
      ...(sanitizedServers ? { mcpServers: sanitizedServers } : {}),
    };
    saveSettings(dataDir, sanitizedPatch);
    return loadSettingsWithSecrets(dataDir, secrets);
  }

  // File fallback mode: keep non-empty values, apply explicit clears.
  const nextProviderConfigs = structuredClone(currentDisk.providerConfigs);
  if (patch.providerConfigs) {
    for (const kind of PROVIDER_KINDS) {
      const incoming = patch.providerConfigs[kind];
      if (!incoming) continue;
      const incomingKey =
        typeof incoming.apiKey === "string" && incoming.apiKey.trim().length > 0
          ? incoming.apiKey.trim()
          : currentDisk.providerConfigs[kind].apiKey;
      nextProviderConfigs[kind] = {
        ...currentDisk.providerConfigs[kind],
        ...incoming,
        apiKey: incomingKey,
      };
    }
  }
  if (clearSecrets?.providers) {
    for (const kind of clearSecrets.providers) {
      nextProviderConfigs[kind].apiKey = "";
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

  saveSettings(dataDir, {
    ...patch,
    providerConfigs: nextProviderConfigs,
    mcpServers: nextMcpServers,
  });
  return loadSettingsWithSecrets(dataDir, secrets);
}
