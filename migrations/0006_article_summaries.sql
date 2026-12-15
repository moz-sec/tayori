-- AI summaries generated on request from the article's own page (Issue #87).
-- Only the summary is stored; the fetched article body is never persisted.
CREATE TABLE article_summaries (
  article_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
  summary TEXT,
  model TEXT,
  prompt_version INTEGER,
  source_kind TEXT CHECK (source_kind IN ('full', 'partial')),
  input_chars INTEGER,
  content_hash TEXT,
  error_code TEXT,
  neurons REAL,
  lease_until INTEGER,
  requested_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX article_summaries_by_status_lease ON article_summaries(status, lease_until);

-- Articles are purged by the collector; their summaries go with them.
CREATE TRIGGER article_summaries_cleanup AFTER DELETE ON articles
BEGIN
  DELETE FROM article_summaries WHERE article_id = OLD.id;
END;

ALTER TABLE daily_usage ADD COLUMN reserved_ai_neurons REAL NOT NULL DEFAULT 0;

-- A queued summary that timed out never reached Workers AI, so its reservation goes back to
-- the day it was requested on. 135 is SUMMARY_NEURON_RESERVATION in packages/shared.
-- A running summary that timed out may have been billed, so its reservation stays.
CREATE TRIGGER article_summaries_refund_lost AFTER UPDATE OF status ON article_summaries
WHEN OLD.status = 'queued' AND NEW.status = 'failed' AND NEW.error_code = 'TIMEOUT'
BEGIN
  UPDATE daily_usage SET reserved_ai_neurons = MAX(0, reserved_ai_neurons - 135)
  WHERE day_utc = strftime('%Y-%m-%d', OLD.requested_at, 'unixepoch');
END;

-- A lost queued summary requested again before the tick marks it TIMEOUT stays queued,
-- so the trigger above does not fire; return the earlier request's reservation here.
CREATE TRIGGER article_summaries_refund_rerequested AFTER UPDATE OF requested_at ON article_summaries
WHEN OLD.status = 'queued' AND NEW.status = 'queued' AND NEW.requested_at <> OLD.requested_at
BEGIN
  UPDATE daily_usage SET reserved_ai_neurons = MAX(0, reserved_ai_neurons - 135)
  WHERE day_utc = strftime('%Y-%m-%d', OLD.requested_at, 'unixepoch');
END;
