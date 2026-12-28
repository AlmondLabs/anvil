import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";

export const SCHEME = "anvil";
export const APP_ORIGIN = `${SCHEME}://app`;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

export function contentType(file: string): string {
  return TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
}

export function appFile(pathname: string): string | null {
  let rel: string;
  try {
    rel = decodeURIComponent(pathname.replace(/^\/+/, ""));
  } catch {
    return null;
  }
  if (rel === "") return "index.html";
  if (
    rel.split("/").some((part) => part === ".." || part === ".") ||
    rel.includes("\\") ||
    rel.includes(":") ||
    rel.startsWith("/")
  ) {
    return null;
  }
  return rel;
}

export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  for (const match of html.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
    if (/\ssrc\s*=/i.test(match.at(1) ?? "")) continue;
    hashes.push(
      `'sha256-${createHash("sha256")
        .update(match.at(2) ?? "")
        .digest("base64")}'`,
    );
  }
  return hashes;
}

export function pageCsp(scriptHashes: string[]): string {
  return [
    "default-src 'self'",
    ["script-src 'self'", ...scriptHashes].join(" "),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: http://127.0.0.1:* https:",
    "font-src 'self' data:",
    "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:* https: wss:",
    "media-src 'self' blob: data: http://127.0.0.1:*",
    "object-src 'none'",
    "base-uri 'none'",
  ].join("; ");
}

const cspCache = new Map<string, { mtimeMs: number; size: number; csp: string }>();

async function forwardToDaemon(
  url: URL,
  daemonBaseUrl: string,
  request?: Request,
  authToken?: string | null,
): Promise<Response> {
  const target = `${daemonBaseUrl.replace(/\/$/, "")}${url.pathname}${url.search}`;
  const method = request?.method ?? "GET";
  const headers = new Headers();
  if (request) {
    for (const key of ["content-type", "authorization", "accept"]) {
      const value = request.headers.get(key);
      if (value) headers.set(key, value);
    }
  }
  if (authToken && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${authToken}`);
  }
  const hasBody = method !== "GET" && method !== "HEAD" && request !== undefined;
  const body = hasBody ? await request.arrayBuffer() : undefined;
  try {
    return await fetch(target, {
      method,
      headers,
      body,
      signal: request?.signal,
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: `Could not reach Anvil daemon at ${daemonBaseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      }),
      {
        status: 502,
        headers: { "content-type": "application/json; charset=utf-8" },
      },
    );
  }
}

export async function serveApp(
  root: string,
  url: URL,
  daemonBaseUrl?: string,
  request?: Request,
  daemonAuthToken?: string | null | (() => string | null),
): Promise<Response> {
  if (url.pathname.startsWith("/api/") && daemonBaseUrl) {
    const token =
      typeof daemonAuthToken === "function" ? daemonAuthToken() : daemonAuthToken;
    return forwardToDaemon(url, daemonBaseUrl, request, token);
  }

  let file = appFile(url.pathname);
  if (!file) return new Response("not found", { status: 404 });

  let full = join(root, file);
  let body: Buffer;
  try {
    body = await readFile(full);
  } catch {
    // SPA fallback for non-asset routes
    if (!extname(file)) {
      file = "index.html";
      full = join(root, file);
      try {
        body = await readFile(full);
      } catch {
        return new Response("not found", { status: 404 });
      }
    } else {
      return new Response("not found", { status: 404 });
    }
  }

  const cacheControl = file.startsWith("assets/")
    ? "public, max-age=31536000, immutable"
    : "no-cache";
  const headers: Record<string, string> = {
    "content-type": contentType(file),
    "cache-control": cacheControl,
  };

  if (file.endsWith(".html")) {
    let csp: string | null = null;
    try {
      const st = await stat(full);
      const hit = cspCache.get(full);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        csp = hit.csp;
      } else {
        csp = pageCsp(inlineScriptHashes(body.toString("utf8")));
        cspCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, csp });
      }
    } catch {
      csp = pageCsp(inlineScriptHashes(body.toString("utf8")));
    }
    headers["content-security-policy"] = csp;
  }

  return new Response(
    new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength),
    { headers },
  );
}
