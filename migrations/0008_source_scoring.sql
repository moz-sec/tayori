-- Drain pre-migration jobs first: they have no record of the interests at collection.
DROP TRIGGER sources_ai_generation;
ALTER TABLE sources RENAME COLUMN auto_summary TO previous_auto_summary;
ALTER TABLE sources ADD COLUMN scoring_enabled INTEGER NOT NULL DEFAULT 1 CHECK (scoring_enabled IN (0,1));
ALTER TABLE sources ADD COLUMN auto_summary TEXT NOT NULL DEFAULT 'recommended'
  CONSTRAINT INVALID_AUTO_SUMMARY CHECK (
    auto_summary IN ('off','all') OR (scoring_enabled = 1 AND auto_summary = 'recommended')
  );
UPDATE sources SET auto_summary = previous_auto_summary;
ALTER TABLE sources DROP COLUMN previous_auto_summary;
ALTER TABLE sources DROP COLUMN recommendation_mode;

CREATE TRIGGER sources_ai_generation AFTER UPDATE OF normalized_url, status, scoring_enabled, auto_summary ON sources
WHEN OLD.normalized_url IS NOT NEW.normalized_url OR OLD.status IS NOT NEW.status
  OR OLD.scoring_enabled IS NOT NEW.scoring_enabled OR OLD.auto_summary IS NOT NEW.auto_summary
BEGIN
  UPDATE sources SET ai_generation = OLD.ai_generation + 1 WHERE id = NEW.id;
END;

-- Treat existing scores as belonging to the interests at cutover.
ALTER TABLE articles ADD COLUMN score_revision INTEGER NOT NULL DEFAULT 0;
UPDATE articles SET score_revision = COALESCE((SELECT value FROM app_state WHERE key='interests_revision'),0)
  WHERE clef_score IS NOT NULL;
ALTER TABLE recommendation_jobs ADD COLUMN interests_revision INTEGER;
ALTER TABLE article_summaries ADD COLUMN auto_generation INTEGER;
