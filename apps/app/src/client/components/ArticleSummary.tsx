import { useEffect, useId, useRef, useState } from "react";
import { LuFileText } from "react-icons/lu";
import type { Article, SummaryDto } from "../types";
import type { SummaryView } from "../lib/summary-poller";
import { isSummaryInProgress } from "../lib/summary";
import { useArticleSummary } from "../lib/use-article-summary";

/**
 * Classes for the article action buttons. Narrower padding below sm keeps all four
 * (read, read later, favorite, summary) on one row at 375px.
 */
export const ARTICLE_ACTION =
  "btn btn-sm btn-ghost min-w-0 shrink flex-nowrap px-1.5 sm:shrink-0 sm:px-3";

/**
 * Visible label of an article action: the full text from sm up, a short one below.
 * The button keeps the full text as its accessible name through aria-label.
 */
export function ActionLabel({ full, short }: { full: string; short: string }) {
  return (
    <>
      <span className="hidden sm:inline">{full}</span>
      <span className="truncate sm:hidden">{short}</span>
    </>
  );
}

const SHORT_SUMMARY_LABELS: Record<string, string> = {
  要約する: "要約",
  "要約を作成中…": "作成中",
  要約を表示: "要約",
  要約を隠す: "隠す",
  状況を確認: "確認",
  読み込み直す: "再読込",
};

/** Narrow-screen label for a summaryButtonLabel result. */
export function summaryShortLabel(full: string): string {
  return SHORT_SUMMARY_LABELS[full] ?? full;
}

/** Button text for the current summary state; initialStatus comes from the article list. */
export function summaryButtonLabel(
  view: SummaryView,
  open: boolean,
  initialStatus: Article["summaryStatus"],
): string {
  switch (view.phase) {
    case "requesting":
    case "polling":
      return "要約を作成中…";
    case "done":
      return open ? "要約を隠す" : "要約を表示";
    case "slow":
      return "状況を確認";
    case "loadFailed":
      return "読み込み直す";
    case "failed":
      return "要約する";
    case "idle":
      if (isSummaryInProgress(initialStatus)) return "要約を作成中…";
      // A failed summary may still hold the previous text; load it before offering to ask again.
      if (initialStatus === "done" || initialStatus === "failed")
        return open ? "要約を隠す" : "要約を表示";
      return "要約する";
  }
}

export function summaryNotes(summary: SummaryDto): string[] {
  const notes: string[] = [];
  if (summary.sourceKind === "partial") notes.push("本文の一部から要約しました。");
  if (summary.stale) notes.push("記事が更新されたか、要約の設定が変わっています。");
  return notes;
}

/**
 * What the panel shows: the error of a failed request or read, and the summary text the
 * server still holds. A failed regeneration keeps the earlier text, so it stays visible.
 */
export function summaryPanelBody(view: SummaryView): {
  error: SummaryView["error"];
  text: string | null;
} {
  const error = view.phase === "failed" || view.phase === "loadFailed" ? view.error : null;
  return { error, text: view.summary?.summary ?? null };
}

/** Text for the always-present live region, so progress and completion are announced. */
export function summaryAnnouncement(view: SummaryView): string {
  switch (view.phase) {
    case "requesting":
    case "polling":
      return "要約を作成しています。数秒から1分ほどかかります。";
    case "done":
      return "要約ができました。";
    case "slow":
      return "時間がかかっています。「状況を確認」で最新の状態を読み込めます。";
    default:
      return "";
  }
}

/** Summary state, open state and the button action for one article card. */
export function useArticleSummaryControls(article: Article) {
  const { view, request, load } = useArticleSummary(article.id, article.summaryStatus);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const previousPhase = useRef(view.phase);

  // Open the panel when a summary that was being made finishes, or when its state is loaded.
  useEffect(() => {
    const from = previousPhase.current;
    previousPhase.current = view.phase;
    if (from !== view.phase && view.phase !== "idle" && view.phase !== "done") setOpen(true);
    if ((from === "requesting" || from === "polling" || from === "idle") && view.phase === "done")
      setOpen(true);
  }, [view.phase]);

  const label = summaryButtonLabel(view, open, article.summaryStatus);
  const busy =
    view.phase === "requesting" ||
    view.phase === "polling" ||
    (view.phase === "idle" && isSummaryInProgress(article.summaryStatus));

  const onClick = () => {
    if (busy) return;
    if (view.phase === "slow" || view.phase === "loadFailed") return load();
    const listHasSummary =
      view.phase === "idle" &&
      (article.summaryStatus === "done" || article.summaryStatus === "failed");
    if (view.phase === "done" || listHasSummary) {
      if (view.phase === "idle") load();
      setOpen(!open);
      return;
    }
    request();
  };

  return { view, open, label, busy, panelId, onClick, regenerate: request };
}

type Controls = ReturnType<typeof useArticleSummaryControls>;

export function ArticleSummaryButton({ controls }: { controls: Controls }) {
  return (
    <>
      {/* aria-disabled instead of disabled keeps keyboard focus on the button while it works. */}
      <button
        type="button"
        className={`${ARTICLE_ACTION} ${controls.busy ? "btn-disabled" : ""}`}
        aria-disabled={controls.busy}
        aria-expanded={controls.open}
        aria-controls={controls.panelId}
        aria-label={controls.label}
        onClick={controls.onClick}
      >
        {controls.busy ? (
          <span className="loading loading-spinner loading-xs mr-1" aria-hidden="true" />
        ) : (
          <LuFileText aria-hidden="true" className="mr-1 shrink-0" />
        )}
        <ActionLabel full={controls.label} short={summaryShortLabel(controls.label)} />
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {summaryAnnouncement(controls.view)}
      </span>
    </>
  );
}

/** The summary area under the feed description. The summary is untrusted model output: plain text only. */
export function ArticleSummaryPanel({ controls }: { controls: Controls }) {
  const { view, open, panelId, regenerate } = controls;
  const working = view.phase === "requesting" || view.phase === "polling";
  if (!open || view.phase === "idle") return <div id={panelId} hidden />;
  const { error, text } = summaryPanelBody(view);
  const summary = view.summary;
  return (
    <div
      id={panelId}
      className="rounded-box border border-base-300 bg-base-200 p-3 text-sm leading-6"
    >
      <p className="mb-1 font-semibold">AIによる要約</p>
      {working && <p>要約を作成しています。数秒から1分ほどかかります。</p>}
      {view.phase === "slow" && (
        <p>時間がかかっています。「状況を確認」で最新の状態を読み込めます。</p>
      )}
      {error && (
        <p role="alert">
          {error.message}
          {error.retryable
            ? view.phase === "loadFailed"
              ? "「読み込み直す」でもう一度試せます。"
              : "「要約する」でもう一度試せます。"
            : ""}
        </p>
      )}
      {text && summary && (
        <>
          <p className="whitespace-pre-line text-base-content">{text}</p>
          {summaryNotes(summary).map((note) => (
            <p key={note} className="mt-1 text-base-content/75">
              {note}
              {summary.stale && !working && note.startsWith("記事が更新") && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost ml-2"
                  onClick={() => regenerate()}
                >
                  再生成
                </button>
              )}
            </p>
          ))}
        </>
      )}
    </div>
  );
}
