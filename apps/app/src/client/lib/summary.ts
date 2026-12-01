import type { SummaryDto } from "../types";
import { request } from "./api-client";

const summaryPath = (articleId: string) => `/articles/${encodeURIComponent(articleId)}/summary`;

/** Asks for a summary; an in-flight one is returned unchanged, a finished one is regenerated. */
export async function requestSummary(articleId: string): Promise<SummaryDto> {
  const response = await request<{ data: SummaryDto }>(summaryPath(articleId), {
    method: "POST",
    body: "{}",
  });
  return response.data;
}

/** Loads the summary state, or null when none was requested. */
export async function fetchSummary(articleId: string): Promise<SummaryDto | null> {
  const response = await request<{ data: SummaryDto | null }>(summaryPath(articleId));
  return response.data;
}

export function isSummaryInProgress(status: SummaryDto["status"] | null): boolean {
  return status === "queued" || status === "running";
}

const RETRY_LATER = "日本時間の9時以降にもう一度お試しください。";

/** Reader-facing text for a summary error code, and whether asking again may help. */
export function summaryErrorMessage(code: string): { message: string; retryable: boolean } {
  if (code === "FETCH_HTTP_ERROR")
    return {
      message:
        "記事のページを取得できませんでした。サイトが自動取得を拒否している可能性があります。",
      retryable: true,
    };
  if (code.startsWith("FETCH_"))
    return { message: "記事のページを取得できませんでした。", retryable: true };
  if (code === "TOO_SHORT")
    return { message: "記事の本文を読み取れませんでした。", retryable: false };
  if (code === "AI_DAILY_LIMIT")
    return { message: `今日のAI要約の上限に達しました。${RETRY_LATER}`, retryable: false };
  if (code === "QUEUE_DAILY_LIMIT")
    return { message: `今日の処理の上限に達しました。${RETRY_LATER}`, retryable: false };
  if (code === "TIMEOUT") return { message: "要約の作成が完了しませんでした。", retryable: true };
  return { message: "要約を作成できませんでした。", retryable: true };
}
