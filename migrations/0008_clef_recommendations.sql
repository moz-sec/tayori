-- Preserve preferences in environments where 0007 has already run.
ALTER TABLE sources RENAME COLUMN recommendation_mode TO previous_recommendation_mode;
ALTER TABLE sources ADD COLUMN recommendation_mode TEXT NOT NULL DEFAULT 'all'
  CHECK (recommendation_mode IN ('all', 'clef'));
UPDATE sources SET recommendation_mode = 'clef' WHERE previous_recommendation_mode = 'selective';
ALTER TABLE sources DROP COLUMN previous_recommendation_mode;

ALTER TABLE articles ADD COLUMN recommendation TEXT
  CHECK (recommendation IN ('processing', 'selected', 'rejected', 'failed'));
