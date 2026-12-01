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
