import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  createModels,
  createProvider,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { DEFAULT_SETTINGS } from "../shared/defaults.ts";
import { runCritiqueChatWithMcp, type ChatStreamEvent } from "../daemon/chat-engine.ts";
import { ChatHarnessManager } from "../daemon/chat-store.ts";
import { AnvilCredentialStore } from "../daemon/credentials.ts";
import { prepareDraftImage } from "../daemon/images.ts";
import { completeProviderText } from "../daemon/llm.ts";
import type { McpClientManager } from "../daemon/mcp-client.ts";
import { createAnvilModels, isMlxBaseModel, resolvePiModel } from "../daemon/pi-models.ts";
import { createOpenCodeOAuth } from "../daemon/opencode-oauth.ts";
import {
  AnvilProviders,
  formatProviderError,
  NO_SIGN_IN,
  OAUTH_FIRST_PROVIDERS,
} from "../daemon/providers.ts";
import { createMemorySecrets } from "../daemon/secrets.ts";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-providers-test-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("AnvilCredentialStore", () => {
  it("supports arbitrary provider IDs, legacy plaintext keys, and gemini->google fallback", async () => {
    const secrets = createMemorySecrets();
    secrets.entries.set("provider:anthropic", "sk-legacy-plain");
    secrets.entries.set("provider:gemini", "gem-legacy-key");

    const store = new AnvilCredentialStore(secrets);
    expect(await store.read("anthropic")).toEqual({
      type: "api_key",
      key: "sk-legacy-plain",
    });
    expect(await store.read("google")).toEqual({
      type: "api_key",
      key: "gem-legacy-key",
    });

    await store.modify("openrouter", async () => ({
      type: "api_key",
      key: "sk-or-123",
    }));
    const list = await store.list();
    expect(list.some((c) => c.providerId === "openrouter")).toBe(true);
    expect(list.some((c) => c.providerId === "anthropic")).toBe(true);

    await store.delete("openrouter");
    expect(await store.read("openrouter")).toBeUndefined();
  });
});

