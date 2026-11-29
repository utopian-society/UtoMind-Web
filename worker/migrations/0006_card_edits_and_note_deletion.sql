ALTER TABLE cards ADD COLUMN content_version INTEGER NOT NULL DEFAULT 1
    CHECK (content_version BETWEEN 1 AND 9007199254740991);

-- Reserve only the ID so a stale note editor cannot recreate a deleted source.
CREATE TABLE deleted_note_ids (id TEXT PRIMARY KEY NOT NULL) STRICT;

CREATE TRIGGER remember_deleted_note AFTER DELETE ON notes BEGIN
    INSERT INTO deleted_note_ids (id) VALUES (OLD.id);
END;
