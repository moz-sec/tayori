import { describe, expect, it } from "vitest";
import { fetchArticleHtml } from "./fetch-article";

type Step = { status: number; headers?: Record<string, string>; body?: BodyInit | null };

/** Returns a fetcher that answers each call with the next step and records requested URLs. */
function scripted(steps: Step[]) {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    const step = steps[calls.length - 1];
    if (!step) throw new Error("unexpected fetch");
    return new Response(step.body ?? null, { status: step.status, headers: step.headers });
  }) as typeof fetch;
  return { fetcher, calls };
}

const html = { "content-type": "text/html; charset=utf-8" };

describe("fetchArticleHtml", () => {
  it("returns the html and final url for a 200 text/html response", async () => {
    const { fetcher } = scripted([{ status: 200, headers: html, body: "<p>hi</p>" }]);
    const result = await fetchArticleHtml("https://tayori.invalid/a", fetcher);
    expect(result).toEqual({
      ok: true,
      html: "<p>hi</p>",
      finalUrl: "https://tayori.invalid/a",
      status: 200,
    });
  });

  it("follows a safe redirect and reports the final url", async () => {
    const { fetcher, calls } = scripted([
      { status: 301, headers: { location: "/b" } },
      { status: 200, headers: html, body: "ok" },
    ]);
    const result = await fetchArticleHtml("https://tayori.invalid/a", fetcher);
    expect(calls).toEqual(["https://tayori.invalid/a", "https://tayori.invalid/b"]);
    expect(result).toMatchObject({ ok: true, finalUrl: "https://tayori.invalid/b" });
  });

  it("blocks a redirect to a loopback address without fetching it", async () => {
    const { fetcher, calls } = scripted([
      { status: 301, headers: { location: "http://127.0.0.1/" } },
    ]);
    const result = await fetchArticleHtml("https://tayori.invalid/a", fetcher);
    expect(result).toEqual({ ok: false, reason: "blocked_redirect" });
    expect(calls).toHaveLength(1);
  });

  it("stops after five redirects", async () => {
    const steps = Array.from({ length: 6 }, (_, i) => ({
      status: 302,
      headers: { location: `/r${i}` },
    }));
    const { fetcher, calls } = scripted(steps);
    const result = await fetchArticleHtml("https://tayori.invalid/a", fetcher);
    expect(result).toEqual({ ok: false, reason: "too_many_redirects" });
    expect(calls).toHaveLength(6);
  });

  it("rejects a non-html response", async () => {
    const { fetcher } = scripted([
      { status: 200, headers: { "content-type": "application/pdf" }, body: "%PDF" },
    ]);
    expect(await fetchArticleHtml("https://tayori.invalid/a.pdf", fetcher)).toEqual({
      ok: false,
      reason: "not_html",
    });
  });

  it("rejects a declared content-length over 2MB", async () => {
    const { fetcher } = scripted([
      { status: 200, headers: { ...html, "content-length": "3000000" }, body: "x" },
    ]);
    expect(await fetchArticleHtml("https://tayori.invalid/a", fetcher)).toEqual({
      ok: false,
      reason: "too_large",
    });
  });

  it("rejects a streamed body over 2MB without a content-length", async () => {
    const big = "a".repeat(2_000_001);
    const { fetcher } = scripted([{ status: 200, headers: html, body: big }]);
    expect(await fetchArticleHtml("https://tayori.invalid/a", fetcher)).toEqual({
      ok: false,
      reason: "too_large",
    });
  });

  it("refuses localhost before fetching", async () => {
    const { fetcher, calls } = scripted([]);
    expect(await fetchArticleHtml("http://localhost/", fetcher)).toEqual({
      ok: false,
      reason: "blocked_host",
    });
    expect(calls).toHaveLength(0);
  });

  it("refuses a non-http url", async () => {
    const { fetcher } = scripted([]);
    expect(await fetchArticleHtml("file:///etc/passwd", fetcher)).toEqual({
      ok: false,
      reason: "invalid_url",
    });
  });

  it("reports http errors with the status", async () => {
    const { fetcher } = scripted([{ status: 404, headers: html, body: "nope" }]);
    expect(await fetchArticleHtml("https://tayori.invalid/a", fetcher)).toEqual({
      ok: false,
      reason: "http_error",
      status: 404,
    });
  });

  it("reports network failures", async () => {
    const fetcher = (async () => {
      throw new TypeError("connection reset");
    }) as typeof fetch;
    expect(await fetchArticleHtml("https://tayori.invalid/a", fetcher)).toEqual({
      ok: false,
      reason: "network_error",
    });
  });

  it("decodes a Shift_JIS body using the Content-Type charset", async () => {
    const body = new Uint8Array([0x93, 0xfa, 0x96, 0x7b]); // "日本" in Shift_JIS
    const { fetcher } = scripted([
      { status: 200, headers: { "content-type": "text/html; charset=Shift_JIS" }, body },
    ]);
    expect(await fetchArticleHtml("https://tayori.invalid/a", fetcher)).toMatchObject({
      ok: true,
      html: "日本",
    });
  });

  it("decodes using a meta charset when the header has none", async () => {
    const head = new TextEncoder().encode('<meta charset="shift_jis">');
    const body = new Uint8Array([...head, 0x93, 0xfa, 0x96, 0x7b]);
    const { fetcher } = scripted([{ status: 200, headers: { "content-type": "text/html" }, body }]);
    const result = await fetchArticleHtml("https://tayori.invalid/a", fetcher);
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.html.endsWith("日本")).toBe(true);
  });

  it("ignores a charset declared inside an HTML comment", async () => {
    // The comment markers are built from parts so the source holds no literal "<!--" (see fetch-article.ts).
    const [open, close] = ["<!" + "--", "--" + ">"];
    const body = `${open} <meta charset="x-made-up"> ${close}<meta charset="utf-8"><p>日本</p>`;
    const { fetcher } = scripted([{ status: 200, headers: { "content-type": "text/html" }, body }]);
    const result = await fetchArticleHtml("https://tayori.invalid/a", fetcher);
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.html.endsWith("<p>日本</p>")).toBe(true);
  });

  it("refuses a charset the runtime cannot decode", async () => {
    const { fetcher } = scripted([
      { status: 200, headers: { "content-type": "text/html; charset=x-made-up" }, body: "abc" },
    ]);
    expect(await fetchArticleHtml("https://tayori.invalid/a", fetcher)).toEqual({
      ok: false,
      reason: "unsupported_charset",
    });
  });
});
