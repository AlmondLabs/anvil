import type {
  AuthInteraction,
  OAuthAuth,
  OAuthCredential,
} from "@earendil-works/pi-ai";

export const OPENCODE_CONSOLE_SERVER = "https://opencode.ai/console";
export const OPENCODE_OAUTH_CLIENT_ID = "opencode-console-cli";

const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const DEFAULT_EXPIRES_IN_SECONDS = 600;
const REQUEST_TIMEOUT_MS = 30_000;
const EXPIRY_MARGIN_MS = 60_000;

export type OpenCodeFetchFn = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface OpenCodeOAuthOptions {
  server?: string;
  clientId?: string;
  fetchImpl?: OpenCodeFetchFn;
  sleepImpl?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in?: number;
  interval?: number;
}

interface TokenSuccessResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  org_id?: string | null;
}

interface TokenErrorResponse {
  error: string;
  error_description?: string;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new Error("Login cancelled"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Login cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeServer(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function resolveSameOriginUrl(
  raw: string,
  server: string,
): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const expectedOrigin = new URL(server).origin;
    const resolved = new URL(trimmed, `${server}/`);
    if (
      resolved.origin !== expectedOrigin ||
      (resolved.protocol !== "https:" && resolved.protocol !== "http:")
    ) {
      return undefined;
    }
    return resolved.href;
  } catch {
    return undefined;
  }
}

function requestSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), signal]);
}

async function readJsonRecord(
  response: Response,
): Promise<Record<string, unknown> | null> {
  try {
    const parsed = (await response.json()) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function postJson(
  fetchImpl: OpenCodeFetchFn,
  url: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: requestSignal(signal),
    });
  } catch (err) {
    if (signal.aborted) {
      throw new Error("Login cancelled");
    }
    throw err;
  }
  const data = await readJsonRecord(response);
  return { ok: response.ok, status: response.status, data };
}

