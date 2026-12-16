-- Keep opt-in only for subscriptions that actually use Clef.
UPDATE sources SET auto_summary = CASE WHEN recommendation_mode = 'clef' THEN 'recommended' ELSE 'off' END
WHERE auto_summary = 'all' OR (recommendation_mode = 'all' AND auto_summary = 'recommended');

CREATE TRIGGER sources_validate_auto_summary_insert BEFORE INSERT ON sources
WHEN NEW.auto_summary <> 'off' AND (NEW.recommendation_mode <> 'clef' OR NEW.auto_summary <> 'recommended')
BEGIN
  SELECT RAISE(ABORT, 'INVALID_AUTO_SUMMARY');
END;

CREATE TRIGGER sources_validate_auto_summary_update BEFORE UPDATE OF recommendation_mode, auto_summary ON sources
WHEN NEW.auto_summary <> 'off' AND (NEW.recommendation_mode <> 'clef' OR NEW.auto_summary <> 'recommended')
BEGIN
  SELECT RAISE(ABORT, 'INVALID_AUTO_SUMMARY');
END;
