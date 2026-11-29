mod store;

use crate::VerifiedOwner;
use crate::http::{ApiResult, Envelope, MAX_SAFE_JS_INTEGER, Problem, is_uuid_v4, read_json};
use serde::Deserialize;
use serde_json::json;
use store::NoteStore;
use worker::{Env, Method, Request, Response};

const NOTES_PATH: &str = "/api/notes";
const NOTE_PREFIX: &str = "/api/notes/";
const SEARCH_PATH: &str = "/api/notes/search";
const SNAPSHOT_PATH: &str = "/api/notes/snapshot";
const BLOOM_BITS: u16 = 16_384;
const BLOOM_DIGITS: usize = BLOOM_BITS as usize / 4;
const MAX_WRITE_BYTES: usize = 256 * 1024 + BLOOM_DIGITS + 32;
const MAX_SEARCH_BYTES: usize = 4 * 1024;
const MAX_DELETE_BYTES: usize = 256;
const MAX_QUERY_POSITIONS: usize = 32 * 4;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct NoteWrite {
    format: u8,
    nonce: String,
    ciphertext: String,
    search_index: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct NoteDelete {
    base_version: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchQuery {
    positions: Vec<u16>,
}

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
    if path == SNAPSHOT_PATH {
        if request.method() != Method::Get {
            return Err(Problem::MethodNotAllowed("GET"));
        }
        let snapshot = NoteStore::new(env.d1("DB")?).snapshot().await?;
        return Ok(Response::from_json(&snapshot)?);
    }
    if path == SEARCH_PATH {
        if request.method() != Method::Post {
            return Err(Problem::MethodNotAllowed("POST"));
        }
        let query: SearchQuery =
            read_json(&mut request, MAX_SEARCH_BYTES, Problem::InvalidSearch).await?;
        if query.positions.is_empty()
            || query.positions.len() > MAX_QUERY_POSITIONS
            || query
                .positions
                .iter()
                .any(|&position| position >= BLOOM_BITS)
        {
            return Err(Problem::InvalidSearch);
        }
        let notes = NoteStore::new(env.d1("DB")?)
            .search(&query.positions)
            .await?;
        return Ok(Response::from_json(&json!({ "notes": notes }))?);
    }

    let id = path
        .strip_prefix(NOTE_PREFIX)
        .filter(|id| is_uuid_v4(id))
        .ok_or(Problem::NotFound)?;

    match request.method() {
        Method::Get => {
            let snapshot = NoteStore::new(env.d1("DB")?)
                .load(id)
                .await?
                .ok_or(Problem::NotFound)?;
            let mut response = Response::from_json(&snapshot.note)?;
            response.headers_mut().set(
                "X-UtoMind-Notebook-Generation",
                &snapshot.notebook_generation.to_string(),
            )?;
            Ok(response)
        }
        Method::Put => {
            let write: NoteWrite =
                read_json(&mut request, MAX_WRITE_BYTES, Problem::InvalidEnvelope).await?;
            let envelope = Envelope {
                format: write.format,
                nonce: write.nonce,
                ciphertext: write.ciphertext,
            };
            if !envelope.is_supported() {
                return Err(Problem::InvalidEnvelope);
            }
            let search_index = write.search_index.as_deref();
            if search_index.is_some_and(|index| !is_bloom_index(index)) {
                return Err(Problem::InvalidSearch);
            }
            let version = NoteStore::new(env.d1("DB")?)
                .save(id, &envelope, search_index)
                .await?
                .ok_or(Problem::NoteChanged)?;
            Ok(Response::from_json(&version)?)
        }
        Method::Delete => {
            let deletion: NoteDelete =
                read_json(&mut request, MAX_DELETE_BYTES, Problem::InvalidNoteVersion).await?;
            if !(1..=MAX_SAFE_JS_INTEGER).contains(&deletion.base_version) {
                return Err(Problem::InvalidNoteVersion);
            }
            let removed = NoteStore::new(env.d1("DB")?)
                .remove(id, deletion.base_version)
                .await?;
            if !removed {
                return Err(Problem::NoteChanged);
            }
            Ok(Response::empty()?.with_status(204))
        }
        _ => Err(Problem::MethodNotAllowed("GET, PUT, DELETE")),
    }
}

fn is_bloom_index(index: &str) -> bool {
    index.len() == BLOOM_DIGITS
        && index
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
