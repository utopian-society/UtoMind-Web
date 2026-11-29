CREATE TABLE notebook_clock (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    generation INTEGER NOT NULL CHECK (generation BETWEEN 0 AND 9007199254740991)
) STRICT;

INSERT INTO notebook_clock (singleton, generation) VALUES (1, 0);

CREATE TRIGGER notebook_clock_insert AFTER INSERT ON notes BEGIN
    UPDATE notebook_clock SET generation = generation + 1 WHERE singleton = 1;
END;

CREATE TRIGGER notebook_clock_update AFTER UPDATE ON notes BEGIN
    UPDATE notebook_clock SET generation = generation + 1 WHERE singleton = 1;
END;

CREATE TRIGGER notebook_clock_delete AFTER DELETE ON notes BEGIN
    UPDATE notebook_clock SET generation = generation + 1 WHERE singleton = 1;
END;

CREATE TABLE cards (
    id TEXT PRIMARY KEY NOT NULL,
    envelope TEXT NOT NULL CHECK (json_valid(envelope)),
    due_at INTEGER NOT NULL CHECK (due_at >= 0),
    last_reviewed_at INTEGER CHECK (last_reviewed_at >= 0)
) STRICT;
