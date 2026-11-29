mod store;

use crate::VerifiedOwner;
use crate::http::{ApiResult, Envelope, Problem, is_uuid_v4, read_json};
use serde_json::json;
use store::NoteStore;
use worker::{Env, Method, Request, Response};

const NOTES_PATH: &str = "/api/notes";
const NOTE_PREFIX: &str = "/api/notes/";

pub(crate) async fn route(
    mut request: Request,
    env: &Env,
    _owner: VerifiedOwner,
) -> ApiResult<Response> {
    let path = request.path();
    if path == NOTES_PATH {
        if request.method() != Method::Get {
            return Err(Problem::MethodNotAllowed("GET"));
        }
        let notes = NoteStore::new(env.d1("DB")?).list().await?;
        return Ok(Response::from_json(&json!({ "notes": notes }))?);
    }

    let id = path
        .strip_prefix(NOTE_PREFIX)
        .filter(|id| is_uuid_v4(id))
        .ok_or(Problem::NotFound)?;

    match request.method() {
        Method::Get => {
            let stored = NoteStore::new(env.d1("DB")?)
                .load(id)
                .await?
                .ok_or(Problem::NotFound)?;
            let mut response = Response::from_json(&stored)?;
            response.headers_mut().set(
                "X-UtoMind-Notebook-Generation",
                &stored.notebook_generation.to_string(),
            )?;
            Ok(response)
        }
        Method::Put => {
            let envelope: Envelope = read_json(&mut request).await?;
            if !envelope.is_supported() {
                return Err(Problem::InvalidEnvelope);
            }
            let version = NoteStore::new(env.d1("DB")?).save(id, &envelope).await?;
            Ok(Response::from_json(&version)?)
        }
        _ => Err(Problem::MethodNotAllowed("GET, PUT")),
    }
}
