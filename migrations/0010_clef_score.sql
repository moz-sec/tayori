ALTER TABLE articles ADD COLUMN clef_score REAL CHECK (clef_score BETWEEN 0 AND 1);
