use futures_util::StreamExt;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::json;
use worker::{Request, Response, Result};

pub(crate) const MAX_SAFE_JS_INTEGER: u64 = 9_007_199_254_740_991;
pub(crate) const MAX_VERSION_DIGITS: usize = MAX_SAFE_JS_INTEGER.ilog10() as usize + 1;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Envelope {
    pub(crate) format: u8,
    pub(crate) nonce: String,
    pub(crate) ciphertext: String,
}

impl Envelope {
    pub fn is_supported(&self) -> bool {
        self.format == 1
            && self.nonce.len() == 16 // 96-bit nonce
            && self.ciphertext.len() >= 22 // at least a 128-bit tag
            && is_base64url(&self.nonce)
            && is_base64url(&self.ciphertext)
    }
}

pub(crate) async fn read_json<T: DeserializeOwned>(
    request: &mut Request,
    limit: usize,
    invalid: Problem,
) -> ApiResult<T> {
    let content_type = request.headers().get("Content-Type")?.unwrap_or_default();
    if !content_type
        .split(';')
        .next()
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"))
    {
        return Err(Problem::UnsupportedMediaType);
    }

    let mut body = request.stream().map_err(|_| invalid)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|_| invalid)?;
        if chunk.len() > limit - bytes.len() {
            return Err(Problem::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid)
}

pub(crate) fn is_uuid_v4(id: &str) -> bool {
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

pub(crate) type ApiResult<T> = std::result::Result<T, Problem>;

#[derive(Clone, Copy)]
pub(crate) enum Problem {
    Unauthorized,
    Forbidden,
    NotFound,
    MethodNotAllowed(&'static str),
    InvalidEnvelope,
    InvalidCourse,
    InvalidSearch,
    InvalidReview,
    InvalidNoteVersion,
    UnsupportedMediaType,
    TooLarge,
    NotebookChanged,
    NoteChanged,
    CardAlreadyExists,
    CardChanged,
    CourseChanged,
    OwnerAlreadyInitialized,
    ReviewUnavailable,
    Ai(crate::ai_relay::Failure),
    Internal,
}

impl From<worker::Error> for Problem {
    fn from(_: worker::Error) -> Self {
        // Never expose or log storage errors, parsing errors, or incoming data.
        Self::Internal
    }
}

impl Problem {
    pub fn into_response(self) -> Result<Response> {
        let (status, code) = match self {
            Self::Unauthorized => (401, "unauthorized"),
            Self::Forbidden => (403, "forbidden"),
            Self::NotFound => (404, "not_found"),
            Self::MethodNotAllowed(_) => (405, "method_not_allowed"),
            Self::InvalidEnvelope => (400, "invalid_envelope"),
            Self::InvalidCourse => (400, "invalid_course"),
            Self::InvalidSearch => (400, "invalid_search_data"),
            Self::InvalidReview => (400, "invalid_review"),
            Self::InvalidNoteVersion => (400, "invalid_note_version"),
            Self::UnsupportedMediaType => (415, "unsupported_media_type"),
            Self::TooLarge => (413, "request_too_large"),
            Self::NotebookChanged => (409, "notebook_changed"),
            Self::NoteChanged => (409, "note_changed"),
            Self::CardAlreadyExists => (409, "card_already_exists"),
            Self::CardChanged => (409, "card_changed"),
            Self::CourseChanged => (409, "course_changed"),
            Self::OwnerAlreadyInitialized => (409, "owner_already_initialized"),
            Self::ReviewUnavailable => (409, "review_unavailable"),
            Self::Ai(failure) => return failure.into_response(),
            Self::Internal => (500, "internal_error"),
        };
        let mut response = Response::from_json(&json!({ "error": code }))?.with_status(status);
        if let Self::MethodNotAllowed(allow) = self {
            response.headers_mut().set("Allow", allow)?;
        }
        Ok(response)
    }
}

pub(crate) fn respond_no_store(result: ApiResult<Response>) -> Result<Response> {
    let mut response = match result {
        Ok(response) => response,
        Err(problem) => problem.into_response()?,
    };
    response.headers_mut().set("Cache-Control", "no-store")?;
    Ok(response)
}
