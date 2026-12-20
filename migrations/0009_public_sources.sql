ALTER TABLE sources ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1));
ALTER TABLE sources ADD COLUMN url_changed_at INTEGER NOT NULL DEFAULT 0;

-- An edited subscription retains the previous feed's articles in the private reader.
CREATE TRIGGER sources_reset_visibility AFTER UPDATE OF normalized_url ON sources
WHEN NEW.normalized_url IS NOT OLD.normalized_url
BEGIN
  UPDATE sources SET is_public = 0, url_changed_at = unixepoch() WHERE id = NEW.id;
END;

CREATE INDEX sources_public_folder ON sources(folder_id) WHERE is_public = 1 AND status = 'active';
CREATE INDEX item_keys_by_source_seen ON item_keys(source_id, first_seen_at);

-- Older app versions archive sources without knowing about is_public.
CREATE TRIGGER sources_revoke_on_archive AFTER UPDATE OF status ON sources
WHEN NEW.status = 'archived' AND NEW.is_public = 1
BEGIN
  UPDATE sources SET is_public = 0 WHERE id = NEW.id;
END;
