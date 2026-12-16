-- Preserve preferences in environments where 0007 has already run.
ALTER TABLE sources RENAME COLUMN recommendation_mode TO previous_recommendation_mode;
ALTER TABLE sources ADD COLUMN recommendation_mode TEXT NOT NULL DEFAULT 'all'
  CHECK (recommendation_mode IN ('all', 'clef'));
UPDATE sources SET recommendation_mode = 'clef' WHERE previous_recommendation_mode = 'selective';
ALTER TABLE sources DROP COLUMN previous_recommendation_mode;

ALTER TABLE articles ADD COLUMN recommendation TEXT
  CHECK (recommendation IN ('selected', 'rejected', 'failed'));

-- Display names and folder moves do not invalidate AI work.
ALTER TABLE sources ADD COLUMN ai_generation INTEGER NOT NULL DEFAULT 1;
CREATE TRIGGER sources_ai_generation AFTER UPDATE OF normalized_url, status, recommendation_mode, auto_summary ON sources
WHEN OLD.normalized_url IS NOT NEW.normalized_url OR OLD.status IS NOT NEW.status
  OR OLD.recommendation_mode IS NOT NEW.recommendation_mode OR OLD.auto_summary IS NOT NEW.auto_summary
BEGIN
  UPDATE sources SET ai_generation = OLD.ai_generation + 1 WHERE id = NEW.id;
END;

CREATE TABLE recommendation_jobs (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  ai_generation INTEGER NOT NULL,
  article_ids TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('pending','running','summary')),
  owner TEXT,
  reserved_day TEXT,
  lease_until INTEGER NOT NULL,
  dispatch_after INTEGER NOT NULL
);
CREATE INDEX recommendation_jobs_due ON recommendation_jobs(dispatch_after);
