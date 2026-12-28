import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  createMemorySecrets,
  loadSettingsWithSecrets,
  mcpServerSecretAccount,
  providerSecretAccount,
  saveSettingsWithSecrets,
} from "../daemon/secrets.ts";
import { getSettings, saveSettings } from "../daemon/storage.ts";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-secrets-test-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("secrets & keychain migration", () => {
  it("migrates plaintext provider and MCP bearer tokens out of settings.json and redacts public output", async () => {
    const initial = getSettings(tempDir);
    saveSettings(tempDir, {
      providerConfigs: {
        ...initial.providerConfigs,
        anthropic: {
          ...initial.providerConfigs.anthropic,
          apiKey: "sk-ant-legacy-secret",
        },
      },
      mcpServers: [
        {
          id: "research",
          name: "Research MCP",
          enabled: true,
          transport: "http",
          url: "http://127.0.0.1:41414/mcp",
          bearerToken: "mcp-legacy-token",
        },
      ],
    });

    const secrets = createMemorySecrets();
    const loaded = await loadSettingsWithSecrets(tempDir, secrets);

    // Migrated into secret backend as canonical pi-ai ApiKeyCredential JSON
    expect(await secrets.get(providerSecretAccount("anthropic"))).toBe(
      JSON.stringify({ type: "api_key", key: "sk-ant-legacy-secret" }),
    );
    expect(await secrets.get(mcpServerSecretAccount("research"))).toBe("mcp-legacy-token");

    // Resolved internally for daemon calls
    expect(loaded.resolved.providerConfigs.anthropic.apiKey).toBe("sk-ant-legacy-secret");
    expect(loaded.resolved.mcpServers[0].bearerToken).toBe("mcp-legacy-token");

    // Redacted in public settings
    expect(loaded.publicSettings.providerConfigs.anthropic.apiKey).toBe("");
    expect(loaded.publicSettings.mcpServers[0].bearerToken).toBe("");
    expect(loaded.secretStatus.backend).toBe("memory");
    expect(loaded.secretStatus.providers.anthropic).toBe(true);
    expect(loaded.secretStatus.mcpServers.research).toBe(true);

    // Scrubbed from settings.json on disk
    const rawDisk = JSON.parse(
      fs.readFileSync(path.join(tempDir, "settings.json"), "utf8"),
    ) as {
      providerConfigs: { anthropic: { apiKey: string } };
      mcpServers: Array<{ bearerToken?: string }>;
    };
    expect(rawDisk.providerConfigs.anthropic.apiKey).toBe("");
    expect(rawDisk.mcpServers[0].bearerToken).toBe("");
  });

  it("preserves stored secrets on non-secret edits and deletes on explicit clear or server removal", async () => {
    const secrets = createMemorySecrets();
    await saveSettingsWithSecrets(tempDir, secrets, {
      activeProvider: "openai-compatible",
      providerConfigs: {
        ...getSettings(tempDir).providerConfigs,
        "openai-compatible": {
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1-mini",
          apiKey: "sk-openai-123",
        },
      },
      mcpServers: [
        {
          id: "s1",
          name: "Server 1",
          enabled: true,
          transport: "http",
          url: "http://127.0.0.1:9001/mcp",
          bearerToken: "tok-s1",
        },
        {
          id: "s2",
          name: "Server 2",
          enabled: true,
          transport: "http",
          url: "http://127.0.0.1:9002/mcp",
          bearerToken: "tok-s2",
        },
      ],
    });

    // Updating model/name with empty secrets leaves stored values intact
    const afterEdit = await saveSettingsWithSecrets(tempDir, secrets, {
      providerConfigs: {
        ...getSettings(tempDir).providerConfigs,
        "openai-compatible": {
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1",
          apiKey: "",
        },
      },
      mcpServers: [
        {
          id: "s1",
          name: "Server 1 Renamed",
          enabled: true,
          transport: "http",
          url: "http://127.0.0.1:9001/mcp",
          bearerToken: "",
        },
        {
          id: "s2",
          name: "Server 2",
          enabled: true,
          transport: "http",
          url: "http://127.0.0.1:9002/mcp",
          bearerToken: "",
        },
      ],
    });
    expect(afterEdit.resolved.providerConfigs["openai-compatible"].model).toBe("gpt-4.1");
    expect(afterEdit.resolved.providerConfigs["openai-compatible"].apiKey).toBe("sk-openai-123");
    expect(afterEdit.resolved.mcpServers[0].bearerToken).toBe("tok-s1");
    expect(afterEdit.resolved.mcpServers[1].bearerToken).toBe("tok-s2");

    // Explicit clear + removing s2 deletes both secrets
    const afterClear = await saveSettingsWithSecrets(
      tempDir,
      secrets,
      {
        mcpServers: [afterEdit.publicSettings.mcpServers[0]],
      },
      { providers: ["openai-compatible"], mcpServers: ["s1"] },
    );
    expect(afterClear.secretStatus.providers["openai-compatible"]).toBe(false);
    expect(afterClear.secretStatus.mcpServers.s1).toBe(false);
    expect(await secrets.get(mcpServerSecretAccount("s2"))).toBeNull();
  });
});
