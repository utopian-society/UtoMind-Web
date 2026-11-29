mod store;

use crate::VerifiedOwner;
use crate::http::{ApiResult, Envelope, MAX_SAFE_JS_INTEGER, Problem, is_uuid_v4, read_json};
use serde::Deserialize;
use store::CourseStore;
use worker::{Env, Method, Request, Response};

const COURSES_PATH: &str = "/api/courses";
const COURSE_PREFIX: &str = "/api/courses/";
const MIGRATE_PATH: &str = "/api/courses/migrate";
const MAX_WRITE_BYTES: usize = 4 * 1024;
pub(crate) const COURSE_ID_WRITE_BYTES: usize = r#","courseId":"""#.len() + 36;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CourseWrite {
    base_version: u64,
    envelope: Envelope,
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
        CourseStore::new(env.d1("DB")?)
            .migrate(&migration.id, &migration.envelope)
            .await?;
        return Ok(Response::empty()?.with_status(204));
    }

    let id = path
        .strip_prefix(COURSE_PREFIX)
        .filter(|id| is_uuid_v4(id))
        .ok_or(Problem::NotFound)?;
    if request.method() != Method::Put {
        return Err(Problem::MethodNotAllowed("PUT"));
    }
    let write: CourseWrite =
        read_json(&mut request, MAX_WRITE_BYTES, Problem::InvalidCourse).await?;
    if !write.envelope.is_supported() || write.base_version >= MAX_SAFE_JS_INTEGER {
        return Err(Problem::InvalidCourse);
    }
    let course = CourseStore::new(env.d1("DB")?)
        .save(id, &write.envelope, write.base_version)
        .await?
        .ok_or(Problem::CourseChanged)?;
    let status = if write.base_version == 0 { 201 } else { 200 };
    Ok(Response::from_json(&course)?.with_status(status))
}
