import { useEffect, useState } from "react";
import { LuSparkles } from "react-icons/lu";
import { request } from "../lib/api-client";
import type { Article } from "../types";

type Status = Article["summaryStatus"];
interface Summary {
  status: NonNullable<Status>;
  summary: string | null;
  sourceKind: "full" | "partial" | null;
  stale: boolean;
  errorCode: string | null;
  requestedAt: string;
}

function failureMessage(code: string | null) {
  if (code === "AI_DAILY_LIMIT" || code === "QUEUE_DAILY_LIMIT")
    return "本日の要約の上限に達しました。次の日本時間9時以降にお試しください。";
  if (code?.startsWith("FETCH_") || code === "TOO_SHORT" || code === "PARSE_ERROR")
    return "記事の本文を取得できませんでした。";
  return "要約を生成できませんでした。";
}

function actionLabel(status: Status) {
  switch (status) {
    case "queued":
      return "要約待ち";
    case "running":
      return "要約中";
    case "done":
      return "要約を表示";
    case "failed":
      return "要約に失敗";
    default:
      return "AI要約";
  }
}

export function ArticleSummary({
  onStatus,
  articleId,
  summaryStatus,
}: {
  onStatus?: (id: string, status: Status) => void;
  articleId: string;
  summaryStatus: Status;
}) {
  const path = `/articles/${encodeURIComponent(articleId)}/summary`;
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<Summary | null>();
  const [sending, setSending] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [listStatus, setListStatus] = useState(summaryStatus);
  // A refreshed list can report a job completed in another view.
  if (listStatus !== summaryStatus) {
    setListStatus(summaryStatus);
    if (
      !open ||
      (!sending && !sendError && !readFailed && result && result.status !== summaryStatus)
    )
      setResult(undefined);
  }
  const status = result === undefined ? summaryStatus : (result?.status ?? null);
  const pending = status === "queued" || status === "running";

  // Only read saved summaries on demand. Schedule the next poll after the last response.
  useEffect(() => {
    if (!open || sending || readFailed || sendError || (result !== undefined && !pending)) return;
    const controller = new AbortController();
    // Long queue waits should not consume the same read budget as short jobs.
    const elapsed = result ? Date.now() - Date.parse(result.requestedAt) : 0;
    const delay = !result ? 0 : elapsed > 120_000 ? 30_000 : elapsed > 30_000 ? 10_000 : 2500;
    async function load() {
      if (document.hidden) {
        document.addEventListener("visibilitychange", load, {
          once: true,
          signal: controller.signal,
        });
        return;
      }
      try {
        const { data } = await request<{ data: Summary | null }>(path, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          setResult(data);
          if (data?.status !== summaryStatus) onStatus?.(articleId, data?.status ?? null);
        }
      } catch {
        if (!controller.signal.aborted) setReadFailed(true);
      }
    }
    const timer = window.setTimeout(load, delay);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    open,
    path,
    pending,
    readFailed,
    result,
    sendError,
    sending,
    articleId,
    onStatus,
    summaryStatus,
  ]);

  async function generate() {
    setSending(true);
    setSendError(null);
    try {
      const { data } = await request<{ data: Summary | null }>(
        status ? path : `${path}?onlyMissing=true`,
        {
          method: "POST",
          body: "{}",
        },
      );
      setResult(data);
      onStatus?.(articleId, data?.status ?? null);
    } catch (error) {
      const code = error instanceof Error ? error.message : null;
      if (code === "AI_DAILY_LIMIT" || code === "QUEUE_DAILY_LIMIT" || code === "QUEUE_SEND_FAILED")
        setSendError(failureMessage(code));
      else {
        // A lost POST response does not mean that the job was rejected.
        setReadFailed(true);
      }
    } finally {
      setSending(false);
    }
  }

  function toggle() {
    setOpen(!open);
    if (open) return;
    setReadFailed(false);
    setSendError(null);
    if (!status && !readFailed) void generate();
    else setResult(undefined);
  }

  const error =
    sendError ?? (result?.status === "failed" ? failureMessage(result.errorCode) : null);
  function feedback() {
    if (sending) return "要約を依頼しています…";
    if (readFailed) return "要約の状態を確認できませんでした。";
    if (error) return error;
    if (result === undefined) return "要約を読み込んでいます…";
    if (!result) return "まだ要約はありません。";
    if (status === "queued") return "要約の生成を待っています…";
    if (status === "running") return "要約を生成しています…";
    return null;
  }
  return (
    <>
      <button
        type="button"
        className="btn btn-sm btn-ghost"
        aria-expanded={open}
        disabled={sending}
        onClick={toggle}
      >
        <LuSparkles aria-hidden="true" />
        {open ? "要約を閉じる" : actionLabel(status)}
      </button>
      {open && (
        <div className="mt-2 min-w-0 basis-full border-l-2 border-primary/40 pl-3 text-sm leading-6">
          <div role="status">
            {feedback()}
            {result?.summary && (
              <>
                <div className="flex flex-wrap items-center gap-x-3 text-xs text-primary">
                  <strong>{status === "done" ? "AI要約" : "前回のAI要約"}</strong>
                  {result.sourceKind === "partial" && <span>本文の一部から要約</span>}
                  {result.stale && <span>記事または生成条件が変わったため、古い要約です。</span>}
                </div>
                <p className="mt-1 whitespace-pre-line">{result.summary}</p>
              </>
            )}
          </div>
          {readFailed ? (
            <button
              type="button"
              className="btn btn-sm btn-ghost text-primary"
              onClick={() => {
                setResult(undefined);
                setReadFailed(false);
              }}
            >
              状態を再確認
            </button>
          ) : (
            !sending &&
            !pending &&
            (error || result === null || result?.stale) && (
              <button
                type="button"
                className="btn btn-sm btn-ghost text-primary"
                onClick={generate}
              >
                {result?.summary ? "要約を再生成" : error ? "再試行" : "要約を生成"}
              </button>
            )
          )}
        </div>
      )}
    </>
  );
}
