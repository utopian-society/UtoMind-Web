use crate::http::Envelope;
use serde::{Deserialize, Serialize};
use worker::{D1Database, D1Result, Error, Result};

pub(super) struct CourseStore(D1Database);

const LEGACY_CONTENT_EXISTS: &str = "EXISTS (SELECT 1 FROM notes WHERE course_id IS NULL)
                                     OR EXISTS (SELECT 1 FROM cards WHERE course_id IS NULL)";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CourseStatus {
    Active,
    Graduated,
}

impl CourseStatus {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Graduated => "graduated",
        }
    }
}

#[derive(Deserialize, Serialize)]
struct CourseVersion {
    id: String,
    status: CourseStatus,
    version: u64,
}

#[derive(Deserialize)]
struct CourseRow {
    #[serde(flatten)]
    metadata: CourseVersion,
    envelope: String,
}

#[derive(Serialize)]
pub(super) struct StoredCourse {
    #[serde(flatten)]
    metadata: CourseVersion,
    envelope: Envelope,
}

impl StoredCourse {
    pub fn version(&self) -> u64 {
        self.metadata.version
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CourseList {
    courses: Vec<StoredCourse>,
    has_legacy_content: bool,
}

#[derive(Deserialize)]
struct CourseContentRow {
    id: String,
    course_id: String,
    envelope: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredCourseContent {
    id: String,
    course_id: String,
    envelope: Envelope,
}

#[derive(Serialize)]
pub(super) struct CourseSnapshot {
    course: StoredCourse,
    notes: Vec<StoredCourseContent>,
    cards: Vec<StoredCourseContent>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
struct CourseContents {
    membership_version: u64,
    note_count: u64,
    card_count: u64,
}

#[derive(Deserialize)]
struct CourseDeletionRow {
    #[serde(flatten)]
    course: CourseRow,
    #[serde(flatten)]
    contents: CourseContents,
}

#[derive(Serialize)]
pub(super) struct CourseDeletionScope {
    course: StoredCourse,
    #[serde(flatten)]
    contents: CourseContents,
}

fn read_envelope(stored: &str) -> Result<Envelope> {
    serde_json::from_str(stored)
        .map_err(|_| Error::RustError("Invalid stored course envelope".into()))
}

fn read_course_content(result: &D1Result) -> Result<Vec<StoredCourseContent>> {
    result
        .results::<CourseContentRow>()?
        .into_iter()
        .map(|row| {
            Ok(StoredCourseContent {
                id: row.id,
                course_id: row.course_id,
                envelope: read_envelope(&row.envelope)?,
            })
        })
        .collect()
}

impl CourseRow {
    fn into_course(self) -> Result<StoredCourse> {
        Ok(StoredCourse {
            metadata: self.metadata,
            envelope: read_envelope(&self.envelope)?,
        })
    }
}

impl CourseStore {
    pub fn new(database: D1Database) -> Self {
        Self(database)
    }

    pub async fn list(&self) -> Result<CourseList> {
        // The list and the need for migration must come from the same snapshot.
        let results = self
            .0
            .batch(vec![
                self.0.prepare(
                    "SELECT id, status, version, envelope FROM courses ORDER BY rowid DESC",
                ),
                self.0
                    .prepare(format!("SELECT ({LEGACY_CONTENT_EXISTS}) AS present")),
            ])
            .await?;
        let [courses, legacy] = results.as_slice() else {
            return Err(Error::RustError("Could not read courses".into()));
        };
        #[derive(Deserialize)]
        struct LegacyContent {
            present: u8,
        }
        let legacy = legacy.results::<LegacyContent>()?;
        let has_legacy_content = legacy.first().is_some_and(|row| row.present == 1);
        let courses = courses
            .results::<CourseRow>()?
            .into_iter()
            .map(CourseRow::into_course)
            .collect::<Result<_>>()?;
        Ok(CourseList {
            courses,
            has_legacy_content,
        })
    }

    pub async fn snapshot(&self, id: &str) -> Result<Option<CourseSnapshot>> {
        let scope = &[id.into()];
        // A concurrent rename, save or deletion cannot split these reads across commits.
        let results = self
            .0
            .batch(vec![
                self.0
                    .prepare("SELECT id, status, version, envelope FROM courses WHERE id = ?1")
                    .bind(scope)?,
                self.0
                    .prepare("SELECT id, course_id, envelope FROM notes WHERE course_id = ?1 ORDER BY rowid DESC")
                    .bind(scope)?,
                self.0
                    .prepare("SELECT id, course_id, envelope FROM cards WHERE course_id = ?1 ORDER BY rowid DESC")
                    .bind(scope)?,
            ])
            .await?;
        let [course, notes, cards] = results.as_slice() else {
            return Err(Error::RustError("Could not read course snapshot".into()));
        };
        if !results.iter().all(D1Result::success) {
            return Err(Error::RustError("Could not read course snapshot".into()));
        }
        let Some(course) = course.results::<CourseRow>()?.into_iter().next() else {
            return Ok(None);
        };
        Ok(Some(CourseSnapshot {
            course: course.into_course()?,
            notes: read_course_content(notes)?,
            cards: read_course_content(cards)?,
        }))
    }

    pub async fn deletion_scope(&self, id: &str) -> Result<Option<CourseDeletionScope>> {
        let row: Option<CourseDeletionRow> = self
            .0
            .prepare(
                "SELECT id, status, version, envelope, membership_version,
                        (SELECT COUNT(*) FROM notes WHERE course_id = ?1) AS note_count,
                        (SELECT COUNT(*) FROM cards WHERE course_id = ?1) AS card_count
                   FROM courses WHERE id = ?1",
            )
            .bind(&[id.into()])?
            .first(None)
            .await?;
        row.map(|row| {
            Ok(CourseDeletionScope {
                course: row.course.into_course()?,
                contents: row.contents,
            })
        })
        .transpose()
    }

    pub async fn remove(
        &self,
        id: &str,
        base_version: u64,
        membership_version: u64,
    ) -> Result<bool> {
        // The version guards and the removal of all rows (via the SQL trigger)
        // execute as one statement. No dependent row can enter after the check.
        let removed: Option<String> = self
            .0
            .prepare(
                "DELETE FROM courses WHERE id = ?1 AND version = ?2 AND membership_version = ?3
                 RETURNING id",
            )
            .bind(&[
                id.into(),
                (base_version as f64).into(),
                (membership_version as f64).into(),
            ])?
            .first(Some("id"))
            .await?;
        Ok(removed.is_some())
    }

    pub async fn save(
        &self,
        id: &str,
        envelope: &Envelope,
        base_version: u64,
    ) -> Result<Option<StoredCourse>> {
        let envelope = serde_json::to_string(envelope)
            .map_err(|_| Error::RustError("Could not serialize course envelope".into()))?;
        let statement = if base_version == 0 {
            self.0.prepare(
                "INSERT INTO courses (id, status, version, envelope)
                 SELECT ?1, 'active', 1, ?2 WHERE NOT EXISTS (SELECT 1 FROM deleted_course_ids WHERE id = ?1)
                 ON CONFLICT(id) DO NOTHING RETURNING id, status, version, envelope",
            ).bind(&[id.into(), envelope.into()])?
        } else {
            self.0
                .prepare(
                    "UPDATE courses SET envelope = ?2, version = version + 1
                 WHERE id = ?1 AND status = 'active' AND version = ?3
                 RETURNING id, status, version, envelope",
                )
                .bind(&[id.into(), envelope.into(), (base_version as f64).into()])?
        };
        let row: Option<CourseRow> = statement.first(None).await?;
        row.map(CourseRow::into_course).transpose()
    }

    pub async fn change_status(
        &self,
        id: &str,
        status: CourseStatus,
        base_version: u64,
    ) -> Result<Option<StoredCourse>> {
        let row: Option<CourseRow> = self
            .0
            .prepare(
                "UPDATE courses SET status = ?2, version = version + 1
             WHERE id = ?1 AND status <> ?2 AND version = ?3
             RETURNING id, status, version, envelope",
            )
            .bind(&[
                id.into(),
                status.as_str().into(),
                (base_version as f64).into(),
            ])?
            .first(None)
            .await?;
        row.map(CourseRow::into_course).transpose()
    }

    pub async fn migrate(&self, id: &str, envelope: &Envelope) -> Result<bool> {
        let envelope = serde_json::to_string(envelope)
            .map_err(|_| Error::RustError("Could not serialize course envelope".into()))?;
        // D1 serializes this batch as a transaction. After one successful batch
        // there are no unassigned rows, so retries do not create another course.
        let results = self
            .0
            .batch(vec![
                self.0
                    .prepare(format!(
                        "INSERT INTO courses (id, status, version, envelope)
                         SELECT ?1, 'active', 1, ?2 WHERE ({LEGACY_CONTENT_EXISTS})
                         AND NOT EXISTS (SELECT 1 FROM deleted_course_ids WHERE id = ?1) RETURNING id"
                    ))
                    .bind(&[id.into(), envelope.into()])?,
                self.0
                    .prepare(
                        "UPDATE notes SET course_id = ?1 WHERE course_id IS NULL
                         AND EXISTS (SELECT 1 FROM courses WHERE id = ?1)",
                    )
                    .bind(&[id.into()])?,
                self.0
                    .prepare(
                        "UPDATE cards SET course_id = ?1 WHERE course_id IS NULL
                         AND EXISTS (SELECT 1 FROM courses WHERE id = ?1)",
                    )
                    .bind(&[id.into()])?,
            ])
            .await?;
        let [inserted, ..] = results.as_slice() else {
            return Err(Error::RustError("Could not assign legacy content".into()));
        };
        Ok(!inserted.results::<serde_json::Value>()?.is_empty())
    }
}
