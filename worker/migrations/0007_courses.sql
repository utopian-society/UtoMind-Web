CREATE TABLE courses (
    id TEXT PRIMARY KEY NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'graduated')),
    version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    envelope TEXT NOT NULL CHECK (json_valid(envelope))
) STRICT;

-- Only records created before this migration lack an assignment. The Worker
-- requires a course for new writes; the owner assigns legacy rows after unlock.
ALTER TABLE notes ADD COLUMN course_id TEXT REFERENCES courses(id);
ALTER TABLE cards ADD COLUMN course_id TEXT REFERENCES courses(id);

CREATE INDEX notes_course ON notes(course_id);
CREATE INDEX cards_course ON cards(course_id);