describe("AnvilProviders & pi-ai catalog", () => {
  it("lists built-in + custom providers, excludes Anthropic OAuth, and rolls back rejected keys", async () => {
    const secrets = createMemorySecrets();
    const credentials = new AnvilCredentialStore(secrets);
    const models = createAnvilModels({ credentials, settings: DEFAULT_SETTINGS });

    const providers = new AnvilProviders({ models, credentials });
    const list = await providers.list(DEFAULT_SETTINGS);

    const anthropic = list.find((p) => p.id === "anthropic");
    expect(anthropic).toBeDefined();
    expect(NO_SIGN_IN.has("anthropic")).toBe(true);
    expect(anthropic?.authMethods.some((m) => m.id === "oauth")).toBe(false);

    const mlx = list.find((p) => p.id === "mlx-local");
    expect(mlx?.connected).toBe(true);
    expect(mlx?.supportsBaseUrl).toBe(true);

    // Keyless mlx-local must resolve a non-empty placeholder apiKey for pi-ai's openai-completions adapter.
    const keylessMlxAuth = await models.getAuth("mlx-local");
    expect(keylessMlxAuth?.auth.apiKey).toBe("local");
    await credentials.modify("mlx-local", async () => ({
      type: "api_key",
      key: "mlx-secret-token",
    }));
    const keyedMlxAuth = await models.getAuth("mlx-local");
    expect(keyedMlxAuth?.auth.apiKey).toBe("mlx-secret-token");
    await credentials.delete("mlx-local");

    const openai = list.find((p) => p.id === "openai");
    expect(openai?.authMethods.some((m) => m.id === "oauth")).toBe(true);
    expect(
      openai?.authMethods.find((m) => m.id === "oauth")?.flowType,
    ).toBe("browser");

    // OpenCode Go & OpenCode Zen both offer OAuth device-code sign-in (no API key required).
    const opencodeGo = list.find((p) => p.id === "opencode-go");
    expect(opencodeGo).toBeDefined();
    expect(opencodeGo?.authMethods[0]?.id).toBe("oauth");
    expect(opencodeGo?.authMethods[0]?.flowType).toBe("device_code");
    expect(opencodeGo?.authMethods[0]?.label).toBe("Sign in with OpenCode");
    expect(opencodeGo?.authMethods.some((m) => m.id === "api_key")).toBe(true);

    const opencodeZen = list.find((p) => p.id === "opencode");
    expect(opencodeZen?.authMethods.some((m) => m.id === "oauth")).toBe(true);
    expect(
      opencodeZen?.authMethods.find((m) => m.id === "oauth")?.flowType,
    ).toBe("device_code");

    // OpenAI Codex is OAuth-only.
    const codex = list.find((p) => p.id === "openai-codex");
    expect(codex?.authMethods.map((m) => m.id)).toEqual(["oauth"]);
    expect(codex?.authMethods[0]?.flowType).toBe("browser");

    // Subscription OAuth-first providers put OAuth ahead of API key.
    for (const id of OAUTH_FIRST_PROVIDERS) {
      const entry = list.find((p) => p.id === id);
      expect(entry?.authMethods[0]?.id).toBe("oauth");
    }

    // Classifier-only providers with 0 chat models (like TypeSafe) are excluded.
    expect(list.find((p) => p.id === "typesafe")).toBeUndefined();

    // Multi-field cloud providers expose required fields and validate completeness.
    const cfWorkers = list.find((p) => p.id === "cloudflare-workers-ai");
    expect(
      cfWorkers?.authMethods[0]?.fields?.some(
        (f) => f.key === "CLOUDFLARE_ACCOUNT_ID" && f.required,
      ),
    ).toBe(true);
    await expect(
      providers.connectKey("cloudflare-workers-ai", "cf-only-key"),
    ).rejects.toThrow(/Cloudflare Account ID/i);
    expect(await credentials.read("cloudflare-workers-ai")).toBeUndefined();

    await providers.connectKey("cloudflare-workers-ai", "cf-api-key", {
      env: { CLOUDFLARE_ACCOUNT_ID: "acct-123" },
    });
    expect(await models.checkAuth("cloudflare-workers-ai")).toBeDefined();
    await providers.disconnect("cloudflare-workers-ai");

    // Amazon Bedrock accepts AWS_PROFILE without a bearer token.
    await providers.connectKey("amazon-bedrock", "", {
      env: { AWS_PROFILE: "work-profile" },
    });
    expect(await models.checkAuth("amazon-bedrock")).toBeDefined();
    await providers.disconnect("amazon-bedrock");

    // Azure requires resource name or base URL alongside API key.
    await expect(
      providers.connectKey("azure", "az-key"),
    ).rejects.toThrow(/Resource Name or Base URL/i);
    await providers.connectKey("azure", "az-key", {
      env: { AZURE_OPENAI_RESOURCE_NAME: "my-azure-res" },
    });
    expect(await models.checkAuth("azure")).toBeDefined();
    await providers.disconnect("azure");

    const catalog = await providers.listModels({ provider: "anthropic" });
    expect(catalog.length).toBeGreaterThan(0);
    expect(catalog.some((m) => m.id === "claude-sonnet-4-6")).toBe(true);

    // Legacy "gemini" alias resolves cleanly to pi-ai's "google" provider.
    const gemModel = resolvePiModel(models, "gemini", "gemini-2.5-flash-lite");
    expect(gemModel?.provider).toBe("google");

    // Verify rollback on connectKey failure when a provider's refreshModels throws.
    const failingModels = createModels({ credentials });
    failingModels.setProvider(
      createProvider({
        id: "flaky",
        name: "Flaky",
        baseUrl: "http://127.0.0.1:1",
        auth: {
          apiKey: {
            name: "Flaky key",
            login: async () => ({ type: "api_key", key: "k" }),
            resolve: async ({ credential }) =>
              credential?.key ? { auth: { apiKey: credential.key } } : undefined,
          },
        },
        models: [],
        fetchModels: async () => {
          throw new Error("401 Unauthorized");
        },
        api: {
          stream: () => {
            throw new Error("unused");
          },
          streamSimple: () => {
            throw new Error("unused");
          },
        },
      }),
    );

    const flakyProviders = new AnvilProviders({
      models: failingModels,
      credentials,
    });
    await expect(flakyProviders.connectKey("flaky", "bad-key")).rejects.toThrow(
      /rejected the key/i,
    );
    expect(await credentials.read("flaky")).toBeUndefined();
  });

  it("authenticates OpenCode Go via RFC 8628 device OAuth without needing an API key", async () => {
    let pollAttempt = 0;
    const sleepIntervals: number[] = [];
    const seenRequests: Array<{ url: string; body?: unknown }> = [];

    const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      seenRequests.push({ url, body });

      if (url.endsWith("/auth/device/code")) {
        return new Response(
          JSON.stringify({
            device_code: "dev-code-1",
            user_code: "ABCD-EFGH",
            verification_uri: "/console/device",
            verification_uri_complete:
              "/console/device?user_code=ABCD-EFGH&client_id=opencode-console-cli",
            expires_in: 600,
            interval: 2,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/auth/device/token")) {
        if (body?.grant_type === "refresh_token") {
          return new Response(
            JSON.stringify({
              access_token: "oc-access-refreshed",
              refresh_token: "oc-refresh-2",
              expires_in: 3600,
              org_id: "org_personal",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        pollAttempt += 1;
        if (pollAttempt === 1) {
          return new Response(
            JSON.stringify({ error: "authorization_pending" }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        if (pollAttempt === 2) {
          return new Response(
            JSON.stringify({ error: "slow_down" }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            access_token: "oc-access-1",
            refresh_token: "oc-refresh-1",
            expires_in: 3600,
            org_id: "org_personal",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/user")) {
        return new Response(
          JSON.stringify({ id: "usr_1", email: "writer@example.com" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/orgs")) {
        return new Response(
          JSON.stringify([{ id: "org_personal", name: "Personal Workspace" }]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const secrets = createMemorySecrets();
    const credentials = new AnvilCredentialStore(secrets);
    const models = createAnvilModels({
      credentials,
      settings: DEFAULT_SETTINGS,
      openCodeOAuth: {
        fetchImpl: mockFetch,
        sleepImpl: async (ms) => {
          sleepIntervals.push(ms);
        },
      },
    });
    const providers = new AnvilProviders({ models, credentials });

    const started = await providers.signIn("opencode-go");
    expect(started.flowType).toBe("device_code");
    expect(started.supportsManualCode).toBe(false);
    expect(started.userCode).toBe("ABCD-EFGH");
    expect(started.url).toBe(
      "https://opencode.ai/console/device?user_code=ABCD-EFGH&client_id=opencode-console-cli",
    );

    // Wait for background polling loop to complete.
    for (let i = 0; i < 40; i++) {
      if (providers.getSignInStatus("opencode-go").status === "done") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(providers.getSignInStatus("opencode-go").status).toBe("done");
    expect(sleepIntervals).toEqual([2000, 2000, 7000]);

    // Verify auth resolves via OAuth Bearer token with zero API key configured.
    const auth = await models.getAuth("opencode-go");
    expect(auth?.auth.apiKey).toBe("oc-access-1");
    expect(auth?.source).toBe("OAuth");

    const listed = await providers.list(DEFAULT_SETTINGS);
    const goInfo = listed.find((p) => p.id === "opencode-go");
    expect(goInfo?.connected).toBe(true);
    expect(goInfo?.authType).toBe("oauth");
    expect(goInfo?.authSource).toBe("Personal Workspace");
    expect(goInfo?.hasStoredCredential).toBe(true);

    // Verify refresh rotates access & refresh tokens cleanly.
    const oauth = createOpenCodeOAuth({ fetchImpl: mockFetch });
    const stored = await credentials.read("opencode-go");
    expect(stored?.type).toBe("oauth");
    if (stored?.type === "oauth") {
      const refreshed = await oauth.refresh(stored, new AbortController().signal);
      expect(refreshed.access).toBe("oc-access-refreshed");
      expect(refreshed.refresh).toBe("oc-refresh-2");
    }

    // Verify untrusted cross-origin verification URI is rejected.
    const evilFetch = async () =>
      new Response(
        JSON.stringify({
          device_code: "d",
          user_code: "AAAA-BBBB",
          verification_uri: "https://evil.example/phish",
          verification_uri_complete: "https://evil.example/phish?code=AAAA-BBBB",
          expires_in: 600,
          interval: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const evilModels = createAnvilModels({
      credentials: new AnvilCredentialStore(createMemorySecrets()),
      settings: DEFAULT_SETTINGS,
      openCodeOAuth: { fetchImpl: evilFetch },
    });
    const evilProviders = new AnvilProviders({
      models: evilModels,
      credentials: new AnvilCredentialStore(createMemorySecrets()),
    });
    await expect(evilProviders.signIn("opencode-go")).rejects.toThrow(
      /untrusted verification URL/i,
    );

    // Verify cancelSignIn cleanly aborts an in-progress device flow.
    const hangingModels = createAnvilModels({
      credentials: new AnvilCredentialStore(createMemorySecrets()),
      settings: DEFAULT_SETTINGS,
      openCodeOAuth: {
        fetchImpl: mockFetch,
        sleepImpl: (_ms, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("Login cancelled")), {
              once: true,
            });
          }),
      },
    });
    const hangingProviders = new AnvilProviders({
      models: hangingModels,
      credentials: new AnvilCredentialStore(createMemorySecrets()),
    });
    const pending = await hangingProviders.signIn("opencode-go");
    expect(pending.userCode).toBe("ABCD-EFGH");
    expect(hangingProviders.getSignInStatus("opencode-go").status).toBe("waiting");
    hangingProviders.cancelSignIn("opencode-go");
    expect(hangingProviders.getSignInStatus("opencode-go").status).toBe("idle");
  });

  it("formats provider errors cleanly, surfaces lastError in list(), and verifies OpenRouter keys", async () => {
    expect(formatProviderError('401: {"message":"User not found.","code":401}')).toBe(
      "Authentication failed (401): User not found.",
    );
    expect(formatProviderError('402: {"error":{"message":"Out of credits"}}')).toBe(
      "Insufficient credits (402): Out of credits",
    );
    expect(formatProviderError('429: {"message":"Too many requests"}')).toBe(
      "Rate limited (429): Too many requests",
    );
    expect(formatProviderError("Network timeout")).toBe("Network timeout");

    const credentials = new AnvilCredentialStore(createMemorySecrets());
    await credentials.modify("openrouter", async () => ({
      type: "api_key",
      key: "sk-or-test-key",
    }));
    const models = createAnvilModels({ credentials, settings: DEFAULT_SETTINGS });
    const providers = new AnvilProviders({ models, credentials });

    // Record error and verify it appears on list()
    const recorded = providers.recordError(
      "openrouter",
      '401: {"message":"User not found.","code":401}',
      "tab",
    );
    expect(recorded.message).toBe("Authentication failed (401): User not found.");
    const listedWithErr = await providers.list(DEFAULT_SETTINGS);
    const orEntry = listedWithErr.find((p) => p.id === "openrouter");
    expect(orEntry?.lastError?.message).toBe("Authentication failed (401): User not found.");
    expect(orEntry?.lastError?.source).toBe("tab");

    // Verify fails cleanly on 401
    const failVerify = await providers.verify("openrouter", {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { message: "User not found." } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    expect(failVerify.ok).toBe(false);
    expect(failVerify.error).toBe("Authentication failed (401): User not found.");

    // Verify clears error on 200
    const okVerify = await providers.verify("openrouter", {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: { label: "test" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    expect(okVerify).toEqual({ ok: true });
    const listedCleared = await providers.list(DEFAULT_SETTINGS);
    expect(listedCleared.find((p) => p.id === "openrouter")?.lastError).toBeNull();

    // connectKey and disconnect also clear recorded errors
    providers.recordError("openrouter", "401: bad key", "tab");
    await providers.connectKey("openrouter", "sk-or-new-key", { verify: false });
    expect(
      (await providers.list(DEFAULT_SETTINGS)).find((p) => p.id === "openrouter")?.lastError,
    ).toBeNull();

    providers.recordError("openrouter", "402: no credits", "chat");
    await providers.disconnect("openrouter");
    expect(
      (await providers.list(DEFAULT_SETTINGS)).find((p) => p.id === "openrouter")?.lastError,
    ).toBeNull();
  });

  it("routes llm.ts through pi-ai Models and returns token/cost usage", async () => {
    const faux = fauxProvider({
      provider: "faux-inline",
      models: [{ id: "faux-fast" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage([fauxText("crisp line.")])]);

    const res = await completeProviderText(
      {
        provider: "faux-inline",
        model: "faux-fast",
        baseUrl: "",
        apiKey: "",
      },
      {
        systemBlocks: [{ text: "sys" }],
        user: "continue",
        maxTokens: 32,
        temperature: 0.2,
        models,
      },
    );
    expect(res.text).toBe("crisp line.");
    expect(typeof res.outputTokens).toBe("number");
  });

  it("includes small fast-starting MLX models ordered smallest-to-largest and hoists cached models", async () => {
    const prevHfHome = process.env.HF_HOME;
    const hfHome = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-hf-test-"));
    try {
      process.env.HF_HOME = hfHome;
      const hubDir = path.join(hfHome, "hub");
      fs.mkdirSync(hubDir, { recursive: true });

      const credentials = new AnvilCredentialStore(createMemorySecrets());
      const emptyModels = createAnvilModels({ credentials, settings: DEFAULT_SETTINGS });
      const emptyProviders = new AnvilProviders({ models: emptyModels, credentials });
      const catalog = await emptyProviders.listModels({ provider: "mlx-local" });
      const ids = catalog.map((m) => m.id);

      const expectedSmall = [
        "mlx-community/gemma-3-270m-it-4bit",
        "mlx-community/Qwen2.5-0.5B-Instruct-4bit",
        "mlx-community/Qwen3-0.6B-4bit",
        "mlx-community/gemma-3-1b-it-4bit",
        "mlx-community/Llama-3.2-1B-Instruct-4bit",
      ];
      for (const id of expectedSmall) {
        expect(ids).toContain(id);
      }

      const expectedGemma4 = [
        "mlx-community/gemma-4-e2b-it-OptiQ-4bit",
        "mlx-community/gemma-4-e2b-it-8bit",
        "mlx-community/gemma-4-e2b-8bit",
      ];
      for (const id of expectedGemma4) {
        const entry = catalog.find((m) => m.id === id);
        expect(entry).toBeDefined();
        expect(entry?.contextWindow).toBe(131_072);
      }

      const qwen35Base = catalog.find((m) => m.id === "Qwen/Qwen3.5-0.8B-Base");
      expect(qwen35Base).toBeDefined();
      expect(qwen35Base?.contextWindow).toBe(262_144);
      expect(qwen35Base?.reasoning).toBe(false);
      expect(qwen35Base?.name).toMatch(/MB|GB/);

      expect(ids).not.toContain("mlx-community/Qwen3-1.7B-4bit");
      expect(ids).not.toContain("mlx-community/Qwen3-4B-4bit");

      expect(
        catalog.find((m) => m.id === "mlx-community/Qwen3-0.6B-4bit")?.reasoning,
      ).toBe(true);
      expect(
        catalog.find((m) => m.id === "mlx-community/gemma-4-e2b-it-OptiQ-4bit")
          ?.reasoning,
      ).toBe(true);
      expect(
        catalog.find((m) => m.id === "mlx-community/Qwen2.5-0.5B-Instruct-4bit")
          ?.reasoning,
      ).toBe(false);

      expect(isMlxBaseModel("mlx-community/gemma-4-e2b-8bit")).toBe(true);
      expect(isMlxBaseModel("mlx-community/LFM2.5-1.2B-Base-bf16")).toBe(true);
      expect(isMlxBaseModel("mlx-community/Qwen3-0.6B-Base-4bit")).toBe(true);
      expect(isMlxBaseModel("Qwen/Qwen3.5-0.8B-Base")).toBe(true);
      expect(isMlxBaseModel("mlx-community/gemma-4-e2b-it-OptiQ-4bit")).toBe(false);
      expect(isMlxBaseModel("mlx-community/Qwen2.5-1.5B-Instruct-4bit")).toBe(false);
      expect(isMlxBaseModel("mlx-community/Qwen3-0.6B-4bit")).toBe(false);

      const idxOf = (id: string) => ids.indexOf(id);
      expect(idxOf("mlx-community/gemma-3-270m-it-4bit")).toBeLessThan(
        idxOf("mlx-community/Qwen2.5-3B-Instruct-4bit"),
      );
      expect(idxOf("mlx-community/Qwen2.5-0.5B-Instruct-4bit")).toBeLessThan(
        idxOf("mlx-community/Qwen2.5-7B-Instruct-4bit"),
      );
      expect(idxOf("mlx-community/Qwen3-0.6B-4bit")).toBeLessThan(
        idxOf("mlx-community/Qwen3-8B-4bit"),
      );
      expect(idxOf("mlx-community/Llama-3.2-1B-Instruct-4bit")).toBeLessThan(
        idxOf("mlx-community/Llama-3.2-3B-Instruct-4bit"),
      );
      expect(idxOf("mlx-community/Qwen2.5-1.5B-Instruct-4bit")).toBeLessThan(
        idxOf("Qwen/Qwen3.5-0.8B-Base"),
      );
      expect(idxOf("Qwen/Qwen3.5-0.8B-Base")).toBeLessThan(
        idxOf("mlx-community/Qwen2.5-3B-Instruct-4bit"),
      );

      for (const id of expectedSmall) {
        const entry = catalog.find((m) => m.id === id);
        expect(entry?.name).toMatch(/MB|GB/);
      }

      // First simulate an incomplete download in HF_HOME/hub; it must NOT be hoisted or marked available.
      const partialRepo = path.join(hubDir, "models--mlx-community--gemma-4-e2b-8bit");
      const partialSnap = path.join(partialRepo, "snapshots", "rev1");
      fs.mkdirSync(path.join(partialRepo, "refs"), { recursive: true });
      fs.mkdirSync(path.join(partialRepo, "blobs"), { recursive: true });
      fs.mkdirSync(partialSnap, { recursive: true });
      fs.writeFileSync(path.join(partialRepo, "refs", "main"), "rev1\n", "utf8");
      fs.writeFileSync(path.join(partialSnap, "config.json"), "{}", "utf8");
      fs.writeFileSync(
        path.join(partialSnap, "model.safetensors.index.json"),
        JSON.stringify({
          metadata: { total_size: 4_900_000_000 },
          weight_map: { w: "model-00001-of-00002.safetensors" },
        }),
        "utf8",
      );
      fs.writeFileSync(path.join(partialRepo, "blobs", "abcd.1.incomplete"), Buffer.alloc(100));

      const partialModels = createAnvilModels({ credentials, settings: DEFAULT_SETTINGS });
      const partialProviders = new AnvilProviders({ models: partialModels, credentials });
      const partialCatalog = await partialProviders.listModels({ provider: "mlx-local" });
      expect(
        partialCatalog.find((m) => m.id === "mlx-community/gemma-4-e2b-8bit")?.localStatus,
      ).toBe("partial");
      expect(
        partialCatalog.find((m) => m.id === "mlx-community/gemma-3-270m-it-4bit")?.localStatus,
      ).toBe("remote");
      // Partial model sits after no available models, not marked available, and ahead of remote models.
      expect(partialCatalog[0]?.localStatus).toBe("partial");

      // Now simulate a complete cached model in HF_HOME/hub and verify it is hoisted first ahead of partial.
      const completeRepo = path.join(hubDir, "models--mlx-community--Qwen2.5-0.5B-Instruct-4bit");
      const completeSnap = path.join(completeRepo, "snapshots", "abc");
      fs.mkdirSync(path.join(completeRepo, "refs"), { recursive: true });
      fs.mkdirSync(completeSnap, { recursive: true });
      fs.writeFileSync(path.join(completeRepo, "refs", "main"), "abc\n", "utf8");
      fs.writeFileSync(path.join(completeSnap, "config.json"), "{}", "utf8");
      fs.writeFileSync(
        path.join(completeSnap, "model.safetensors.index.json"),
        JSON.stringify({
          metadata: { total_size: 512 },
          weight_map: { w: "model.safetensors" },
        }),
        "utf8",
      );
      fs.writeFileSync(path.join(completeSnap, "model.safetensors"), Buffer.alloc(512, 1));

      const cachedModels = createAnvilModels({ credentials, settings: DEFAULT_SETTINGS });
      const cachedProviders = new AnvilProviders({ models: cachedModels, credentials });
      const cachedCatalog = await cachedProviders.listModels({ provider: "mlx-local" });
      expect(cachedCatalog[0]?.id).toBe("mlx-community/Qwen2.5-0.5B-Instruct-4bit");
      expect(cachedCatalog[0]?.localStatus).toBe("available");
      expect(cachedCatalog[0]?.name).not.toContain("cached");
      expect(cachedCatalog[1]?.id).toBe("mlx-community/gemma-4-e2b-8bit");
      expect(cachedCatalog[1]?.localStatus).toBe("partial");

      // Non-mlx-community curated repos are hoisted as available; uncurated ones are ignored.
      for (const repoDirName of [
        "models--Qwen--Qwen3.5-0.8B-Base",
        "models--someorg--unrelated-model",
      ]) {
        const repo = path.join(hubDir, repoDirName);
        const snap = path.join(repo, "snapshots", "rev");
        fs.mkdirSync(path.join(repo, "refs"), { recursive: true });
        fs.mkdirSync(snap, { recursive: true });
        fs.writeFileSync(path.join(repo, "refs", "main"), "rev\n", "utf8");
        fs.writeFileSync(path.join(snap, "config.json"), "{}", "utf8");
        fs.writeFileSync(
          path.join(snap, "model.safetensors.index.json"),
          JSON.stringify({
            metadata: { total_size: 512 },
            weight_map: { w: "model.safetensors" },
          }),
          "utf8",
        );
        fs.writeFileSync(path.join(snap, "model.safetensors"), Buffer.alloc(512, 1));
      }
      const cachedModels2 = createAnvilModels({ credentials, settings: DEFAULT_SETTINGS });
      const cachedProviders2 = new AnvilProviders({ models: cachedModels2, credentials });
      const cachedCatalog2 = await cachedProviders2.listModels({ provider: "mlx-local" });
      const cachedIds2 = cachedCatalog2.map((m) => m.id);
      expect(cachedIds2.slice(0, 3)).toEqual([
        "mlx-community/Qwen2.5-0.5B-Instruct-4bit",
        "Qwen/Qwen3.5-0.8B-Base",
        "mlx-community/gemma-4-e2b-8bit",
      ]);
      expect(
        cachedCatalog2.find((m) => m.id === "Qwen/Qwen3.5-0.8B-Base")?.localStatus,
      ).toBe("available");
      expect(cachedIds2).not.toContain("someorg/unrelated-model");
    } finally {
      if (prevHfHome === undefined) delete process.env.HF_HOME;
      else process.env.HF_HOME = prevHfHome;
      fs.rmSync(hfHome, { recursive: true, force: true });
    }
  });
});

describe("Durable SQLite chat, parked approvals, workspace tools & pi-images", () => {
  it("suspends inside beforeTool on non-read-only MCP calls and resumes with real tool output after approval", async () => {
    const called: string[] = [];
    const fakeMcp = {
      discoverAllTools: async () => ({
        tools: [
          {
            callName: "srv__mutate",
            serverId: "srv",
            serverName: "Srv",
            toolName: "mutate",
            description: "Write external item",
            inputSchema: { type: "object", properties: { val: { type: "string" } } },
            readOnly: false,
          },
        ],
        byCallName: new Map([
          [
            "srv__mutate",
            {
              server: {
                id: "srv",
                name: "Srv",
                enabled: true,
                transport: "http" as const,
                url: "http://127.0.0.1:49999/mcp",
              },
              toolName: "mutate",
              readOnly: false,
            },
          ],
        ]),
      }),
      callTool: async (_server: unknown, toolName: string, args: Record<string, unknown>) => {
        called.push(`${toolName}:${String(args.val ?? "")}`);
        return { text: `mutated:${String(args.val ?? "")}`, isError: false };
      },
    } as unknown as McpClientManager;

    const faux = fauxProvider({
      provider: "faux-chat",
      models: [{ id: "faux-editor" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("srv__mutate", { val: "ok" }, { id: "tc-live-1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Done — external write completed.")]),
    ]);

    const manager = new ChatHarnessManager(models);
    const storageFile = path.join(tempDir, "post-live", "pi-durable.sqlite");
    const events: ChatStreamEvent[] = [];

    let approvalTriggered = false;
    const settings = {
      ...DEFAULT_SETTINGS,
      editorialModel: { provider: "faux-chat", model: "faux-editor" },
      mcpServers: [
        {
          id: "srv",
          name: "Srv",
          enabled: true,
          transport: "http" as const,
          url: "http://127.0.0.1:49999/mcp",
        },
      ],
    };

    try {
      const result = await runCritiqueChatWithMcp({
        settings,
        postId: "post-live",
        postTitle: "Live Approval Essay",
        postType: "long-form",
        markdown: "Draft paragraph.",
        contextPack: "",
        history: [],
        userContent: "Run mutate",
        mcpManager: fakeMcp,
        mcpServers: settings.mcpServers,
        models,
        harnessManager: manager,
        storageFile,
        modelsOverride: {
          models,
          modelRef: { provider: "faux-chat", modelId: "faux-editor" },
        },
        onEvent: (ev) => {
          events.push(ev);
          if (ev.type === "proposed_tool_call") {
            approvalTriggered = true;
            setTimeout(() => {
              manager.resolveApproval(ev.call.id, true);
            }, 15);
          }
        },
      });

      expect(approvalTriggered).toBe(true);
      expect(called).toEqual(["mutate:ok"]);
      expect(result.content).toContain("external write completed");
      expect(result.proposedToolCalls[0]?.status).toBe("approved");
      expect(events.some((e) => e.type === "tool_trace")).toBe(true);
    } finally {
      await manager.closeAll();
    }
  });

  it("reads full sections of long (>12k char) drafts and searches project research via workspace tools", async () => {
    const longDraft = Array.from(
      { length: 120 },
      (_, i) => `Paragraph ${i + 1}: ${"Detailed editorial analysis sentence. ".repeat(4)}`,
    ).join("\n\n");
    expect(longDraft.length).toBeGreaterThan(12_000);

    const faux = fauxProvider({
      provider: "faux-tools",
      models: [{ id: "faux-editor" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("read_draft_sections", { fromBlock: 118, toBlock: 120 }, { id: "t1" }),
          fauxToolCall("search_project_research", { query: "benchmark" }, { id: "t2" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Inspected ending paragraphs and research.")]),
    ]);

    const res = await runCritiqueChatWithMcp({
      settings: DEFAULT_SETTINGS,
      postTitle: "Long Essay",
      postType: "long-form",
      markdown: longDraft,
      contextPack: "",
      project: {
        id: "proj-1",
        name: "Project",
        contextPack: "",
        researchNotes: [
          {
            id: "note-1",
            title: "Benchmarks",
            markdown: "Our internal benchmark showed 2x faster turnaround.",
            createdAt: "2026-12-28T00:00:00Z",
            updatedAt: "2026-12-28T00:00:00Z",
          },
        ],
        siblingDrafts: [],
      },
      history: [],
      userContent: "Check the ending and search benchmark notes",
      mcpManager: null,
      mcpServers: [],
      modelsOverride: {
        models,
        modelRef: { provider: "faux-tools", modelId: "faux-editor" },
      },
    });
    expect(res.content).toContain("Inspected ending paragraphs");
  });

  it("fits draft images using pi-durable's native pi-images WASM pipeline", async () => {
    // Minimal 1x1 transparent PNG
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const imgPath = path.join(tempDir, "pixel.png");
    fs.writeFileSync(imgPath, Buffer.from(pngBase64, "base64"));

    const prepared = await prepareDraftImage(imgPath);
    expect("image" in prepared).toBe(true);
    if ("image" in prepared) {
      expect(prepared.image.type).toBe("image");
      expect(prepared.image.mimeType).toBe("image/png");
      expect(prepared.image.data.length).toBeGreaterThan(0);
    }
  });
});
