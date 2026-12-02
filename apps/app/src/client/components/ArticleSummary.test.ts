import { describe, expect, it } from "vitest";
import type { SummaryDto } from "../types";
import type { SummaryView } from "../lib/summary-poller";
import {
  summaryAnnouncement,
  summaryButtonLabel,
  summaryNotes,
  summaryPanelBody,
  summaryShortLabel,
} from "./ArticleSummary";

const summary = (extra: Partial<SummaryDto> = {}): SummaryDto => ({
  status: "done",
  summary: "- 要点",
  sourceKind: "full",
  errorCode: null,
  stale: false,
  requestedAt: "2026-12-01T00:00:00.000Z",
  completedAt: "2026-12-01T00:00:05.000Z",
  ...extra,
});
const view = (phase: SummaryView["phase"], withSummary = false): SummaryView => ({
  phase,
  summary: withSummary ? summary() : null,
  error: null,
});

describe("summaryButtonLabel", () => {
  it.each([
    ["no summary yet", view("idle"), false, null, "要約する"],
    ["a failed summary from the list", view("idle"), false, "failed", "要約を表示"],
    ["a failed read", view("loadFailed"), false, null, "読み込み直す"],
    ["a summary being made from the list", view("idle"), false, "running", "要約を作成中…"],
    ["a finished summary from the list", view("idle"), false, "done", "要約を表示"],
    ["requesting", view("requesting"), false, null, "要約を作成中…"],
    ["polling", view("polling"), false, null, "要約を作成中…"],
    ["done and closed", view("done", true), false, null, "要約を表示"],
    ["done and open", view("done", true), true, null, "要約を隠す"],
    ["failed", view("failed"), false, null, "要約する"],
    ["slow", view("slow"), false, null, "状況を確認"],
  ] as const)("labels %s", (_label, current, open, initialStatus, expected) => {
    expect(summaryButtonLabel(current, open, initialStatus)).toBe(expected);
  });
});

describe("summaryNotes", () => {
  it("adds nothing for a full, current summary", () => {
    expect(summaryNotes(summary())).toEqual([]);
  });
  it("notes a summary made from part of the article", () => {
    expect(summaryNotes(summary({ sourceKind: "partial" }))).toEqual([
      "本文の一部から要約しました。",
    ]);
  });
  it("notes a stale summary", () => {
    expect(summaryNotes(summary({ stale: true }))).toEqual([
      "記事が更新されたか、要約の設定が変わっています。",
    ]);
  });
});

describe("summaryPanelBody", () => {
  it("keeps the earlier summary visible under the error when regeneration fails", () => {
    const failed: SummaryView = {
      phase: "failed",
      summary: summary({ status: "failed", errorCode: "AI_DAILY_LIMIT", summary: "- 前の要約" }),
      error: { message: "上限", retryable: false },
    };
    expect(summaryPanelBody(failed)).toEqual({ error: failed.error, text: "- 前の要約" });
  });
  it("shows no text when a failed summary never had one", () => {
    const failed: SummaryView = {
      phase: "failed",
      summary: summary({ status: "failed", summary: null }),
      error: { message: "失敗", retryable: true },
    };
    expect(summaryPanelBody(failed)).toEqual({ error: failed.error, text: null });
  });
  it("shows the summary text when done", () => {
    expect(summaryPanelBody(view("done", true))).toEqual({ error: null, text: "- 要点" });
  });
});

describe("summaryAnnouncement", () => {
  it.each([
    ["idle", ""],
    ["requesting", "要約を作成しています。数秒から1分ほどかかります。"],
    ["polling", "要約を作成しています。数秒から1分ほどかかります。"],
    ["done", "要約ができました。"],
    ["slow", "時間がかかっています。「状況を確認」で最新の状態を読み込めます。"],
    ["failed", ""],
    ["loadFailed", ""],
  ] as const)("announces %s", (phase, text) => {
    expect(summaryAnnouncement(view(phase, phase === "done"))).toBe(text);
  });
});

describe("summaryShortLabel", () => {
  it.each([
    ["要約する", "要約"],
    ["要約を作成中…", "作成中"],
    ["要約を表示", "要約"],
    ["要約を隠す", "隠す"],
    ["状況を確認", "確認"],
    ["読み込み直す", "再読込"],
  ])("shortens %s for narrow screens", (full, short) => {
    expect(summaryShortLabel(full)).toBe(short);
  });
});
