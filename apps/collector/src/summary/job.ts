import { SUMMARY_MODEL, SUMMARY_NEURON_RESERVATION, SUMMARY_PROMPT_VERSION } from "@tayori/shared";
import { classifyD1QuotaError } from "@tayori/shared/d1-errors";
import { extractReadability } from "./extract";
import { fetchArticleHtml } from "./fetch-article";
import { neuronsFor, summarize } from "./summarize";

const SUMMARY_LEASE_SECONDS = 300;
/** A queued summary that no consumer picked up within this time is given up on. */
const QUEUED_TIMEOUT_SECONDS = 3_600;
const DAY_SECONDS = 86_400;

type SummaryEnv = { DB: D1Database; AI: Ai };
type Deps = { fetcher?: typeof fetch; now?: number };

const dayOf = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString().slice(0, 10);

/**
 * Fetches, extracts and summarizes one article whose summary is queued.
 * Duplicate deliveries and deleted articles are ignored. Failures are stored on the row,
 * not rethrown, except D1 quota errors which follow the collector's existing retry path.
 */
export async function processSummarize(
  env: SummaryEnv,
  articleId: string,
  deps: Deps = {},
): Promise<void> {
  const now = deps.now ?? Math.floor(Date.now() / 1000);
  const leaseUntil = now + SUMMARY_LEASE_SECONDS;
  const claimed = await env.DB.prepare(
    `UPDATE article_summaries SET status = 'running', lease_until = ?
     WHERE article_id = ? AND status = 'queued' AND EXISTS (SELECT 1 FROM articles WHERE id = ?)
     RETURNING requested_at`,
  )
    .bind(leaseUntil, articleId, articleId)
    .first<{ requested_at: number }>();
  if (!claimed) return;
  // The reservation was taken on the request's UTC day; settle against that day.
  const reservationDay = dayOf(claimed.requested_at);

  const fail = (errorCode: string, neurons: number) =>
    env.DB.batch([
      env.DB.prepare(
        `UPDATE article_summaries SET status = 'failed', error_code = ?, neurons = ?, lease_until = NULL, completed_at = ?
         WHERE article_id = ? AND status = 'running' AND lease_until = ?`,
      ).bind(errorCode, neurons, now, articleId, leaseUntil),
      settle(env.DB, reservationDay, neurons),
    ]);

  try {
    const article = await env.DB.prepare("SELECT url, content_hash FROM articles WHERE id = ?")
      .bind(articleId)
      .first<{ url: string; content_hash: string | null }>();
    if (!article) return;

    const fetched = await fetchArticleHtml(article.url, deps.fetcher);
    if (!fetched.ok) {
      await fail(`FETCH_${fetched.reason.toUpperCase()}`, 0);
      return log("failed", `FETCH_${fetched.reason.toUpperCase()}`);
    }
    const extracted = extractReadability(fetched.html, fetched.finalUrl);
    if (!extracted.ok) {
      const code = extracted.reason === "too_short" ? "TOO_SHORT" : "PARSE_ERROR";
      await fail(code, 0);
      return log("failed", code);
    }

    const result = await summarize(env.AI, extracted.text);
    if (!result.ok) {
      const neurons = result.usage ? neuronsFor(result.usage) : 0;
      if (result.reason === "quota_exceeded") {
        await env.DB.prepare(
          "INSERT INTO app_state(key, value) VALUES ('ai_paused_until', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
          .bind(String(Math.floor(now / DAY_SECONDS + 1) * DAY_SECONDS))
          .run();
      }
      const code = {
        quota_exceeded: "AI_DAILY_LIMIT",
        empty_output: "EMPTY_OUTPUT",
        ai_error: "AI_ERROR",
      }[result.reason];
      await fail(code, neurons);
      return log("failed", code);
    }

    const neurons = neuronsFor(result.usage);
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE article_summaries SET status = 'done', summary = ?, model = ?, prompt_version = ?, source_kind = ?,
           input_chars = ?, content_hash = ?, error_code = NULL, neurons = ?, lease_until = NULL, completed_at = ?
         WHERE article_id = ? AND status = 'running' AND lease_until = ?`,
      ).bind(
        result.summary,
        SUMMARY_MODEL,
        SUMMARY_PROMPT_VERSION,
        result.truncated ? "partial" : "full",
        result.inputChars,
        article.content_hash,
        neurons,
        now,
        articleId,
        leaseUntil,
      ),
      settle(env.DB, reservationDay, neurons),
    ]);
    log("success");
  } catch (error) {
    if (classifyD1QuotaError(error)) throw error;
    await fail("UNEXPECTED", 0);
    log("failed", "UNEXPECTED");
  }
}

/** Replaces the worst-case reservation with what the call actually cost. */
function settle(db: D1Database, day: string, actualNeurons: number): D1PreparedStatement {
  return db
    .prepare(
      "UPDATE daily_usage SET reserved_ai_neurons = MAX(0, reserved_ai_neurons - ? + ?) WHERE day_utc = ?",
    )
    .bind(SUMMARY_NEURON_RESERVATION, actualNeurons, day);
}

/** Gives up on summaries whose consumer stopped, so the reader can request them again. */
export function expireSummaryLeases(db: D1Database, now: number): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE article_summaries SET status = 'failed', error_code = 'TIMEOUT', lease_until = NULL, completed_at = ?
       WHERE (status = 'running' AND lease_until <= ?) OR (status = 'queued' AND requested_at <= ?)`,
    )
    .bind(now, now, now - QUEUED_TIMEOUT_SECONDS);
}

function log(outcome: "success" | "failed", errorCode?: string): void {
  const entry = { event: "summary_result", outcome, ...(errorCode ? { errorCode } : {}) };
  if (outcome === "success") console.log(entry);
  else console.error(entry);
}
