use crate::courses::CourseMembership;
use crate::http::Envelope;
use serde::{Deserialize, Serialize};
use worker::wasm_bindgen::JsValue;
use worker::{D1Database, D1Result, Error, Result};

pub(super) struct NoteStore(D1Database);

const STORED_NOTES: &str = "SELECT notes.id, notes.version, notes.course_id, notes.envelope,
    courses.version AS course_version, courses.status AS course_status
    FROM notes JOIN courses ON courses.id = notes.course_id";

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub(super) struct NoteVersion {
    pub id: String,
    pub version: u64,
    pub course_id: String,
}

#[derive(Serialize)]
pub(super) struct StoredNote {
    #[serde(flatten)]
    metadata: NoteVersion,
    #[serde(flatten)]
    course: CourseMembership,
    envelope: Envelope,
}

#[derive(Deserialize)]
struct StoredRow {
    #[serde(flatten)]
    metadata: NoteVersion,
    #[serde(flatten)]
    course: CourseMembership,
    envelope: String,
}

#[derive(Deserialize)]
struct SnapshotRow {
    #[serde(flatten)]
    note: StoredRow,
    notebook_generation: u64,
}

pub(super) struct NoteSnapshot {
    pub note: StoredNote,
    pub notebook_generation: u64,
}

#[derive(Deserialize)]
struct NotebookClock {
    generation: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct NotebookSnapshot {
    notebook_generation: u64,
    notes: Vec<StoredNote>,
}

impl StoredRow {
    fn into_note(self) -> Result<StoredNote> {
        let envelope = serde_json::from_str(&self.envelope)
            .map_err(|_| Error::RustError("Invalid stored envelope".into()))?;
        Ok(StoredNote {
            metadata: self.metadata,
            course: self.course,
            envelope,
        })
    }
}

fn read_notes(result: &D1Result) -> Result<Vec<StoredNote>> {
    result
        .results::<StoredRow>()?
        .into_iter()
        .map(StoredRow::into_note)
        .collect()
}

impl NoteStore {
    pub fn new(database: D1Database) -> Self {
        Self(database)
    }

    pub async fn list(&self) -> Result<Vec<NoteVersion>> {
        self.0
            .prepare("SELECT id, version, course_id FROM notes WHERE course_id IS NOT NULL ORDER BY rowid DESC")
            .all()
            .await?
            .results()
    }

    pub async fn snapshot(&self, course_id: Option<&str>) -> Result<NotebookSnapshot> {
        let notes = if let Some(course_id) = course_id {
            self.0
                .prepare(format!(
                    "{STORED_NOTES} WHERE notes.course_id = ?1 ORDER BY notes.rowid DESC"
                ))
                .bind(&[course_id.into()])?
        } else {
            self.0
                .prepare(format!("{STORED_NOTES} ORDER BY notes.rowid DESC"))
        };
        // D1 runs the batch in one transaction, including when there are no notes.
        let results = self
            .0
            .batch(vec![
                self.0
                    .prepare("SELECT generation FROM notebook_clock WHERE singleton = 1"),
                notes,
            ])
            .await?;
        let [clock, notes] = results.as_slice() else {
            return Err(Error::RustError("Could not read notebook snapshot".into()));
        };
        let clock = clock
            .results::<NotebookClock>()?
            .into_iter()
            .next()
            .ok_or_else(|| Error::RustError("Missing notebook clock".into()))?;
        Ok(NotebookSnapshot {
            notebook_generation: clock.generation,
            notes: read_notes(notes)?,
        })
    }

    pub async fn load(&self, id: &str) -> Result<Option<NoteSnapshot>> {
        // The versioned envelope and the generation must come from the same D1 snapshot.
        let row: Option<SnapshotRow> = self
            .0
            .prepare(
                "SELECT notes.id, notes.version, notes.course_id, notes.envelope,
                   courses.version AS course_version, courses.status AS course_status, generation AS notebook_generation
                   FROM notes JOIN courses ON courses.id = notes.course_id CROSS JOIN notebook_clock
                   WHERE notes.id = ?1 AND singleton = 1",
            )
            .bind(&[id.into()])?
            .first(None)
            .await?;

        row.map(|row| {
            Ok(NoteSnapshot {
                note: row.note.into_note()?,
                notebook_generation: row.notebook_generation,
            })
        })
        .transpose()
    }

    pub async fn search(
        &self,
        positions: &[u16],
        course_id: Option<&str>,
    ) -> Result<Vec<StoredNote>> {
        let positions = serde_json::to_string(positions)
            .map_err(|_| Error::RustError("Could not serialize query positions".into()))?;
        let (scope, parameters) = if let Some(course_id) = course_id {
            (
                "notes.course_id = ?2 AND",
                vec![positions.into(), course_id.into()],
            )
        } else {
            ("", vec![positions.into()])
        };
        // Return an indexed row only if every requested bit is set. Unindexed legacy
        // rows are checked in the browser until the owner saves them with an index.
        let result = self
            .0
            .prepare(format!(
                "{STORED_NOTES}
                 WHERE {scope} (search_index IS NULL OR NOT EXISTS (
                     SELECT 1 FROM json_each(?1) AS position
                     WHERE ((instr('0123456789abcdef', substr(search_index, 1 + position.value / 4, 1)) - 1)
                            & (1 << (position.value % 4))) = 0
                  ))
                  ORDER BY notes.rowid DESC",
            ))
            .bind(&parameters)?
            .all()
            .await?;
        read_notes(&result)
    }

    pub async fn save(
        &self,
        id: &str,
        course_id: &str,
        course_version: u64,
        base_version: u64,
        envelope: &Envelope,
        search_index: Option<&str>,
    ) -> Result<Option<NoteVersion>> {
        let envelope = serde_json::to_string(envelope)
            .map_err(|_| Error::RustError("Could not serialize envelope".into()))?;

        // Match both versions in the write that commits the envelope and its search index.
        self.0
            .prepare(
                "INSERT INTO notes (id, version, envelope, search_index, course_id)
                  SELECT ?1, 1, ?2, ?3, id FROM courses WHERE id = ?4 AND status = 'active' AND version = ?5
                    AND NOT EXISTS (SELECT 1 FROM deleted_note_ids WHERE id = ?1)
                    AND ?6 = COALESCE((SELECT version FROM notes WHERE id = ?1), 0)
                 ON CONFLICT(id) DO UPDATE SET version = notes.version + 1,
                     envelope = excluded.envelope, search_index = excluded.search_index
                 WHERE notes.course_id = excluded.course_id
                 RETURNING id, version, course_id",
            )
            .bind(&[
                id.into(),
                envelope.into(),
                search_index.map_or(JsValue::NULL, Into::into),
                course_id.into(),
                (course_version as f64).into(),
                (base_version as f64).into(),
            ])?
            .first(None)
            .await
    }

    pub async fn remove(
        &self,
        id: &str,
        base_version: u64,
        course_version: u64,
    ) -> Result<Option<String>> {
        self.0
            .prepare(
                "DELETE FROM notes WHERE id = ?1 AND version = ?2
                  AND EXISTS (SELECT 1 FROM courses WHERE id = notes.course_id AND status = 'active' AND version = ?3)
                  RETURNING course_id",
            )
            .bind(&[id.into(), (base_version as f64).into(), (course_version as f64).into()])?
            .first(Some("course_id"))
            .await
    }
}