async function fetchUserAndOrg(
  fetchImpl: OpenCodeFetchFn,
  server: string,
  accessToken: string,
  orgId: string | null | undefined,
  signal: AbortSignal,
): Promise<{ email?: string; orgId?: string; orgName?: string }> {
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${accessToken}`,
  };
  const out: { email?: string; orgId?: string; orgName?: string } = {};
  if (typeof orgId === "string" && orgId.trim()) {
    out.orgId = orgId.trim();
  }
  try {
    const [userRes, orgsRes] = await Promise.all([
      fetchImpl(`${server}/api/user`, { headers, signal: requestSignal(signal) }).catch(
        () => null,
      ),
      out.orgId
        ? fetchImpl(`${server}/api/orgs`, { headers, signal: requestSignal(signal) }).catch(
            () => null,
          )
        : Promise.resolve(null),
    ]);
    if (userRes?.ok) {
      const userData = await readJsonRecord(userRes);
      if (typeof userData?.email === "string" && userData.email.trim()) {
        out.email = userData.email.trim();
      }
    }
    if (orgsRes?.ok && out.orgId) {
      const parsed = (await orgsRes.json().catch(() => null)) as unknown;
      if (Array.isArray(parsed)) {
        const matched = parsed.find(
          (item): item is { id: string; name?: string } =>
            Boolean(item) &&
            typeof item === "object" &&
            (item as { id?: unknown }).id === out.orgId,
        );
        if (typeof matched?.name === "string" && matched.name.trim()) {
          out.orgName = matched.name.trim();
        }
      }
    }
  } catch {
    // Metadata lookup is best-effort only.
  }
  return out;
}

const DEVICE_ERROR_MESSAGES: Record<string, string> = {
  access_denied: "OpenCode sign-in was denied in the browser.",
  expired_token: "The sign-in code expired before it was approved. Try signing in again.",
};

/**
 * RFC 8628 Device Authorization Grant for OpenCode Console (powers both
 * OpenCode Go subscriptions and OpenCode Zen without needing a static API key).
 */
export function createOpenCodeOAuth(
  opts?: OpenCodeOAuthOptions & {
    name?: string;
    isSubscription?: boolean;
    loginLabel?: string;
  },
): OAuthAuth {
  const server = normalizeServer(opts?.server ?? OPENCODE_CONSOLE_SERVER);
  const clientId = opts?.clientId ?? OPENCODE_OAUTH_CLIENT_ID;
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const sleepImpl = opts?.sleepImpl ?? defaultSleep;

  return {
    name: opts?.name ?? "OpenCode Console",
    isSubscription: opts?.isSubscription ?? true,
    loginLabel: opts?.loginLabel ?? "Sign in with OpenCode",
    async login(interaction: AuthInteraction): Promise<OAuthCredential> {
      const signal = interaction.signal ?? new AbortController().signal;
      signal.throwIfAborted();
      const deviceRes = await postJson(
        fetchImpl,
        `${server}/auth/device/code`,
        {
          client_id: clientId,
          supports_org_scope: true,
        },
        signal,
      );

      if (!deviceRes.ok || !deviceRes.data) {
        const detail =
          typeof deviceRes.data?.error_description === "string"
            ? `: ${deviceRes.data.error_description}`
            : typeof deviceRes.data?.error === "string"
              ? `: ${deviceRes.data.error}`
              : "";
        throw new Error(
          `OpenCode device authorization failed (HTTP ${deviceRes.status})${detail}`,
        );
      }

      const raw = deviceRes.data as unknown as Partial<DeviceCodeResponse>;
      if (
        typeof raw.device_code !== "string" ||
        !raw.device_code ||
        typeof raw.user_code !== "string" ||
        !raw.user_code ||
        typeof raw.verification_uri !== "string" ||
        !raw.verification_uri
      ) {
        throw new Error("Invalid OpenCode device authorization response.");
      }

      const verificationUri = resolveSameOriginUrl(raw.verification_uri, server);
      const verificationUriComplete = raw.verification_uri_complete
        ? resolveSameOriginUrl(raw.verification_uri_complete, server)
        : undefined;
      if (!verificationUri || (raw.verification_uri_complete && !verificationUriComplete)) {
        throw new Error(
          "OpenCode returned an untrusted verification URL; sign-in aborted.",
        );
      }

      let intervalSeconds =
        typeof raw.interval === "number" &&
        Number.isFinite(raw.interval) &&
        raw.interval > 0
          ? raw.interval
          : DEFAULT_POLL_INTERVAL_SECONDS;
      const expiresInSeconds =
        typeof raw.expires_in === "number" &&
        Number.isFinite(raw.expires_in) &&
        raw.expires_in > 0
          ? raw.expires_in
          : DEFAULT_EXPIRES_IN_SECONDS;

      interaction.notify({
        type: "device_code",
        userCode: raw.user_code,
        verificationUri,
        ...(verificationUriComplete ? { verificationUriComplete } : {}),
        intervalSeconds,
        expiresInSeconds,
      });

      const deadline = Date.now() + expiresInSeconds * 1000;
      while (Date.now() < deadline) {
        await sleepImpl(intervalSeconds * 1000, signal);
        signal.throwIfAborted();

        const tokenRes = await postJson(
          fetchImpl,
          `${server}/auth/device/token`,
          {
            grant_type: DEVICE_CODE_GRANT_TYPE,
            device_code: raw.device_code,
            client_id: clientId,
          },
          signal,
        );

        const data = tokenRes.data as
          | Partial<TokenSuccessResponse & TokenErrorResponse>
          | null;

        if (
          tokenRes.ok &&
          typeof data?.access_token === "string" &&
          data.access_token &&
          typeof data.refresh_token === "string" &&
          data.refresh_token &&
          typeof data.expires_in === "number" &&
          Number.isFinite(data.expires_in) &&
          data.expires_in > 0
        ) {
          const meta = await fetchUserAndOrg(
            fetchImpl,
            server,
            data.access_token,
            data.org_id,
            signal,
          );
          return {
            type: "oauth",
            access: data.access_token,
            refresh: data.refresh_token,
            expires: Date.now() + data.expires_in * 1000 - EXPIRY_MARGIN_MS,
            server,
            ...(meta.orgId ? { orgId: meta.orgId } : {}),
            ...(meta.orgName ? { orgName: meta.orgName } : {}),
            ...(meta.email ? { email: meta.email } : {}),
          };
        }

        const errCode = typeof data?.error === "string" ? data.error : undefined;
        if (errCode === "authorization_pending") {
          continue;
        }
        if (errCode === "slow_down") {
          intervalSeconds += 5;
          continue;
        }
        if (errCode && DEVICE_ERROR_MESSAGES[errCode]) {
          throw new Error(DEVICE_ERROR_MESSAGES[errCode]);
        }
        const desc =
          typeof data?.error_description === "string"
            ? `: ${data.error_description}`
            : errCode
              ? `: ${errCode}`
              : "";
        throw new Error(
          `OpenCode sign-in failed (HTTP ${tokenRes.status})${desc}`,
        );
      }

      throw new Error(DEVICE_ERROR_MESSAGES.expired_token);
    },

    async refresh(
      credential: OAuthCredential,
      signal: AbortSignal,
    ): Promise<OAuthCredential> {
      const targetServer =
        typeof credential.server === "string" && credential.server.trim()
          ? normalizeServer(credential.server)
          : server;
      const res = await postJson(
        fetchImpl,
        `${targetServer}/auth/device/token`,
        {
          grant_type: "refresh_token",
          refresh_token: credential.refresh,
          client_id: clientId,
        },
        signal,
      );

      const data = res.data as
        | Partial<TokenSuccessResponse & TokenErrorResponse>
        | null;

      if (res.status === 400 && data?.error === "invalid_grant") {
        throw new Error("OpenCode session expired. Sign in again.");
      }

      if (
        !res.ok ||
        typeof data?.access_token !== "string" ||
        !data.access_token ||
        typeof data.refresh_token !== "string" ||
        !data.refresh_token ||
        typeof data.expires_in !== "number" ||
        !Number.isFinite(data.expires_in) ||
        data.expires_in <= 0
      ) {
        const detail =
          typeof data?.error_description === "string"
            ? `: ${data.error_description}`
            : typeof data?.error === "string"
              ? `: ${data.error}`
              : "";
        throw new Error(
          `OpenCode token refresh failed (HTTP ${res.status})${detail}`,
        );
      }

      const orgId =
        typeof data.org_id === "string" && data.org_id.trim()
          ? data.org_id.trim()
          : typeof credential.orgId === "string"
            ? credential.orgId
            : undefined;

      return {
        ...credential,
        type: "oauth",
        access: data.access_token,
        refresh: data.refresh_token,
        expires: Date.now() + data.expires_in * 1000 - EXPIRY_MARGIN_MS,
        server: targetServer,
        ...(orgId ? { orgId } : {}),
      };
    },

    async toAuth(credential: OAuthCredential) {
      return { apiKey: credential.access };
    },
  };
}

export async function revokeOpenCodeOAuthCredential(
  credential: OAuthCredential,
  opts?: { fetchImpl?: OpenCodeFetchFn; clientId?: string },
): Promise<void> {
  if (!credential.refresh) return;
  const server =
    typeof credential.server === "string" && credential.server.trim()
      ? normalizeServer(credential.server)
      : OPENCODE_CONSOLE_SERVER;
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const clientId = opts?.clientId ?? OPENCODE_OAUTH_CLIENT_ID;
  await fetchImpl(`${server}/auth/oauth/revoke`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      token: credential.refresh,
      token_type_hint: "refresh_token",
      client_id: clientId,
    }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
}
