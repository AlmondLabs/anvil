import { afterEach, describe, expect, it } from "bun:test";
import {
  assertSafePublicUrl,
  extractArticleMarkdown,
  fenceUntrustedWebContent,
  parseDuckDuckGoResults,
  webFetch,
  webSearch,
} from "../daemon/web-search.ts";

const savedEnv = {
  TAVILY_API_KEY: process.env.TAVILY_API_KEY,
  EXA_API_KEY: process.env.EXA_API_KEY,
  BRAVE_API_KEY: process.env.BRAVE_API_KEY,
  SEARXNG_URL: process.env.SEARXNG_URL,
};

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("web search & fetch", () => {
  it("parses DuckDuckGo HTML results, unwraps /l/?uddg=, decodes entities, and skips ads", () => {
    const html = `
      <div class="result results_links result--ad">
        <a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Sponsored Ad</a>
        <div class="result__snippet">Buy stuff</div>
      </div>
      <div class="result results_links">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fessay%3Fa%3D1%26b%3D2">Writing &amp; Editing</a>
        <a class="result__snippet">Clear prose &mdash; &quot;first principles&quot; guide.</a>
      </div>
      <div class="result results_links">
        <a class="result__a" href="https://duckduckgo.com/y.js?foo=bar">Tracker Result</a>
        <div class="result__snippet">Should skip</div>
      </div>
      <div class="result results_links">
        <a class="result__a" href="https://blog.example.org/post">Second <b>Hit</b></a>
        <div class="result__snippet">Body snippet here.</div>
      </div>
    `;
    const results = parseDuckDuckGoResults(html, 8);
    expect(results).toEqual([
      {
        title: "Writing & Editing",
        url: "https://example.com/essay?a=1&b=2",
        snippet: 'Clear prose — "first principles" guide.',
      },
      {
        title: "Second Hit",
        url: "https://blog.example.org/post",
        snippet: "Body snippet here.",
      },
    ]);
  });

  it("raises an actionable error when DuckDuckGo returns a bot check", async () => {
    const fetchImpl = (async () =>
      new Response('<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo</div>', {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;

    await expect(
      webSearch("local ai", { settings: { provider: "duckduckgo" }, fetchImpl }),
    ).rejects.toThrow(/Settings → Web Search/i);
  });

  it("routes auto mode in priority order: Tavily -> Exa -> Brave -> SearXNG -> DuckDuckGo", async () => {
    delete process.env.TAVILY_API_KEY;
    delete process.env.EXA_API_KEY;
    delete process.env.BRAVE_API_KEY;
    delete process.env.SEARXNG_URL;

    const seenUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenUrls.push(url);
      if (url.includes("api.tavily.com")) {
        return new Response(
          JSON.stringify({
            results: [{ title: "Tavily Hit", url: "https://t.example", content: "t snippet" }],
          }),
        );
      }
      if (url.includes("api.exa.ai")) {
        return new Response(
          JSON.stringify({
            results: [{ title: "Exa Hit", url: "https://e.example", highlights: ["e highlight"] }],
          }),
        );
      }
      if (url.includes("api.search.brave.com")) {
        return new Response(
          JSON.stringify({
            web: { results: [{ title: "Brave Hit", url: "https://b.example", description: "b desc" }] },
          }),
        );
      }
      if (url.includes("localhost:8080/search")) {
        return new Response(
          JSON.stringify({
            results: [{ title: "SearX Hit", url: "https://s.example", content: "s content" }],
          }),
        );
      }
      return new Response(
        '<div class="result"><a class="result__a" href="https://d.example">DDG Hit</a></div>',
      );
    }) as unknown as typeof fetch;

    // 1. Tavily wins when all are configured
    const r1 = await webSearch("q", {
      fetchImpl: mockFetch,
      settings: {
        provider: "auto",
        tavilyApiKey: "tvly-1",
        exaApiKey: "exa-1",
        braveApiKey: "bsa-1",
        searxngUrl: "http://localhost:8080",
      },
    });
    expect(r1[0]?.title).toBe("Tavily Hit");

    // 2. Exa next
    const r2 = await webSearch("q", {
      fetchImpl: mockFetch,
      settings: {
        provider: "auto",
        exaApiKey: "exa-1",
        braveApiKey: "bsa-1",
        searxngUrl: "http://localhost:8080",
      },
    });
    expect(r2[0]?.title).toBe("Exa Hit");
    expect(r2[0]?.snippet).toBe("e highlight");

    // 3. Brave next
    const r3 = await webSearch("q", {
      fetchImpl: mockFetch,
      settings: {
        provider: "auto",
        braveApiKey: "bsa-1",
        searxngUrl: "http://localhost:8080",
      },
    });
    expect(r3[0]?.title).toBe("Brave Hit");

    // 4. SearXNG next
    const r4 = await webSearch("q", {
      fetchImpl: mockFetch,
      settings: {
        provider: "auto",
        searxngUrl: "http://localhost:8080",
      },
    });
    expect(r4[0]?.title).toBe("SearX Hit");

    // 5. DuckDuckGo zero-key fallback
    const r5 = await webSearch("q", {
      fetchImpl: mockFetch,
      settings: { provider: "auto" },
    });
    expect(r5[0]?.title).toBe("DDG Hit");
  });

  it("enforces explicit provider selection and errors clearly when missing credentials", async () => {
    delete process.env.TAVILY_API_KEY;
    delete process.env.EXA_API_KEY;
    delete process.env.BRAVE_API_KEY;
    delete process.env.SEARXNG_URL;

    await expect(
      webSearch("test", { settings: { provider: "tavily" } }),
    ).rejects.toThrow(/Tavily API key/i);
    await expect(
      webSearch("test", { settings: { provider: "exa" } }),
    ).rejects.toThrow(/Exa API key/i);
    await expect(
      webSearch("test", { settings: { provider: "brave" } }),
    ).rejects.toThrow(/Brave API key/i);
    await expect(
      webSearch("test", { settings: { provider: "searxng" } }),
    ).rejects.toThrow(/SearXNG URL/i);
  });

  it("blocks private hosts, loopback/private IPs, non-http schemes, and post-redirect SSRF", async () => {
    const blocked = [
      "file:///etc/passwd",
      "ftp://example.com/file",
      "http://localhost:42424/api/health",
      "http://sub.localhost/",
      "http://printer.local/",
      "http://metadata.internal/",
      "http://127.0.0.1:8080/",
      "http://10.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://172.16.0.5/",
      "http://192.168.1.1/",
      "http://100.64.0.1/",
      "http://[::1]/",
      "http://[fe80::1]/",
      "http://[fd00::1]/",
      "http://[::ffff:127.0.0.1]/",
    ];
    for (const url of blocked) {
      expect(() => assertSafePublicUrl(url)).toThrow();
    }
    expect(assertSafePublicUrl("https://example.com/article").hostname).toBe("example.com");

    // Simulate redirect to private IP
    const redirectFetch = (async () => {
      const res = new Response("secret", { status: 200 });
      Object.defineProperty(res, "url", { value: "http://127.0.0.1:42424/secret" });
      return res;
    }) as unknown as typeof fetch;
    await expect(
      webFetch("https://example.com/redir", { fetchImpl: redirectFetch }),
    ).rejects.toThrow(/private/i);
  });

  it("extracts article metadata & clean Markdown, handles JSON/binary/truncation, and fences content", async () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <meta property="og:title" content="How Good Essays Flow" />
          <meta name="author" content="Ada Lovelace" />
          <meta property="article:published_time" content="2026-12-01" />
          <style>.nav { color: red; }</style>
        </head>
        <body>
          <nav><a href="/home">Ignore Nav Link</a></nav>
          <article>
            <header><span>Breadcrumbs to strip</span></header>
            <h2>First Principle</h2>
            <p>Short sentences build <strong>real</strong> momentum and keep readers engaged across long technical arguments. Read the <a href="/docs/style">style guide</a> and avoid fluff.</p>
            <p>Second paragraph adds enough text so the article extractor cleanly prefers the article element over the surrounding boilerplate chrome and sidebar links.</p>
            <ul>
              <li>One clear claim</li>
              <li>One concrete example</li>
            </ul>
            <blockquote>Good writing is clear thinking made visible.</blockquote>
            <pre><code class="language-ts">const x = 1;</code></pre>
            <footer><p>Cookie footer</p></footer>
          </article>
          <aside>Sidebar junk</aside>
        </body>
      </html>
    `;

    const extracted = extractArticleMarkdown(html, "https://example.com/post/flow");
    expect(extracted.title).toBe("How Good Essays Flow");
    expect(extracted.byline).toBe("Ada Lovelace");
    expect(extracted.publishedDate).toBe("2026-12-01");
    expect(extracted.markdown).toContain("## First Principle");
    expect(extracted.markdown).toContain("**real**");
    expect(extracted.markdown).toContain("[style guide](https://example.com/docs/style)");
    expect(extracted.markdown).toContain("- One clear claim");
    expect(extracted.markdown).toContain("> Good writing is clear thinking made visible.");
    expect(extracted.markdown).toContain("```ts\nconst x = 1;\n```");
    expect(extracted.markdown).not.toContain("Ignore Nav Link");
    expect(extracted.markdown).not.toContain("Sidebar junk");
    expect(extracted.markdown).not.toContain("Cookie footer");

    const htmlFetch = (async () =>
      new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as unknown as typeof fetch;

    const fetched = await webFetch("https://example.com/post/flow", {
      maxChars: 220,
      fetchImpl: htmlFetch,
    });
    expect(fetched.truncated).toBe(true);
    expect(fetched.markdown.length).toBe(220);

    const fenced = fenceUntrustedWebContent(fetched);
    expect(fenced).toContain("Title: How Good Essays Flow");
    expect(fenced).toContain("Author: Ada Lovelace");
    expect(fenced).toContain("Published: 2026-12-01");
    expect(fenced).toContain("<untrusted_web_content");
    expect(fenced).toContain("[truncated at 220 chars]");

    // JSON formatting
    const jsonFetch = (async () =>
      new Response('{"ok":true,"n":42}', {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const jsonRes = await webFetch("https://api.example.com/data", { fetchImpl: jsonFetch });
    expect(jsonRes.markdown).toBe('{\n  "ok": true,\n  "n": 42\n}');

    // Binary rejection
    const pdfFetch = (async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "application/pdf" },
      })) as unknown as typeof fetch;
    await expect(
      webFetch("https://example.com/paper.pdf", { fetchImpl: pdfFetch }),
    ).rejects.toThrow(/Unsupported content type/i);

    // 2 MB byte cap
    const hugeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(512 * 1024).fill(97); // 'a'
        for (let i = 0; i < 6; i += 1) controller.enqueue(chunk); // 3 MB total
        controller.close();
      },
    });
    const hugeFetch = (async () =>
      new Response(hugeStream, {
        status: 200,
        headers: { "content-type": "text/plain" },
      })) as unknown as typeof fetch;
    const hugeRes = await webFetch("https://example.com/big.txt", {
      maxChars: 40_000,
      fetchImpl: hugeFetch,
    });
    expect(hugeRes.truncated).toBe(true);
    expect(hugeRes.markdown.length).toBe(40_000);
  });
});
