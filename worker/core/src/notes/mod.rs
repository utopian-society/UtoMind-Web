mod store;

use crate::VerifiedOwner;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use store::NoteStore;
use worker::{Env, Method, Request, Response, Result};

const NOTES_PATH: &str = "/api/notes";
const NOTE_PREFIX: &str = "/api/notes/";
const MAX_BODY_BYTES: usize = 256 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    format: u8,
    nonce: String,
    ciphertext: String,
}

impl Envelope {
    fn is_supported(&self) -> bool {
        self.format == 1
            && self.nonce.len() == 16 // 96-bit nonce
            && self.ciphertext.len() >= 22 // at least a 128-bit tag
            && is_base64url(&self.nonce)
            && is_base64url(&self.ciphertext)
    }
}

/// All note reads and writes require verified identity, before reading the body or binding D1.
pub async fn serve_notes(
    request: Request,
    env: &Env,
    owner: Option<VerifiedOwner>,
) -> Result<Response> {
    let result = match owner {
        Some(owner) => route(request, env, owner).await,
        None => Err(Problem::Unauthorized),
    };
    let mut response = match result {
        Ok(response) => response,
        Err(problem) => problem.into_response()?,
    };
    response.headers_mut().set("Cache-Control", "no-store")?;
    Ok(response)
}

async fn route(mut request: Request, env: &Env, _owner: VerifiedOwner) -> ApiResult<Response> {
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
        .filter(|id| is_note_id(id))
        .ok_or(Problem::NotFound)?;

    match request.method() {
        Method::Get => {
            let stored = NoteStore::new(env.d1("DB")?)
                .load(id)
                .await?
                .ok_or(Problem::NotFound)?;
            Ok(Response::from_json(&stored)?)
        }
        Method::Put => {
            let envelope = read_envelope(&mut request).await?;
            let version = NoteStore::new(env.d1("DB")?).save(id, &envelope).await?;
            Ok(Response::from_json(&version)?)
        }
        _ => Err(Problem::MethodNotAllowed("GET, PUT")),
    }
}

async fn read_envelope(request: &mut Request) -> ApiResult<Envelope> {
    let content_type = request.headers().get("Content-Type")?.unwrap_or_default();
    if !content_type
        .split(';')
        .next()
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"))
    {
        return Err(Problem::UnsupportedMediaType);
    }

    let mut body = request.stream().map_err(|_| Problem::InvalidEnvelope)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|_| Problem::InvalidEnvelope)?;
        if chunk.len() > MAX_BODY_BYTES - bytes.len() {
            return Err(Problem::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }

    let envelope: Envelope =
        serde_json::from_slice(&bytes).map_err(|_| Problem::InvalidEnvelope)?;
    if !envelope.is_supported() {
        return Err(Problem::InvalidEnvelope);
    }
    Ok(envelope)
}

fn is_note_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            14 => b == b'4',
            19 => matches!(b, b'8' | b'9' | b'a' | b'b'),
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

fn is_base64url(s: &str) -> bool {
    s.len() % 4 != 1
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

type ApiResult<T> = std::result::Result<T, Problem>;

enum Problem {
    Unauthorized,
    NotFound,
    MethodNotAllowed(&'static str),
    InvalidEnvelope,
    UnsupportedMediaType,
    TooLarge,
    Internal,
}

impl From<worker::Error> for Problem {
    fn from(_: worker::Error) -> Self {
        // Never expose or log storage errors, parsing errors, or incoming data.
        Self::Internal
    }
}

impl Problem {
    fn into_response(self) -> Result<Response> {
        let (status, code) = match self {
            Self::Unauthorized => (401, "unauthorized"),
            Self::NotFound => (404, "not_found"),
            Self::MethodNotAllowed(_) => (405, "method_not_allowed"),
            Self::InvalidEnvelope => (400, "invalid_envelope"),
            Self::UnsupportedMediaType => (415, "unsupported_media_type"),
            Self::TooLarge => (413, "request_too_large"),
            Self::Internal => (500, "internal_error"),
        };
        let mut response = Response::from_json(&json!({ "error": code }))?.with_status(status);
        if let Self::MethodNotAllowed(allow) = self {
            response.headers_mut().set("Allow", allow)?;
        }
        Ok(response)
    }
}
