import { describe, expect, it } from "vitest";
import type { SummaryDto } from "../types";
import type { SummaryView } from "../lib/summary-poller";
import { summaryButtonLabel, summaryNotes } from "./ArticleSummary";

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
    ["a failed summary from the list", view("idle"), false, "failed", "要約する"],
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
