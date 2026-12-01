import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSummary, isSummaryInProgress, requestSummary, summaryErrorMessage } from "./summary";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("summaryErrorMessage", () => {
  it.each([
    [
      "FETCH_HTTP_ERROR",
      "記事のページを取得できませんでした。サイトが自動取得を拒否している可能性があります。",
      true,
    ],
    ["FETCH_TIMEOUT", "記事のページを取得できませんでした。", true],
    ["FETCH_BLOCKED_REDIRECT", "記事のページを取得できませんでした。", true],
    ["TOO_SHORT", "記事の本文を読み取れませんでした。", false],
    [
      "AI_DAILY_LIMIT",
      "今日のAI要約の上限に達しました。日本時間の9時以降にもう一度お試しください。",
      false,
    ],
    [
      "QUEUE_DAILY_LIMIT",
      "今日の処理の上限に達しました。日本時間の9時以降にもう一度お試しください。",
      false,
    ],
    ["TIMEOUT", "要約の作成が完了しませんでした。", true],
    ["AI_ERROR", "要約を作成できませんでした。", true],
    ["QUEUE_SEND_FAILED", "要約を作成できませんでした。", true],
    ["HTTP_500", "要約を作成できませんでした。", true],
  ])("maps %s", (code, message, retryable) => {
    expect(summaryErrorMessage(code)).toEqual({ message, retryable });
  });
});

describe("isSummaryInProgress", () => {
  it.each([
    ["queued", true],
    ["running", true],
    ["done", false],
    ["failed", false],
    [null, false],
  ] as const)("returns %s for %s", (status, expected) => {
    expect(isSummaryInProgress(status)).toBe(expected);
  });
});

describe("summary API calls", () => {
  const dto = {
    status: "queued",
    summary: null,
    sourceKind: null,
    errorCode: null,
    stale: false,
    requestedAt: "2026-12-01T00:00:00.000Z",
    completedAt: null,
  };

  it("requests a summary with a JSON POST and returns its data", async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: dto }, { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("location", { origin: "http://localhost" });
    await expect(requestSummary("a/b")).resolves.toEqual(dto);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/articles/a%2Fb/summary");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
  });

  it("fetches a summary and returns null when none was requested", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ data: null })),
    );
    await expect(fetchSummary("a")).resolves.toBeNull();
  });
});
