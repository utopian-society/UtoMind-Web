use crate::http::Envelope;
use serde::{Deserialize, Serialize};
use worker::{D1Database, Date, Error, Result};

pub(super) struct CardStore(D1Database);

#[derive(Deserialize, Serialize)]
pub(super) struct CardSchedule {
    id: String,
    #[serde(rename(serialize = "dueAt"))]
    due_at: u64,
    #[serde(rename(serialize = "lastReviewedAt"))]
    last_reviewed_at: Option<u64>,
}

#[derive(Deserialize)]
struct CardRow {
    #[serde(flatten)]
    schedule: CardSchedule,
    envelope: String,
}

#[derive(Serialize)]
pub(super) struct StoredCard {
    #[serde(flatten)]
    schedule: CardSchedule,
    envelope: Envelope,
}

impl CardStore {
    pub fn new(database: D1Database) -> Self {
        Self(database)
    }

    pub async fn list(&self) -> Result<Vec<StoredCard>> {
        let rows: Vec<CardRow> = self
            .0
            .prepare("SELECT id, due_at, last_reviewed_at, envelope FROM cards ORDER BY rowid DESC")
            .all()
            .await?
            .results()?;
        rows.into_iter()
            .map(|row| {
                let envelope = serde_json::from_str(&row.envelope)
                    .map_err(|_| Error::RustError("Invalid stored card envelope".into()))?;
                Ok(StoredCard {
                    schedule: row.schedule,
                    envelope,
                })
            })
            .collect()
    }

    pub async fn insert(
        &self,
        id: &str,
        envelope: &Envelope,
        notebook_generation: u64,
    ) -> Result<Option<CardSchedule>> {
        let envelope = serde_json::to_string(envelope)
            .map_err(|_| Error::RustError("Could not serialize envelope".into()))?;
        let now = Date::now().as_millis();
        // Keep the generation check and insertion in the same statement. No source ID is bound.
        self.0
            .prepare(
                "INSERT INTO cards (id, envelope, due_at)
                 SELECT ?1, ?2, ?3 FROM notebook_clock WHERE singleton = 1 AND generation = ?4
                 ON CONFLICT(id) DO NOTHING
                 RETURNING id, due_at, last_reviewed_at",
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
