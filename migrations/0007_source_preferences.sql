ALTER TABLE sources ADD COLUMN recommendation_mode TEXT NOT NULL DEFAULT 'normal'
  CHECK (recommendation_mode IN ('normal', 'priority', 'selective'));
ALTER TABLE sources ADD COLUMN auto_summary TEXT NOT NULL DEFAULT 'off'
  CHECK (auto_summary IN ('off', 'all', 'recommended'));
