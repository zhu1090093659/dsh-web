-- Unified Ask versioning: questions carry ask_id and ask_version so clients can
-- reject stale answers with 409 QUESTION_STALE. Existing rows adopt their question
-- id as ask_id and version 1.
ALTER TABLE questions ADD COLUMN ask_id TEXT;
ALTER TABLE questions ADD COLUMN ask_version INTEGER;
UPDATE questions SET ask_id = id WHERE ask_id IS NULL;
UPDATE questions SET ask_version = 1 WHERE ask_version IS NULL;
