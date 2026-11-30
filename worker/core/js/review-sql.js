const CARD_FIELDS = `
    'id', cards.id, 'dueAt', cards.due_at, 'lastReviewedAt', cards.last_reviewed_at,
    'scheduleVersion', cards.schedule_version, 'contentVersion', cards.content_version,
    'courseId', cards.course_id`;
const COURSE_FIELDS = `'courseStatus', courses.status, 'courseVersion', courses.version`;

export const STORED_CARD_JSON = `json_object(${CARD_FIELDS}, 'envelope', json(cards.envelope), ${COURSE_FIELDS})`;

const CARD_GUARD = `cards.id = ?1 AND cards.content_version = ?2
    AND cards.schedule_version = ?3 AND cards.due_at <= ?4`;
const COURSE_GUARD = `courses.id = cards.course_id AND courses.status = 'active' AND courses.version = ?5`;
export const REVIEW_GUARD = `${CARD_GUARD} AND EXISTS (SELECT 1 FROM courses WHERE ${COURSE_GUARD})`;

// Use the active-only queue's primary key. Probe one extra key to detect another batch.
export const DUE_REVIEW_KEYS = `WITH opened AS MATERIALIZED (
    SELECT id FROM cards WHERE ${REVIEW_GUARD}
), due AS MATERIALIZED (
    SELECT card_id, due_at FROM review_queue
    WHERE due_at <= ?4 AND card_id IS NOT (SELECT id FROM opened)
    ORDER BY due_at, card_id LIMIT (?6 + 1)
)`;

export const DUE_REVIEW_METADATA = `${DUE_REVIEW_KEYS}
SELECT json_object(
    'cards', json((SELECT json_group_array(json(card_json)) FROM (
        SELECT json_object(${CARD_FIELDS}, ${COURSE_FIELDS}, 'memory', json(CASE WHEN cards.last_reviewed_at IS NOT NULL THEN json_object(
            'stability', cards.fsrs_stability, 'difficulty', cards.fsrs_difficulty, 'stabilityFast', cards.fsrs_stability_fast
        ) END)) AS card_json
        FROM (SELECT card_id, due_at FROM due ORDER BY due_at, card_id LIMIT ?6) AS batch
        CROSS JOIN cards ON cards.id = batch.card_id
        CROSS JOIN courses ON courses.id = cards.course_id
        ORDER BY batch.due_at, batch.card_id
    ))),
    'serverNow', ?4,
    'nextDueAt', (SELECT due_at FROM review_queue WHERE due_at > ?4 ORDER BY due_at LIMIT 1),
    'hasMore', json(CASE WHEN (SELECT count(*) FROM due) > ?6 THEN 'true' ELSE 'false' END),
    'keepCurrent', json(CASE WHEN EXISTS (SELECT 1 FROM opened) THEN 'true' ELSE 'false' END)
) AS batch_json`;

export const OPEN_REVIEW_CARD = `SELECT ${STORED_CARD_JSON} AS card_json
    FROM cards CROSS JOIN courses ON ${COURSE_GUARD} WHERE ${CARD_GUARD}`;

function reviewUpdate(guard) {
  return `UPDATE cards SET due_at = ?6, last_reviewed_at = ?4, schedule_version = schedule_version + 1,
      fsrs_stability = ?7, fsrs_difficulty = ?8, fsrs_stability_fast = ?9
    WHERE ${guard}
    RETURNING id, due_at, last_reviewed_at, schedule_version`;
}

export const LEGACY_REVIEW_UPDATE = reviewUpdate(REVIEW_GUARD);
export const BROWSER_REVIEW_UPDATE = reviewUpdate(
  `${REVIEW_GUARD} AND (last_reviewed_at IS NULL OR last_reviewed_at < ?4)`,
);
