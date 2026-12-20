import {
  RECOMMENDED_SQL,
  MAX_AI_NEURONS_PER_DAY,
  MAX_QUEUE_OPERATIONS_PER_DAY,
  SUMMARY_NEURON_RESERVATION,
  SUMMARY_QUEUE_RESERVATION,
  type QueueMessage,
} from "@tayori/shared";

// Leave half the AI budget for manual requests and at least that many Queue slots.
export const AUTO_NEURONS = MAX_AI_NEURONS_PER_DAY / 2;
export const AUTO_QUEUE_OPS =
  MAX_QUEUE_OPERATIONS_PER_DAY -
  Math.ceil((MAX_AI_NEURONS_PER_DAY - AUTO_NEURONS) / SUMMARY_NEURON_RESERVATION) *
    SUMMARY_QUEUE_RESERVATION;

/** Both the reservation and the consumer must still match the source and article. */
export const AUTO_ELIGIBLE_SQL = `s.status='active' AND
  (s.auto_summary='all' OR (s.auto_summary='recommended' AND a.recommendation='selected' AND ${RECOMMENDED_SQL}))
  AND NOT EXISTS (SELECT 1 FROM app_state WHERE key='ai_paused_until' AND CAST(value AS INTEGER)>?)`;

/** Claim only new, unrequested articles. Never backfill requests skipped at the daily limit. */
export async function enqueueAutoSummaries(
  env: { DB: D1Database; JOBS: Pick<Queue<QueueMessage>, "sendBatch"> },
  recommendationJobId: string,
  now: number,
) {
  const day = new Date(now * 1000).toISOString().slice(0, 10);
  // D1 serializes this batch. changes() counts only the claims won in this transaction.
  const [claimed] = await env.DB.batch<{ article_id: string }>([
    env.DB.prepare(
      `INSERT INTO article_summaries(article_id, status, requested_at, auto_content_hash, auto_generation)
       SELECT a.id, 'queued', ?, a.content_hash, s.ai_generation FROM recommendation_jobs j
       JOIN sources s ON s.id = j.source_id AND s.ai_generation = j.ai_generation
       JOIN json_each(j.article_ids) incoming
       JOIN articles a ON a.id = incoming.value
       JOIN item_keys k ON k.id = a.id AND k.source_id = s.id
       WHERE j.id = ? AND j.stage = 'summary'
         AND a.version=1 AND a.content_hash IS NOT NULL AND (a.expires_at > ? OR a.starred=1 OR a.read_later=1)
         AND ${AUTO_ELIGIBLE_SQL}
         AND NOT EXISTS (SELECT 1 FROM article_summaries WHERE article_id = a.id)
       ORDER BY incoming.key
       LIMIT (SELECT MAX(0, CAST(MIN(
          (? - COALESCE(reserved_ai_neurons, 0)) / ?,
          (? - COALESCE(reserved_queue_ops, 0)) / ?
       ) AS INTEGER)) FROM (SELECT ? AS day) LEFT JOIN daily_usage ON day_utc = day)
       RETURNING article_id`,
    ).bind(
      now,
      recommendationJobId,
      now,
      now,
      AUTO_NEURONS,
      SUMMARY_NEURON_RESERVATION,
      AUTO_QUEUE_OPS,
      SUMMARY_QUEUE_RESERVATION,
      day,
    ),
    env.DB.prepare(
      `INSERT INTO daily_usage(day_utc, reserved_ai_neurons, reserved_queue_ops)
       SELECT ?, changes() * ?, changes() * ? WHERE changes() > 0
       ON CONFLICT(day_utc) DO UPDATE SET
         reserved_ai_neurons = reserved_ai_neurons + excluded.reserved_ai_neurons,
         reserved_queue_ops = reserved_queue_ops + excluded.reserved_queue_ops`,
    ).bind(day, SUMMARY_NEURON_RESERVATION, SUMMARY_QUEUE_RESERVATION),
    // Complete the handoff only if the reservation transaction commits (including quota skips).
    env.DB.prepare("DELETE FROM recommendation_jobs WHERE id = ? AND stage = 'summary'").bind(
      recommendationJobId,
    ),
  ]);
  if (!claimed.results.length) return;
  const messages = claimed.results.map(({ article_id }): MessageSendRequest<QueueMessage> => ({
    body: { schemaVersion: 1, type: "summarize", articleId: article_id, requestedAt: now },
  }));
  try {
    await env.JOBS.sendBatch(messages);
  } catch {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE article_summaries SET status = 'failed', error_code = 'QUEUE_SEND_FAILED', completed_at = ?
         WHERE status = 'queued' AND requested_at = ? AND article_id IN (SELECT value FROM json_each(?))`,
      ).bind(now, now, JSON.stringify(claimed.results.map((row) => row.article_id))),
      env.DB.prepare(
        `UPDATE daily_usage SET reserved_ai_neurons = MAX(0, reserved_ai_neurons - changes() * ?),
         reserved_queue_ops = MAX(0, reserved_queue_ops - changes() * ?) WHERE day_utc = ?`,
      ).bind(SUMMARY_NEURON_RESERVATION, SUMMARY_QUEUE_RESERVATION, day),
    ]);
    console.error({
      event: "auto_summary_dispatch",
      outcome: "failed",
      errorCode: "QUEUE_SEND_FAILED",
    });
  }
}
