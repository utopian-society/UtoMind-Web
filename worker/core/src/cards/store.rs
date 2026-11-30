use super::review::schedule_review;
use super::{Acceptance, CardEdit, OpenReview, ReviewSubmission};
use crate::courses::CourseMembership;
use fsrs::MemoryState;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use worker::js_sys::{Array, JsString};
use worker::wasm_bindgen::{JsCast, JsValue};
use worker::{D1Database, D1Result, Error, Result};

pub(super) struct CardStore(D1Database);

// D1 can assemble each validated ciphertext envelope with its public metadata.
const CARD_JSON: &str = "json_object(
    'id', cards.id, 'dueAt', cards.due_at, 'lastReviewedAt', cards.last_reviewed_at,
    'scheduleVersion', cards.schedule_version, 'contentVersion', cards.content_version,
    'courseId', cards.course_id, 'envelope', json(cards.envelope),
    'courseStatus', courses.status, 'courseVersion', courses.version
)";
const REVIEW_BATCH_SIZE: u32 = 3;
// Reserve 512 bytes for the response fields and for each card's metadata.
const REVIEW_BATCH_BYTES: u32 = 384 * 1024;
const REVIEW_ENVELOPE_BUDGET: u32 = REVIEW_BATCH_BYTES - 512 * (REVIEW_BATCH_SIZE + 1);
const _: () = assert!(REVIEW_ENVELOPE_BUDGET as usize >= super::MAX_CARD_ACCEPT_BYTES);
const REVIEW_GUARD: &str = "id = ?1 AND content_version = ?2 AND schedule_version = ?3 AND due_at <= ?4
    AND EXISTS (SELECT 1 FROM courses WHERE id = cards.course_id AND status = 'active' AND version = ?5)";

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub(super) struct CardSchedule {
    id: String,
    due_at: u64,
    last_reviewed_at: Option<u64>,
    pub(super) schedule_version: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub(super) struct CardMetadata {
    #[serde(flatten)]
    schedule: CardSchedule,
    content_version: u64,
    course_id: String,
    #[serde(flatten)]
    course: CourseMembership,
}

#[derive(Deserialize)]
struct CardRow {
    card_json: String,
}

#[derive(Deserialize)]
struct ReviewRow {
    last_reviewed_at: Option<u64>,
    fsrs_stability: Option<f32>,
    fsrs_difficulty: Option<f32>,
    fsrs_stability_fast: Option<f32>,
}

impl ReviewRow {
    fn previous(self) -> Result<Option<(MemoryState, u64)>> {
        match (
            self.last_reviewed_at,
            self.fsrs_stability,
            self.fsrs_difficulty,
            self.fsrs_stability_fast,
        ) {
            (None, None, None, None) => Ok(None),
            (Some(reviewed_at), Some(stability), Some(difficulty), Some(stability_fast)) => {
                Ok(Some((
                    MemoryState {
                        stability,
                        difficulty,
                        stability_fast,
                    },
                    reviewed_at,
                )))
            }
            _ => Err(Error::RustError("Incomplete stored review state".into())),
        }
    }
}

fn read_cards(result: &D1Result) -> Result<Vec<Box<RawValue>>> {
    result
        .results::<CardRow>()?
        .into_iter()
        .map(|row| RawValue::from_string(row.card_json).map_err(Into::into))
        .collect()
}

impl CardStore {
    pub fn new(database: D1Database) -> Self {
        Self(database)
    }

    pub async fn list(&self, course_id: Option<&str>) -> Result<Vec<Box<RawValue>>> {
        // Keep one JSON value per row for the unbounded card library.
        let stored_cards = format!(
            "SELECT {CARD_JSON} AS card_json FROM cards JOIN courses ON courses.id = cards.course_id"
        );
        let statement = if let Some(course_id) = course_id {
            self.0
                .prepare(format!(
                    "{stored_cards} WHERE course_id = ?1 ORDER BY cards.rowid DESC"
                ))
                .bind(&[course_id.into()])?
        } else {
            self.0
                .prepare(format!("{stored_cards} ORDER BY cards.rowid DESC"))
        };
        let result = statement.all().await?;
        read_cards(&result)
    }

    pub async fn due(&self, now: u64, opened: &OpenReview) -> Result<JsString> {
        // If the open card still matches all review versions, only its metadata
        // is needed. Probe one extra key for hasMore, then measure the candidate
        // envelopes without decoding their contents. D1 assembles the JSON once.
        let rows = self.0
            .prepare(format!(
                "WITH opened AS MATERIALIZED (
                    SELECT id FROM cards WHERE {REVIEW_GUARD}
                ), due AS MATERIALIZED (
                    SELECT card_id, due_at FROM review_queue
                    WHERE due_at <= ?4 AND card_id IS NOT (SELECT id FROM opened)
                    ORDER BY due_at, card_id LIMIT (?6 + 1)
                ), batch AS MATERIALIZED (
                    SELECT card_id, due_at FROM (
                        SELECT candidate.card_id, candidate.due_at, sum(octet_length(cards.envelope)) OVER (
                            ORDER BY candidate.due_at, candidate.card_id ROWS UNBOUNDED PRECEDING
                        ) AS envelope_bytes
                        FROM (SELECT * FROM due ORDER BY due_at, card_id LIMIT ?6) AS candidate
                        CROSS JOIN cards ON cards.id = candidate.card_id
                    ) WHERE envelope_bytes <= ?7
                )
                SELECT json_object(
                    'cards', json((SELECT json_group_array(json(card_json)) FROM (
                        SELECT {CARD_JSON} AS card_json
                        FROM batch
                        CROSS JOIN cards ON cards.id = batch.card_id
                        CROSS JOIN courses ON courses.id = cards.course_id
                        ORDER BY batch.due_at, batch.card_id
                    ))),
                    'serverNow', ?4,
                    'nextDueAt', (SELECT due_at FROM review_queue WHERE due_at > ?4 ORDER BY due_at LIMIT 1),
                    'hasMore', json(CASE WHEN (SELECT count(*) FROM due) > (SELECT count(*) FROM batch) THEN 'true' ELSE 'false' END),
                    'keepCurrent', json(CASE WHEN EXISTS (SELECT 1 FROM opened) THEN 'true' ELSE 'false' END)
                ) AS batch_json"
            ))
            .bind(&[
                opened.id.as_str().into(),
                (opened.content_version as f64).into(),
                (opened.schedule_version as f64).into(),
                (now as f64).into(),
                (opened.course_version as f64).into(),
                REVIEW_BATCH_SIZE.into(),
                REVIEW_ENVELOPE_BUDGET.into(),
            ])?
            .raw_js_value()
            .await?;
        rows.first()
            .and_then(JsCast::dyn_ref::<Array>)
            .and_then(|row| row.get(0).dyn_into().ok())
            .ok_or_else(|| Error::RustError("Could not read due cards".into()))
    }

    pub async fn insert(
        &self,
        id: &str,
        acceptance: &Acceptance,
        now: u64,
    ) -> Result<Option<CardSchedule>> {
        let envelope = serde_json::to_string(&acceptance.envelope)
            .map_err(|_| Error::RustError("Could not serialize envelope".into()))?;
        // The browser verifies the source and its course from one notebook snapshot.
        // Bind only the notebook generation and course metadata so the source ID stays encrypted.
        self.0
            .prepare(
                "INSERT INTO cards (id, envelope, due_at, course_id)
                 SELECT ?1, ?2, ?3, courses.id FROM notebook_clock CROSS JOIN courses
                   WHERE singleton = 1 AND generation = ?4 AND courses.id = ?5 AND courses.status = 'active'
                     AND courses.version = ?6 AND NOT EXISTS (SELECT 1 FROM deleted_card_ids WHERE id = ?1)
                 ON CONFLICT(id) DO NOTHING
                 RETURNING id, due_at, last_reviewed_at, schedule_version",
            )
            .bind(&[
                id.into(),
                envelope.into(),
                (now as f64).into(),
                (acceptance.notebook_generation as f64).into(),
                acceptance.course_id.as_str().into(),
                (acceptance.course_version as f64).into(),
            ])?
            .first(None)
            .await
    }

    pub async fn review(
        &self,
        id: &str,
        submission: ReviewSubmission,
        reviewed_at: u64,
    ) -> Result<Option<CardSchedule>> {
        let guard = [
            id.into(),
            (submission.content_version as f64).into(),
            (submission.schedule_version as f64).into(),
            (reviewed_at as f64).into(),
            (submission.course_version as f64).into(),
        ];
        let current: Option<ReviewRow> = self
            .0
            .prepare(format!(
                "SELECT last_reviewed_at, fsrs_stability, fsrs_difficulty, fsrs_stability_fast
                  FROM cards WHERE {REVIEW_GUARD}",
            ))
            .bind(&guard)?
            .first(None)
            .await?;
        let Some(current) = current else {
            return Ok(None);
        };
        let next = schedule_review(current.previous()?, reviewed_at, submission.rating)
            .map_err(|_| Error::RustError("Could not schedule review".into()))?;

        // Recheck all versions and course eligibility in the same statement as the FSRS write.
        let [
            card_id,
            content_version,
            schedule_version,
            review_time,
            course_version,
        ] = guard;
        self.0
            .prepare(format!(
                "UPDATE cards SET due_at = ?6, last_reviewed_at = ?4, schedule_version = schedule_version + 1,
                     fsrs_stability = ?7, fsrs_difficulty = ?8, fsrs_stability_fast = ?9
                  WHERE {REVIEW_GUARD}
                 RETURNING id, due_at, last_reviewed_at, schedule_version",
            ))
            .bind(&[
                card_id,
                content_version,
                schedule_version,
                review_time,
                course_version,
                (next.due_at as f64).into(),
                f64::from(next.memory.stability).into(),
                f64::from(next.memory.difficulty).into(),
                f64::from(next.memory.stability_fast).into(),
            ])?
            .first(None)
            .await
    }

    pub async fn update(
        &self,
        id: &str,
        edit: &CardEdit,
        now: u64,
    ) -> Result<Option<CardMetadata>> {
        let envelope = serde_json::to_string(&edit.envelope)
            .map_err(|_| Error::RustError("Could not serialize envelope".into()))?;
        // AI adoption must check the notebook clock in the same write as the card versions.
        // A null reset version preserves the current schedule, including a concurrent review.
        self.0
            .prepare(
                "UPDATE cards SET envelope = ?2, content_version = content_version + 1,
                     schedule_version = schedule_version + (?4 IS NOT NULL),
                     due_at = CASE WHEN ?4 IS NULL THEN due_at ELSE ?5 END,
                     last_reviewed_at = CASE WHEN ?4 IS NULL THEN last_reviewed_at END,
                     fsrs_stability = CASE WHEN ?4 IS NULL THEN fsrs_stability END,
                     fsrs_difficulty = CASE WHEN ?4 IS NULL THEN fsrs_difficulty END,
                     fsrs_stability_fast = CASE WHEN ?4 IS NULL THEN fsrs_stability_fast END
                  WHERE id = ?1 AND content_version = ?3 AND (?4 IS NULL OR schedule_version = ?4)
                    AND (?6 IS NULL OR EXISTS (SELECT 1 FROM notebook_clock WHERE singleton = 1 AND generation = ?6))
                    AND EXISTS (SELECT 1 FROM courses WHERE id = cards.course_id AND status = 'active' AND version = ?7)
                  RETURNING id, due_at, last_reviewed_at, schedule_version, content_version, course_id,
                    ?7 AS course_version, 'active' AS course_status",
            )
            .bind(&[
                id.into(),
                envelope.into(),
                (edit.base_version as f64).into(),
                edit.reset_schedule_version.map_or(JsValue::NULL, |version| (version as f64).into()),
                (now as f64).into(),
                edit.notebook_generation.map_or(JsValue::NULL, |generation| (generation as f64).into()),
                (edit.course_version as f64).into(),
            ])?
            .first(None)
            .await
    }

    pub async fn course_matches(&self, id: &str, version: u64) -> Result<bool> {
        let present: Option<u8> = self
            .0
            .prepare(
                "SELECT 1 AS present FROM cards JOIN courses ON courses.id = cards.course_id
             WHERE cards.id = ?1 AND courses.status = 'active' AND courses.version = ?2",
            )
            .bind(&[id.into(), (version as f64).into()])?
            .first(Some("present"))
            .await?;
        Ok(present.is_some())
    }

    pub async fn notebook_generation_matches(&self, generation: u64) -> Result<bool> {
        let present: Option<u8> = self
            .0
            .prepare(
                "SELECT 1 AS present FROM notebook_clock WHERE singleton = 1 AND generation = ?1",
            )
            .bind(&[(generation as f64).into()])?
            .first(Some("present"))
            .await?;
        Ok(present.is_some())
    }

    pub async fn exists(&self, id: &str) -> Result<bool> {
        let present: Option<u8> = self
            .0
            .prepare("SELECT 1 AS present FROM cards WHERE id = ?1")
            .bind(&[id.into()])?
            .first(Some("present"))
            .await?;
        Ok(present.is_some())
    }
}
