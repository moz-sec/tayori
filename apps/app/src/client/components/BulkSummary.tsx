import { useEffect, useRef, useState } from "react";
import { LuSparkles } from "react-icons/lu";
import { request } from "../lib/api-client";
import type { Article } from "../types";

type Props = {
  articles: Article[];
  selectedIds: string[];
  disabled: boolean;
  onStatus: (id: string, status: Article["summaryStatus"]) => void;
};

type Progress = {
  total: number;
  accepted: number;
  skipped: number;
  message: string;
};

export function BulkSummary({ articles, selectedIds, disabled, onStatus }: Props) {
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(5);
  const [progress, setProgress] = useState<Progress | null>(null);
  const stop = useRef(false);
  const running = progress !== null && !progress.message;
  // The parent keys this component by view. Never continue submitting after navigation.
  useEffect(
    () => () => {
      stop.current = true;
    },
    [],
  );

  const selected = new Set(selectedIds);
  const ids = new Set<string>();
  for (const article of articles) {
    if (article.summaryStatus === null && (!selected.size || selected.has(article.id)))
      ids.add(article.id);
  }
  const count = Math.min(limit, ids.size);

  async function submit() {
    if (!count || disabled || running) return;
    const targets = [...ids].slice(0, limit);
    stop.current = false;
    let accepted = 0;
    let skipped = 0;
    const report = (message = "") =>
      setProgress({ total: targets.length, accepted, skipped, message });
    report();
    for (const id of targets) {
      if (stop.current) return report("残りの依頼を中止しました。");
      try {
        const response = await request<{
          data: { status: Article["summaryStatus"] } | null;
          skipped?: boolean;
        }>(`/articles/${encodeURIComponent(id)}/summary?onlyMissing=true`, {
          method: "POST",
          body: "{}",
        });
        if (response.skipped) skipped++;
        else accepted++;
        if (response.data) onStatus(id, response.data.status);
        report();
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (code === "ARTICLE_NOT_FOUND") {
          skipped++;
          report();
          continue;
        }
        return report(
          code === "AI_DAILY_LIMIT" || code === "QUEUE_DAILY_LIMIT"
            ? "本日の要約の上限に達したため、依頼を停止しました。"
            : "受付を確認できなかったため、依頼を停止しました。一覧を更新してください。",
        );
      }
    }
    report("依頼が完了しました。各記事で生成状況を確認できます。");
  }

  return (
    <section aria-label="一括要約" className="mb-3 text-sm">
      <button
        type="button"
        className="btn btn-sm btn-ghost text-primary"
        aria-expanded={open}
        disabled={running}
        onClick={() => {
          setOpen(!open);
          setLimit(5);
          setProgress(null);
        }}
      >
        <LuSparkles aria-hidden="true" />
        {open ? "一括要約を閉じる" : "一括要約"}
      </button>
      {open && (
        <div className="mt-2 border-l-2 border-primary/40 pl-3 leading-6">
          {progress ? (
            <>
              <p role="status">
                対象{progress.total}件のうち{progress.accepted}件を受け付けました。
                {progress.skipped > 0 &&
                  `依頼済みまたは削除済みの${progress.skipped}件は除外しました。`}
                {progress.message}
              </p>
              {running && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    stop.current = true;
                  }}
                >
                  残りを中止
                </button>
              )}
            </>
          ) : (
            <>
              <p>
                {selected.size
                  ? `選択した${selected.size}件`
                  : `読み込み済みの${articles.length}件`}
                のうち、未依頼は{ids.size}件です。
              </p>
              {count > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <label className="flex items-center gap-2">
                    上から
                    <select
                      className="select select-sm w-auto"
                      value={limit}
                      onChange={(event) => setLimit(Number(event.target.value))}
                    >
                      {[5, 10, 20, 50].map((n) => (
                        <option key={n} value={n}>
                          {n}件
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={disabled}
                    onClick={submit}
                  >
                    {count}件の要約を依頼
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
