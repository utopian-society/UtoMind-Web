-- A review or reset advances this version; a card edit can leave it unchanged.
ALTER TABLE cards ADD COLUMN schedule_version INTEGER NOT NULL DEFAULT 0
    CHECK (schedule_version BETWEEN 0 AND 9007199254740991);

ALTER TABLE cards ADD COLUMN fsrs_stability REAL;
ALTER TABLE cards ADD COLUMN fsrs_difficulty REAL;
ALTER TABLE cards ADD COLUMN fsrs_stability_fast REAL CHECK (
    (last_reviewed_at IS NULL AND fsrs_stability IS NULL AND fsrs_difficulty IS NULL AND fsrs_stability_fast IS NULL)
    OR (last_reviewed_at IS NOT NULL AND fsrs_stability IS NOT NULL AND fsrs_difficulty IS NOT NULL AND fsrs_stability_fast IS NOT NULL)
);

CREATE INDEX cards_due ON cards(due_at, id);
