import {
  SUMMARY_MODEL,
  SUMMARY_NEURON_RESERVATION,
  SUMMARY_PROMPT_VERSION,
  SUMMARY_QUEUED_TIMEOUT_SECONDS,
} from "@tayori/shared";
import { classifyD1QuotaError } from "@tayori/shared/d1-errors";
import { AUTO_ELIGIBLE_SQL } from "./auto";
import { extractReadability } from "./extract";
import { fetchArticleHtml } from "./fetch-article";
import { neuronsFor, summarize } from "./summarize";

const SUMMARY_LEASE_SECONDS = 300;
const DAY_SECONDS = 86_400;

type SummaryEnv = { DB: D1Database; AI: Ai };
/** allowRunningRetry: a redelivered message may take over a summary its earlier delivery left running. */
type Deps = { fetcher?: typeof fetch; now?: number; allowRunningRetry?: boolean };

const dayOf = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString().slice(0, 10);

/**
 * Fetches, extracts and summarizes one article whose summary is queued.
 * Duplicate deliveries and deleted articles are ignored. Failures are stored on the row,
 * not rethrown, except D1 quota errors which follow the collector's existing retry path.
 */
export async function processSummarize(
  env: SummaryEnv,
  request: { articleId: string; requestedAt: number },
  deps: Deps = {},
): Promise<void> {
  const { articleId } = request;
  const now = deps.now ?? Math.floor(Date.now() / 1000);
  const leaseUntil = now + SUMMARY_LEASE_SECONDS;
  // requested_at identifies the request: a late message of an earlier request
  // must not take over the row of a newer one.
  const claimed = await env.DB.prepare(
    `UPDATE article_summaries SET status = 'running', lease_until = ?
     WHERE article_id = ? AND requested_at = ?
       AND (status = 'queued' OR (? AND status = 'running'))
       AND EXISTS (SELECT 1 FROM articles WHERE id = ?)
     RETURNING requested_at, auto_content_hash`,
  )
    .bind(leaseUntil, articleId, request.requestedAt, deps.allowRunningRetry ? 1 : 0, articleId)
    .first<{ requested_at: number; auto_content_hash: string | null }>();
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

  // Neurons already billed by Workers AI, so a later failure still counts them.
  let billed = 0;
  try {
    const article = await env.DB.prepare("SELECT url, content_hash FROM articles WHERE id = ?")
      .bind(articleId)
      .first<{ url: string; content_hash: string | null }>();
    if (!article) {
      // Purged after the claim; the trigger removed the row, so only the budget is left to return.
      await settle(env.DB, reservationDay, 0).run();
      return;
    }

    if (claimed.auto_content_hash !== null && claimed.auto_content_hash !== article.content_hash) {
      await fail("ARTICLE_CHANGED", 0);
      return log("failed", "ARTICLE_CHANGED");
    }
    const stillEligible = async () =>
      claimed.auto_content_hash === null ||
      (await env.DB.prepare(
        `SELECT 1 FROM article_summaries sm JOIN articles a ON sm.article_id=a.id
       JOIN item_keys k ON k.id=a.id JOIN sources s ON s.id=k.source_id
       WHERE sm.article_id=? AND sm.requested_at=? AND sm.status='running' AND sm.lease_until=?
         AND sm.auto_content_hash=a.content_hash AND sm.auto_generation=s.ai_generation
         AND ${AUTO_ELIGIBLE_SQL}`,
      )
        .bind(articleId, request.requestedAt, leaseUntil, now)
        .first());
    if (!(await stillEligible())) {
      await fail("AUTO_SUMMARY_CANCELLED", 0);
      return;
    }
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

    if (!(await stillEligible())) {
      await fail("AUTO_SUMMARY_CANCELLED", 0);
      return;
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

    // Without usage the cost is unknown; keep the worst-case reservation rather than count zero.
    const neurons =
      result.usage.promptTokens === null && result.usage.completionTokens === null
        ? SUMMARY_NEURON_RESERVATION
        : neuronsFor(result.usage);
    billed = neurons;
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
    await fail("UNEXPECTED", billed);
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

/**
 * Gives up on summaries whose consumer stopped, so the reader can request them again.
 * A queued summary never reached the AI, so its reservation goes back to its day;
 * a running one may have been billed, so its reservation stays.
 */
export function expireSummaryLeases(db: D1Database, now: number): D1PreparedStatement {
  // The queued-to-TIMEOUT refund is done by the article_summaries_refund_lost trigger,
  // which keeps the hourly tick within D1's per-invocation query limit.
  return db
    .prepare(
      `UPDATE article_summaries SET status = 'failed', error_code = 'TIMEOUT', lease_until = NULL, completed_at = ?
       WHERE (status = 'running' AND lease_until <= ?) OR (status = 'queued' AND requested_at <= ?)`,
    )
    .bind(now, now, now - SUMMARY_QUEUED_TIMEOUT_SECONDS);
}

function log(outcome: "success" | "failed", errorCode?: string): void {
  const entry = { event: "summary_result", outcome, ...(errorCode ? { errorCode } : {}) };
  if (outcome === "success") console.log(entry);
  else console.error(entry);
}
