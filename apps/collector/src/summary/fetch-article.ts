import { isUnsafeHost } from "@tayori/shared";

export type FetchFailure =
  | "invalid_url"
  | "blocked_host"
  | "blocked_redirect"
  | "too_many_redirects"
  | "timeout"
  | "http_error"
  | "not_html"
  | "too_large"
  | "unsupported_charset"
  | "network_error";

export type FetchArticleResult =
  | { ok: true; html: string; finalUrl: string; status: number }
  | { ok: false; reason: FetchFailure; status?: number };

const MAX_REDIRECTS = 5;
const MAX_BYTES = 2_000_000;
const TIMEOUT_MS = 10_000;

/** Same conditions as the collector's isSafeFeedTarget. */
function isSafeTarget(url: URL): boolean {
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password &&
    !isUnsafeHost(url.hostname)
  );
}

/** Fetches an article page, re-checking every redirect hop and capping time and size. */
export async function fetchArticleHtml(
  input: string,
  fetcher: typeof fetch = fetch,
): Promise<FetchArticleResult> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    return { ok: false, reason: "invalid_url" };
  if (!isSafeTarget(url)) return { ok: false, reason: "blocked_host" };

  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    for (let redirects = 0; ; redirects++) {
      const response = await fetcher(url.toString(), {
        redirect: "manual",
        signal,
        headers: {
          "user-agent": "Tayori/0.1 (+personal RSS reader)",
          accept: "text/html,application/xhtml+xml",
        },
      });

      if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
        await response.body?.cancel();
        if (redirects >= MAX_REDIRECTS) return { ok: false, reason: "too_many_redirects" };
        let next: URL;
        try {
          next = new URL(response.headers.get("location")!, url);
        } catch {
          return { ok: false, reason: "blocked_redirect" };
        }
        if (!isSafeTarget(next)) return { ok: false, reason: "blocked_redirect" };
        url = next;
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, reason: "http_error", status: response.status };
      }
      const type = response.headers.get("content-type") ?? "";
      if (!/^\s*(text\/html|application\/xhtml\+xml)\b/i.test(type)) {
        await response.body?.cancel();
        return { ok: false, reason: "not_html" };
      }
      if (Number(response.headers.get("content-length") ?? 0) > MAX_BYTES) {
        await response.body?.cancel();
        return { ok: false, reason: "too_large" };
      }

      const bytes = await readCapped(response);
      if (bytes === null) return { ok: false, reason: "too_large" };
      const html = decodeHtml(bytes, type);
      if (html === null) return { ok: false, reason: "unsupported_charset" };
      return { ok: true, html, finalUrl: url.toString(), status: response.status };
    }
  } catch (error) {
    if (signal.aborted) return { ok: false, reason: "timeout" };
    void error;
    return { ok: false, reason: "network_error" };
  }
}

/**
 * Decodes with the Content-Type charset, else a <meta charset> in the first 1024 bytes, else UTF-8.
 * Returns null when the runtime cannot decode the declared charset.
 */
function decodeHtml(bytes: Uint8Array, contentType: string): string | null {
  // Like the HTML encoding prescan, ignore declarations inside comments.
  const head = new TextDecoder("latin1")
    .decode(bytes.subarray(0, 1024))
    // -{2} instead of a literal "<!--": that sequence opens an HTML-like comment in
    // JavaScript's legacy grammar, and some parsers (Semgrep in CI) stop there.
    .replace(/<!-{2}[\s\S]*?(?:-{2}>|$)/g, "");
  const label =
    /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1] ??
    "utf-8";
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return null;
  }
}

/** Reads the body bytes, or returns null once they exceed MAX_BYTES. */
async function readCapped(response: Response): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
