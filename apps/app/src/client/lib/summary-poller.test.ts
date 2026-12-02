import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SummaryDto } from "../types";
import {
  MAX_CONSECUTIVE_FETCH_ERRORS,
  POLL_INTERVAL_MS,
  POLL_LIMIT_MS,
  SummaryPoller,
  type SummaryView,
} from "./summary-poller";

const dto = (status: SummaryDto["status"], extra: Partial<SummaryDto> = {}): SummaryDto => ({
  status,
  summary: status === "done" ? "- 要点" : null,
  sourceKind: status === "done" ? "full" : null,
  errorCode: null,
  stale: false,
  requestedAt: "2026-12-01T00:00:00.000Z",
  completedAt: null,
  ...extra,
});

let views: SummaryView[];
let request: ReturnType<typeof vi.fn<(id: string) => Promise<SummaryDto>>>;
let fetchSummary: ReturnType<typeof vi.fn<(id: string) => Promise<SummaryDto | null>>>;
let poller: SummaryPoller;

const last = () => views.at(-1)!;
const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
};

beforeEach(() => {
  vi.useFakeTimers();
  views = [];
  request = vi.fn(async () => dto("queued"));
  fetchSummary = vi.fn(async () => dto("running"));
  poller = new SummaryPoller({
    request,
    fetch: fetchSummary,
    setTimeout: (handler, ms) => setTimeout(handler, ms),
    clearTimeout: (id) => clearTimeout(id),
    now: () => Date.now(),
    onChange: (view) => views.push(view),
  });
});

afterEach(() => {
  poller.dispose();
  vi.useRealTimers();
});

describe("SummaryPoller.start", () => {
  it("posts once, then polls until the summary is done", async () => {
    await poller.start("a");
    expect(request).toHaveBeenCalledTimes(1);
    expect(views.map((v) => v.phase)).toEqual(["requesting", "polling"]);

    await advance(POLL_INTERVAL_MS);
    expect(fetchSummary).toHaveBeenCalledTimes(1);
    expect(last().phase).toBe("polling");

    fetchSummary.mockResolvedValueOnce(dto("done"));
    await advance(POLL_INTERVAL_MS);
    expect(last()).toMatchObject({ phase: "done", summary: { summary: "- 要点" }, error: null });

    await advance(POLL_INTERVAL_MS * 5);
    expect(fetchSummary).toHaveBeenCalledTimes(2);
  });

  it("reports a failed summary with its message", async () => {
    await poller.start("a");
    fetchSummary.mockResolvedValueOnce(dto("failed", { errorCode: "TOO_SHORT" }));
    await advance(POLL_INTERVAL_MS);
    expect(last()).toMatchObject({
      phase: "failed",
      error: { message: "記事の本文を読み取れませんでした。", retryable: false },
    });
  });

  it("stops without polling when the request is refused by the daily limit", async () => {
    request.mockRejectedValueOnce(new Error("AI_DAILY_LIMIT"));
    await poller.start("a");
    expect(last()).toMatchObject({ phase: "failed", error: { retryable: false } });
    await advance(POLL_INTERVAL_MS * 3);
    expect(fetchSummary).not.toHaveBeenCalled();
  });

  it("shows a finished summary immediately when the request returns done", async () => {
    request.mockResolvedValueOnce(dto("done"));
    await poller.start("a");
    expect(last().phase).toBe("done");
    await advance(POLL_INTERVAL_MS);
    expect(fetchSummary).not.toHaveBeenCalled();
  });

  it("does not post again while requesting or polling", async () => {
    await poller.start("a");
    await poller.start("a");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("gives up waiting after the limit and stops polling", async () => {
    await poller.start("a");
    await advance(POLL_LIMIT_MS + POLL_INTERVAL_MS);
    expect(last().phase).toBe("slow");
    const calls = fetchSummary.mock.calls.length;
    await advance(POLL_INTERVAL_MS * 3);
    expect(fetchSummary).toHaveBeenCalledTimes(calls);
  });

  it("keeps polling through transient fetch errors and stops after repeated ones", async () => {
    await poller.start("a");
    fetchSummary.mockRejectedValue(new Error("HTTP_503"));
    for (let i = 1; i < MAX_CONSECUTIVE_FETCH_ERRORS; i++) {
      await advance(POLL_INTERVAL_MS);
      expect(last().phase).toBe("polling");
    }
    await advance(POLL_INTERVAL_MS);
    expect(last()).toMatchObject({ phase: "failed", error: { retryable: true } });
  });

  it("resets the error count after a successful poll", async () => {
    await poller.start("a");
    fetchSummary.mockRejectedValueOnce(new Error("HTTP_503"));
    fetchSummary.mockRejectedValueOnce(new Error("HTTP_503"));
    await advance(POLL_INTERVAL_MS * 3);
    fetchSummary.mockRejectedValueOnce(new Error("HTTP_503"));
    fetchSummary.mockRejectedValueOnce(new Error("HTTP_503"));
    await advance(POLL_INTERVAL_MS * 2);
    expect(last().phase).toBe("polling");
  });

  it("can ask again after a failure", async () => {
    request.mockRejectedValueOnce(new Error("QUEUE_SEND_FAILED"));
    await poller.start("a");
    expect(last().phase).toBe("failed");
    await poller.start("a");
    expect(request).toHaveBeenCalledTimes(2);
    expect(last().phase).toBe("polling");
  });
});

describe("SummaryPoller.load", () => {
  it("shows a finished summary", async () => {
    fetchSummary.mockResolvedValueOnce(dto("done"));
    await poller.load("a");
    expect(last().phase).toBe("done");
  });

  it("follows a summary that is still being made", async () => {
    await poller.load("a");
    expect(last().phase).toBe("polling");
    fetchSummary.mockResolvedValueOnce(dto("done"));
    await advance(POLL_INTERVAL_MS);
    expect(last().phase).toBe("done");
  });

  it("returns to idle when no summary exists", async () => {
    fetchSummary.mockResolvedValueOnce(null);
    await poller.load("a");
    expect(last()).toMatchObject({ phase: "idle", summary: null });
  });

  it("reports a failed read separately from a failed summary", async () => {
    fetchSummary.mockRejectedValueOnce(new Error("HTTP_502"));
    await poller.load("a");
    expect(last()).toMatchObject({
      phase: "loadFailed",
      error: { message: "要約を読み込めませんでした。", retryable: true },
    });
    expect(request).not.toHaveBeenCalled();
  });
});

describe("SummaryPoller.dispose", () => {
  it("ignores timers and responses that arrive afterwards", async () => {
    let resolve: (value: SummaryDto) => void = () => {};
    request.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const started = poller.start("a");
    poller.dispose();
    resolve(dto("queued"));
    await started;
    const count = views.length;
    await advance(POLL_INTERVAL_MS * 3);
    expect(views).toHaveLength(count);
    expect(fetchSummary).not.toHaveBeenCalled();
  });
});
