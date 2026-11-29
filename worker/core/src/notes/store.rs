use super::Envelope;
use serde::{Deserialize, Serialize};
use worker::{D1Database, Error, Result};

pub(super) struct NoteStore(D1Database);

#[derive(Deserialize, Serialize)]
pub(super) struct NoteVersion {
    pub id: String,
    pub version: u64,
}

#[derive(Serialize)]
pub(super) struct StoredNote {
    #[serde(flatten)]
    metadata: NoteVersion,
    envelope: Envelope,
    #[serde(skip)]
    pub notebook_generation: u64,
}

#[derive(Deserialize)]
struct StoredRow {
    id: String,
    version: u64,
    envelope: String,
    notebook_generation: u64,
}

impl NoteStore {
    pub fn new(database: D1Database) -> Self {
        Self(database)
    }

    pub async fn list(&self) -> Result<Vec<NoteVersion>> {
        self.0
            .prepare("SELECT id, version FROM notes ORDER BY rowid DESC")
            .all()
            .await?
            .results()
    }

    pub async fn load(&self, id: &str) -> Result<Option<StoredNote>> {
        let row: Option<StoredRow> = self
            .0
            .prepare(
                "SELECT id, version, envelope, generation AS notebook_generation
                 FROM notes CROSS JOIN notebook_clock WHERE id = ?1 AND singleton = 1",
            )
            .bind(&[id.into()])?
            .first(None)
            .await?;

        row.map(|row| {
            let envelope = serde_json::from_str(&row.envelope)
                .map_err(|_| Error::RustError("Invalid stored envelope".into()))?;
            Ok(StoredNote {
                metadata: NoteVersion {
                    id: row.id,
                    version: row.version,
                },
                envelope,
                notebook_generation: row.notebook_generation,
            })
        })
        .transpose()
    }

    pub async fn save(&self, id: &str, envelope: &Envelope) -> Result<NoteVersion> {
        let envelope = serde_json::to_string(envelope)
            .map_err(|_| Error::RustError("Could not serialize envelope".into()))?;

        self.0
            .prepare(
                "INSERT INTO notes (id, version, envelope) VALUES (?1, 1, ?2)
                 ON CONFLICT(id) DO UPDATE SET version = notes.version + 1, envelope = excluded.envelope
                 RETURNING id, version",
            )
            .bind(&[id.into(), envelope.into()])?
            .first(None)
            .await?
            .ok_or_else(|| Error::RustError("Save did not return a version".into()))
    }
}
