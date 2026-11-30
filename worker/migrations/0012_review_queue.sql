-- A narrow, ordered projection of the schedules in active courses. Looking up
-- either the next batch or the next future due time never walks graduated cards.
CREATE TABLE review_queue (
    due_at INTEGER NOT NULL,
    card_id TEXT NOT NULL,
    course_id TEXT NOT NULL,
    PRIMARY KEY (due_at, card_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX review_queue_course ON review_queue(course_id);

INSERT INTO review_queue (due_at, card_id, course_id)
SELECT cards.due_at, cards.id, cards.course_id
FROM cards JOIN courses ON courses.id = cards.course_id
WHERE courses.status = 'active';

-- Unassigned legacy cards enter the queue when the owner assigns them to a course.
CREATE TRIGGER review_queue_add AFTER INSERT ON cards BEGIN
    INSERT INTO review_queue (due_at, card_id, course_id)
    SELECT NEW.due_at, NEW.id, id FROM courses WHERE id = NEW.course_id AND status = 'active';
END;

CREATE TRIGGER review_queue_reassign AFTER UPDATE OF course_id ON cards
WHEN OLD.course_id IS NOT NEW.course_id BEGIN
    DELETE FROM review_queue WHERE due_at = OLD.due_at AND card_id = OLD.id;
    INSERT INTO review_queue (due_at, card_id, course_id)
    SELECT NEW.due_at, NEW.id, id FROM courses WHERE id = NEW.course_id AND status = 'active';
END;

CREATE TRIGGER review_queue_reschedule AFTER UPDATE OF due_at ON cards
WHEN OLD.due_at <> NEW.due_at AND OLD.course_id IS NEW.course_id BEGIN
    UPDATE review_queue SET due_at = NEW.due_at WHERE due_at = OLD.due_at AND card_id = OLD.id;
END;

-- The existing delete-course transaction deletes its cards; this trigger also
-- removes their queue entries in that transaction.
CREATE TRIGGER review_queue_remove AFTER DELETE ON cards BEGIN
    DELETE FROM review_queue WHERE due_at = OLD.due_at AND card_id = OLD.id;
END;

CREATE TRIGGER review_queue_course_status AFTER UPDATE OF status ON courses
WHEN OLD.status <> NEW.status BEGIN
    DELETE FROM review_queue WHERE course_id = NEW.id AND NEW.status = 'graduated';
    INSERT INTO review_queue (due_at, card_id, course_id)
    SELECT due_at, id, course_id FROM cards WHERE course_id = NEW.id AND NEW.status = 'active';
END;
