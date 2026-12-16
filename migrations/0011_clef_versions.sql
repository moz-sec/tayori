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
