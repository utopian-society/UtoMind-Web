mod store;

use crate::http::{
    ApiResult, Envelope, MAX_SAFE_JS_INTEGER, MAX_VERSION_DIGITS, Problem, is_uuid_v4, read_json,
};
use crate::{VerifiedOwner, WorkspaceChange};
use serde::{Deserialize, Serialize};
use store::{CourseStatus, CourseStore};
use worker::{Env, Method, Request, Response};

const COURSES_PATH: &str = "/api/courses";
const COURSE_PREFIX: &str = "/api/courses/";
const MIGRATE_PATH: &str = "/api/courses/migrate";
const MAX_WRITE_BYTES: usize = 4 * 1024;
pub(crate) const COURSE_ID_WRITE_BYTES: usize = r#","courseId":"""#.len() + 36;
pub(crate) const COURSE_VERSION_WRITE_BYTES: usize =
    r#","courseVersion":"#.len() + MAX_VERSION_DIGITS;

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub(crate) struct CourseMembership {
    course_version: u64,
    course_status: CourseStatus,
}

pub(crate) fn is_course_version(version: u64) -> bool {
    (1..=MAX_SAFE_JS_INTEGER).contains(&version)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CourseWrite {
    base_version: u64,
    envelope: Envelope,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CourseStatusWrite {
    base_version: u64,
    status: CourseStatus,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CourseDelete {
    base_version: u64,
    membership_version: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CourseMigration {
    id: String,
    envelope: Envelope,
}

pub(crate) fn matches(path: &str) -> bool {
    path == COURSES_PATH || path.starts_with(COURSE_PREFIX)
}

pub(crate) fn course_filter(request: &Request) -> ApiResult<Option<String>> {
    let url = request.url()?;
    let mut ids = url.query_pairs().filter(|(name, _)| name == "courseId");
    let Some((_, id)) = ids.next() else {
        return Ok(None);
    };
    if ids.next().is_some() || !is_uuid_v4(&id) {
        return Err(Problem::InvalidCourse);
    }
    Ok(Some(id.into_owned()))
}

pub(crate) async fn route(
    mut request: Request,
    env: &Env,
    _owner: VerifiedOwner,
    on_commit: impl FnOnce(WorkspaceChange),
) -> ApiResult<Response> {
    let path = request.path();
    if path == COURSES_PATH {
        if request.method() != Method::Get {
            return Err(Problem::MethodNotAllowed("GET"));
        }
        let list = CourseStore::new(env.d1("DB")?).list().await?;
        return Ok(Response::from_json(&list)?);
    }
    if path == MIGRATE_PATH {
        if request.method() != Method::Post {
            return Err(Problem::MethodNotAllowed("POST"));
        }
        let migration: CourseMigration =
            read_json(&mut request, MAX_WRITE_BYTES, Problem::InvalidCourse).await?;
        if !is_uuid_v4(&migration.id) || !migration.envelope.is_supported() {
            return Err(Problem::InvalidCourse);
        }
        let changed = CourseStore::new(env.d1("DB")?)
            .migrate(&migration.id, &migration.envelope)
            .await?;
        if changed {
            on_commit(WorkspaceChange::Course {
                id: migration.id,
                version: 1,
            });
        }
        return Ok(Response::empty()?.with_status(204));
    }

    let course_path = path.strip_prefix(COURSE_PREFIX).ok_or(Problem::NotFound)?;
    if let Some(id) = course_path
        .strip_suffix("/snapshot")
        .filter(|id| is_uuid_v4(id))
    {
        if request.method() != Method::Get {
            return Err(Problem::MethodNotAllowed("GET"));
        }
        let snapshot = CourseStore::new(env.d1("DB")?)
            .snapshot(id)
            .await?
            .ok_or(Problem::NotFound)?;
        return Ok(Response::from_json(&snapshot)?);
    }

    let id = is_uuid_v4(course_path)
        .then_some(course_path)
        .ok_or(Problem::NotFound)?;
    let (course, status) = match request.method() {
        Method::Get => {
            let scope = CourseStore::new(env.d1("DB")?)
                .deletion_scope(id)
                .await?
                .ok_or(Problem::NotFound)?;
            return Ok(Response::from_json(&scope)?);
        }
        Method::Delete => {
            let deletion: CourseDelete =
                read_json(&mut request, MAX_WRITE_BYTES, Problem::InvalidCourse).await?;
            if !is_course_version(deletion.base_version)
                || deletion.membership_version > MAX_SAFE_JS_INTEGER
            {
                return Err(Problem::InvalidCourse);
            }
            let removed = CourseStore::new(env.d1("DB")?)
                .remove(id, deletion.base_version, deletion.membership_version)
                .await?;
            if !removed {
                return Err(Problem::CourseChanged);
            }
            on_commit(WorkspaceChange::CourseDeleted { id: id.into() });
            return Ok(Response::empty()?.with_status(204));
        }
        Method::Put => {
            let write: CourseWrite =
                read_json(&mut request, MAX_WRITE_BYTES, Problem::InvalidCourse).await?;
            if !write.envelope.is_supported() || write.base_version >= MAX_SAFE_JS_INTEGER {
                return Err(Problem::InvalidCourse);
            }
            let course = CourseStore::new(env.d1("DB")?)
                .save(id, &write.envelope, write.base_version)
                .await?;
            (course, if write.base_version == 0 { 201 } else { 200 })
        }
        Method::Patch => {
            let write: CourseStatusWrite =
                read_json(&mut request, MAX_WRITE_BYTES, Problem::InvalidCourse).await?;
            if !(1..MAX_SAFE_JS_INTEGER).contains(&write.base_version) {
                return Err(Problem::InvalidCourse);
            }
            let course = CourseStore::new(env.d1("DB")?)
                .change_status(id, write.status, write.base_version)
                .await?;
            (course, 200)
        }
        _ => return Err(Problem::MethodNotAllowed("GET, PUT, PATCH, DELETE")),
    };
    let course = course.ok_or(Problem::CourseChanged)?;
    on_commit(WorkspaceChange::Course {
        id: id.into(),
        version: course.version(),
    });
    Ok(Response::from_json(&course)?.with_status(status))
}
