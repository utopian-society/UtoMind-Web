use super::review::schedule_review;
use super::{Acceptance, CardEdit, ReviewSubmission};
use crate::courses::CourseMembership;
use crate::http::Envelope;
use fsrs::MemoryState;
use serde::{Deserialize, Serialize};
use worker::wasm_bindgen::JsValue;
use worker::{D1Database, D1Result, Error, Result};

pub(super) struct CardStore(D1Database);

const STORED_CARDS: &str =
    "SELECT cards.id, due_at, last_reviewed_at, schedule_version, content_version,
    course_id, cards.envelope, courses.status AS course_status, courses.version AS course_version
    FROM cards JOIN courses ON courses.id = cards.course_id";
const REVIEW_GUARD: &str = "id = ?1 AND content_version = ?2 AND schedule_version = ?3 AND due_at <= ?4
    AND EXISTS (SELECT 1 FROM courses WHERE id = cards.course_id AND status = 'active' AND version = ?5)";

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub(super) struct CardSchedule {
    id: String,
    due_at: u64,
    last_reviewed_at: Option<u64>,
    schedule_version: u64,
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
    #[serde(flatten)]
    metadata: CardMetadata,
    envelope: String,
}

#[derive(Serialize)]
pub(super) struct StoredCard {
    #[serde(flatten)]
    metadata: CardMetadata,
    envelope: Envelope,
}

#[derive(Deserialize)]
struct UpcomingCard {
    due_at: u64,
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

fn read_cards(result: &D1Result) -> Result<Vec<StoredCard>> {
    result
        .results::<CardRow>()?
        .into_iter()
        .map(|row| {
            let envelope = serde_json::from_str(&row.envelope)
                .map_err(|_| Error::RustError("Invalid stored card envelope".into()))?;
            Ok(StoredCard {
                metadata: row.metadata,
                envelope,
            })
        })
        .collect()
}

impl CardStore {
    pub fn new(database: D1Database) -> Self {
        Self(database)
    }

    pub async fn list(&self, course_id: Option<&str>) -> Result<Vec<StoredCard>> {
        let statement = if let Some(course_id) = course_id {
            self.0
                .prepare(format!(
                    "{STORED_CARDS} WHERE course_id = ?1 ORDER BY cards.rowid DESC"
                ))
                .bind(&[course_id.into()])?
        } else {
            self.0
                .prepare(format!("{STORED_CARDS} ORDER BY cards.rowid DESC"))
        };
        let result = statement.all().await?;
        read_cards(&result)
    }

    pub async fn due(&self, now: u64) -> Result<(Vec<StoredCard>, Option<u64>)> {
        let results = self
            .0
            .batch(vec![
                self.0
                    .prepare(format!(
                        "{STORED_CARDS} WHERE due_at <= ?1 AND courses.status = 'active' ORDER BY due_at, cards.id",
                    ))
                    .bind(&[(now as f64).into()])?,
                self.0
                    .prepare("SELECT due_at FROM cards JOIN courses ON courses.id = cards.course_id
                              WHERE due_at > ?1 AND courses.status = 'active' ORDER BY due_at LIMIT 1")
                    .bind(&[(now as f64).into()])?,
            ])
            .await?;
        let [due, upcoming] = results.as_slice() else {
            return Err(Error::RustError("Could not read due cards".into()));
        };
        let next_due_at = upcoming
            .results::<UpcomingCard>()?
            .first()
            .map(|row| row.due_at);
        Ok((read_cards(due)?, next_due_at))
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
