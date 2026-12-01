import { useEffect, useId, useRef, useState } from "react";
import { LuFileText } from "react-icons/lu";
import type { Article, SummaryDto } from "../types";
import type { SummaryView } from "../lib/summary-poller";
import { isSummaryInProgress } from "../lib/summary";
import { useArticleSummary } from "../lib/use-article-summary";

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
    case "failed":
      return "要約する";
    case "idle":
      if (isSummaryInProgress(initialStatus)) return "要約を作成中…";
      if (initialStatus === "done") return open ? "要約を隠す" : "要約を表示";
      return "要約する";
  }
}

export function summaryNotes(summary: SummaryDto): string[] {
  const notes: string[] = [];
  if (summary.sourceKind === "partial") notes.push("本文の一部から要約しました。");
  if (summary.stale) notes.push("記事が更新されたか、要約の設定が変わっています。");
  return notes;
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
    if (view.phase === "slow") return load();
    const hasDone =
      view.phase === "done" || (view.phase === "idle" && article.summaryStatus === "done");
    if (hasDone) {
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
    <button
      type="button"
      className="btn btn-sm btn-ghost"
      disabled={controls.busy}
      aria-expanded={controls.open}
      aria-controls={controls.panelId}
      onClick={controls.onClick}
    >
      {controls.busy ? (
        <span className="loading loading-spinner loading-xs mr-1" aria-hidden="true" />
      ) : (
        <LuFileText aria-hidden="true" className="mr-1" />
      )}
      {controls.label}
    </button>
  );
}

/** The summary area under the feed description. The summary is untrusted model output: plain text only. */
export function ArticleSummaryPanel({ controls }: { controls: Controls }) {
  const { view, open, panelId, regenerate } = controls;
  const working = view.phase === "requesting" || view.phase === "polling";
  const summary = view.summary?.summary ? view.summary : null;
  if (!open || view.phase === "idle") return <div id={panelId} hidden />;
  return (
    <div
      id={panelId}
      className="rounded-box border border-base-300 bg-base-200 p-3 text-sm leading-6"
    >
      <p className="mb-1 font-semibold">AIによる要約</p>
      <div role="status" aria-live="polite">
        {working && <p>要約を作成しています。数秒から1分ほどかかります。</p>}
        {view.phase === "slow" && (
          <p>時間がかかっています。「状況を確認」で最新の状態を読み込めます。</p>
        )}
      </div>
      {view.phase === "failed" && view.error && (
        <p role="alert">
          {view.error.message}
          {view.error.retryable ? "「要約する」でもう一度試せます。" : ""}
        </p>
      )}
      {summary && view.phase !== "failed" && (
        <>
          <p className="whitespace-pre-line text-base-content">{summary.summary}</p>
          {summaryNotes(summary).map((note) => (
            <p key={note} className="mt-1 text-base-content/75">
              {note}
              {summary.stale && note.startsWith("記事が更新") && (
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
