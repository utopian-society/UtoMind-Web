-- The confirmation tracks membership separately from the course name and status.
-- Existing courses begin at zero, with their current members already in scope.
ALTER TABLE courses ADD COLUMN membership_version INTEGER NOT NULL DEFAULT 0
    CHECK (membership_version BETWEEN 0 AND 9007199254740991);

CREATE TRIGGER course_note_added AFTER INSERT ON notes BEGIN
    UPDATE courses SET membership_version = membership_version + 1 WHERE id = NEW.course_id;
END;

CREATE TRIGGER course_note_removed AFTER DELETE ON notes BEGIN
    UPDATE courses SET membership_version = membership_version + 1 WHERE id = OLD.course_id;
END;

CREATE TRIGGER course_note_reassigned AFTER UPDATE OF course_id ON notes
WHEN OLD.course_id IS NOT NEW.course_id BEGIN
    UPDATE courses SET membership_version = membership_version + 1 WHERE id IN (OLD.course_id, NEW.course_id);
END;

CREATE TRIGGER course_card_added AFTER INSERT ON cards BEGIN
    UPDATE courses SET membership_version = membership_version + 1 WHERE id = NEW.course_id;
END;

CREATE TRIGGER course_card_removed AFTER DELETE ON cards BEGIN
    UPDATE courses SET membership_version = membership_version + 1 WHERE id = OLD.course_id;
END;

CREATE TRIGGER course_card_reassigned AFTER UPDATE OF course_id ON cards
WHEN OLD.course_id IS NOT NEW.course_id BEGIN
    UPDATE courses SET membership_version = membership_version + 1 WHERE id IN (OLD.course_id, NEW.course_id);
END;

CREATE TABLE deleted_course_ids (id TEXT PRIMARY KEY NOT NULL) STRICT;
CREATE TABLE deleted_card_ids (id TEXT PRIMARY KEY NOT NULL) STRICT;

-- Apply the entire removal as part of the guarded DELETE statement. Deleting notes
-- also removes their search indexes, advances the notebook clock and reserves IDs.
-- Card rows include all FSRS state. Keep only their IDs so a stale review or edit
-- cannot address a new card reusing a deleted ID.
CREATE TRIGGER remove_course_content AFTER DELETE ON courses BEGIN
    INSERT INTO deleted_course_ids (id) VALUES (OLD.id);
    DELETE FROM notes WHERE course_id = OLD.id;
    INSERT INTO deleted_card_ids (id) SELECT id FROM cards WHERE course_id = OLD.id;
    DELETE FROM cards WHERE course_id = OLD.id;
END;
