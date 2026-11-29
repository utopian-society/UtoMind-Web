use super::review::{Rating, schedule_review};
use crate::http::Envelope;
use fsrs::MemoryState;
use serde::{Deserialize, Serialize};
use worker::wasm_bindgen::JsValue;
use worker::{D1Database, D1Result, Error, Result};

pub(super) struct CardStore(D1Database);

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

    pub async fn list(&self) -> Result<Vec<StoredCard>> {
        let result = self
            .0
            .prepare(
                "SELECT id, due_at, last_reviewed_at, schedule_version, content_version, envelope
                 FROM cards ORDER BY rowid DESC",
            )
            .all()
            .await?;
        read_cards(&result)
    }

    pub async fn due(&self, now: u64) -> Result<(Vec<StoredCard>, Option<u64>)> {
        let results = self
            .0
            .batch(vec![
                self.0
                    .prepare(
                        "SELECT id, due_at, last_reviewed_at, schedule_version, content_version, envelope
                         FROM cards WHERE due_at <= ?1 ORDER BY due_at, id",
                    )
                    .bind(&[(now as f64).into()])?,
                self.0
                    .prepare("SELECT due_at FROM cards WHERE due_at > ?1 ORDER BY due_at LIMIT 1")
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
        envelope: &Envelope,
        notebook_generation: u64,
        now: u64,
    ) -> Result<Option<CardSchedule>> {
        let envelope = serde_json::to_string(envelope)
            .map_err(|_| Error::RustError("Could not serialize envelope".into()))?;
        // Keep the generation check and insertion in the same statement. No source ID is bound.
        self.0
            .prepare(
                "INSERT INTO cards (id, envelope, due_at)
                 SELECT ?1, ?2, ?3 FROM notebook_clock WHERE singleton = 1 AND generation = ?4
                 ON CONFLICT(id) DO NOTHING
                 RETURNING id, due_at, last_reviewed_at, schedule_version",
            )
            .bind(&[
                id.into(),
                envelope.into(),
                (now as f64).into(),
                (notebook_generation as f64).into(),
            ])?
            .first(None)
            .await
    }

    pub async fn review(
        &self,
        id: &str,
        schedule_version: u64,
        reviewed_at: u64,
        rating: Rating,
    ) -> Result<Option<CardSchedule>> {
        let [card_id, version, review_time]: [JsValue; 3] = [
            id.into(),
            (schedule_version as f64).into(),
            (reviewed_at as f64).into(),
        ];
        let current: Option<ReviewRow> = self
            .0
            .prepare(
                "SELECT last_reviewed_at, fsrs_stability, fsrs_difficulty, fsrs_stability_fast
                 FROM cards WHERE id = ?1 AND schedule_version = ?2 AND due_at <= ?3",
            )
            .bind(&[card_id.clone(), version.clone(), review_time.clone()])?
            .first(None)
            .await?;
        let Some(current) = current else {
            return Ok(None);
        };
        let next = schedule_review(current.previous()?, reviewed_at, rating)
            .map_err(|_| Error::RustError("Could not schedule review".into()))?;

        // A competing review or reset can advance the version after the SELECT.
        self.0
            .prepare(
                "UPDATE cards SET due_at = ?4, last_reviewed_at = ?3, schedule_version = schedule_version + 1,
                     fsrs_stability = ?5, fsrs_difficulty = ?6, fsrs_stability_fast = ?7
                 WHERE id = ?1 AND schedule_version = ?2 AND due_at <= ?3
                 RETURNING id, due_at, last_reviewed_at, schedule_version",
            )
            .bind(&[
                card_id,
                version,
                review_time,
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
        envelope: &Envelope,
        base_version: u64,
        notebook_generation: Option<u64>,
        reset_schedule_version: Option<u64>,
        now: u64,
    ) -> Result<Option<CardMetadata>> {
        let envelope = serde_json::to_string(envelope)
            .map_err(|_| Error::RustError("Could not serialize envelope".into()))?;
        // AI adoption must check the notebook clock in the same write as the card versions.
        let generation = notebook_generation.map_or(JsValue::NULL, |value| (value as f64).into());
        let statement = if let Some(schedule_version) = reset_schedule_version {
            self.0
                .prepare(
                    "UPDATE cards SET envelope = ?2, content_version = content_version + 1,
                         schedule_version = schedule_version + 1, due_at = ?5, last_reviewed_at = NULL,
                         fsrs_stability = NULL, fsrs_difficulty = NULL, fsrs_stability_fast = NULL
                     WHERE id = ?1 AND content_version = ?3 AND schedule_version = ?4
                       AND (?6 IS NULL OR EXISTS (SELECT 1 FROM notebook_clock WHERE singleton = 1 AND generation = ?6))
                     RETURNING id, due_at, last_reviewed_at, schedule_version, content_version",
                )
                .bind(&[
                    id.into(),
                    envelope.into(),
                    (base_version as f64).into(),
                    (schedule_version as f64).into(),
                    (now as f64).into(),
                    generation,
                ])?
        } else {
            self.0
                .prepare(
                    "UPDATE cards SET envelope = ?2, content_version = content_version + 1
                     WHERE id = ?1 AND content_version = ?3
                       AND (?4 IS NULL OR EXISTS (SELECT 1 FROM notebook_clock WHERE singleton = 1 AND generation = ?4))
                     RETURNING id, due_at, last_reviewed_at, schedule_version, content_version",
                )
                .bind(&[
                    id.into(),
                    envelope.into(),
                    (base_version as f64).into(),
                    generation,
                ])?
        };
        statement.first(None).await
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
