export const DEFAULT_RETENTION_DAYS = 7;
export const MAX_FEED_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_ARTICLES_PER_FEED = 200;
export const MAX_QUEUE_OPERATIONS_PER_DAY = 8_000;

/** Workers AI model and prompt used for article summaries (Issue #87). */
export const SUMMARY_MODEL = "@cf/google/gemma-4-26b-a4b-it";
/** Bump when the summary instructions change, so older summaries are reported as stale. */
export const SUMMARY_PROMPT_VERSION = 1;
/** Article characters sent to the model; longer bodies are truncated and marked partial. */
export const MAX_INPUT_CHARS = 12_000;
/** Daily Workers AI budget, leaving 2,000 of the 10,000 free Neurons for other use. */
export const MAX_AI_NEURONS_PER_DAY = 8_000;
/** Worst-case Neurons for one summary (12,000 input + 800 output tokens at gemma rates), reserved up front. */
export const SUMMARY_NEURON_RESERVATION = 135;
/** A queued summary that no consumer picked up within this time is treated as lost. */
export const SUMMARY_QUEUED_TIMEOUT_SECONDS = 3_600;

export const SUMMARY_QUEUE_RESERVATION = 4;
export const CLEF_THRESHOLD_SQL =
  "COALESCE((SELECT CAST(value AS INTEGER) FROM app_state WHERE key='clef_threshold'), 70)";
export const MAX_INTEREST_LENGTH = 500;
export const ARTICLE_SCOPES = ["all", "recommended", "unread", "read-later", "starred"] as const;
export const AUTO_SUMMARY_MODES = ["off", "all", "recommended"] as const;
export const INTERESTS_REVISION_SQL =
  "COALESCE((SELECT CAST(value AS INTEGER) FROM app_state WHERE key='interests_revision'),0)";
/** Use aliases a (article) and s (source) for both private and public lists. */
export const CURRENT_SCORE_SQL = `CASE WHEN a.score_revision = ${INTERESTS_REVISION_SQL}
  AND EXISTS (SELECT 1 FROM app_state WHERE key='interests' AND value<>'')
  AND a.recommendation IS NOT 'failed' THEN a.clef_score END`;
export const RECOMMENDED_SQL = `s.status = 'active' AND s.scoring_enabled = 1
  AND ${CURRENT_SCORE_SQL} >= ${CLEF_THRESHOLD_SQL} / 100.0`;
export type AutoSummaryMode = (typeof AUTO_SUMMARY_MODES)[number];

export type FeedFormat = "rss" | "atom" | "unknown";

export type QueueMessage =
  | { schemaVersion: 1; type: "tick"; scheduledAt: number; cursor?: string }
  | { schemaVersion: 1; type: "fetch"; jobId: string }
  | { schemaVersion: 1; type: "recommend"; jobId: string }
  /** requestedAt is article_summaries.requested_at of the request this message belongs to. */
  | { schemaVersion: 1; type: "summarize"; articleId: string; requestedAt: number };

export interface FeedSummary {
  id: string;
  title: string;
  siteUrl: string | null;
  feedUrl: string;
  folderId: string | null;
  unreadCount: number;
}

export interface ArticleSummary {
  id: string;
  feedId: string;
  title: string;
  url: string;
  author: string | null;
  publishedAt: string | null;
  summary: string | null;
  isRead: boolean;
  isSaved: boolean;
  version: number;
}

export function normalizeFeedUrl(input: string): string {
  const url = new URL(input);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS feed URLs are supported.");
  }
  if (url.username || url.password) {
    throw new Error("Feed URLs must not contain credentials.");
  }
  if (isUnsafeHost(url.hostname)) {
    throw new Error("Local and private network addresses are not allowed.");
  }
  url.hash = "";
  return url.toString();
}

export function isUnsafeHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;

  const octets = host.split(".").map(Number);
  if (
    octets.length === 4 &&
    octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
  ) {
    const [a, b, c] = octets;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }

  if (host.includes(":")) {
    return (
      host === "::" ||
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      /^fe[89ab]/.test(host) ||
      host.startsWith("ff") ||
      host.startsWith("::ffff:")
    );
  }
  return false;
}
