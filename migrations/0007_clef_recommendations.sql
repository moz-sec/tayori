ALTER TABLE sources ADD COLUMN recommendation_mode TEXT NOT NULL DEFAULT 'all'
  CHECK (recommendation_mode IN ('all', 'clef'));
ALTER TABLE sources ADD COLUMN auto_summary TEXT NOT NULL DEFAULT 'off'
  CONSTRAINT INVALID_AUTO_SUMMARY CHECK (
    auto_summary = 'off' OR (recommendation_mode = 'clef' AND auto_summary = 'recommended')
  );
ALTER TABLE sources ADD COLUMN ai_generation INTEGER NOT NULL DEFAULT 1;

-- Display names and folder moves do not invalidate AI work.
CREATE TRIGGER sources_ai_generation AFTER UPDATE OF normalized_url, status, recommendation_mode, auto_summary ON sources
WHEN OLD.normalized_url IS NOT NEW.normalized_url OR OLD.status IS NOT NEW.status
  OR OLD.recommendation_mode IS NOT NEW.recommendation_mode OR OLD.auto_summary IS NOT NEW.auto_summary
BEGIN
  UPDATE sources SET ai_generation = OLD.ai_generation + 1 WHERE id = NEW.id;
END;

ALTER TABLE articles ADD COLUMN recommendation TEXT
  CHECK (recommendation IN ('selected', 'rejected', 'failed'));
ALTER TABLE articles ADD COLUMN clef_score REAL CHECK (clef_score BETWEEN 0 AND 1);

-- Manual requests leave this NULL. An automatic request belongs to the selected version.
ALTER TABLE article_summaries ADD COLUMN auto_content_hash TEXT;

CREATE TRIGGER articles_clear_clef_on_edit AFTER UPDATE OF content_hash ON articles
WHEN NEW.content_hash IS NOT OLD.content_hash AND OLD.recommendation IS NOT NULL
BEGIN
  UPDATE articles SET recommendation = NULL, clef_score = NULL WHERE id = NEW.id;
END;

-- A stop followed by a restart with the same text must invalidate an in-flight decision.
CREATE TRIGGER interests_revision AFTER UPDATE OF value ON app_state
WHEN NEW.key = 'interests' AND NEW.value IS NOT OLD.value
BEGIN
  INSERT INTO app_state(key,value) VALUES ('interests_revision','1')
  ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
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
