use futures_util::StreamExt;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::json;
use worker::{Request, Response, Result};

const MAX_BODY_BYTES: usize = 256 * 1024;
pub(crate) const MAX_SAFE_JS_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Envelope {
    format: u8,
    nonce: String,
    ciphertext: String,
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

pub(crate) async fn read_json<T: DeserializeOwned>(request: &mut Request) -> ApiResult<T> {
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
    serde_json::from_slice(&bytes).map_err(|_| Problem::InvalidEnvelope)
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

pub(crate) enum Problem {
    Unauthorized,
    NotFound,
    MethodNotAllowed(&'static str),
    InvalidEnvelope,
    UnsupportedMediaType,
    TooLarge,
    NotebookChanged,
    CardAlreadyExists,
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
            Self::NotFound => (404, "not_found"),
            Self::MethodNotAllowed(_) => (405, "method_not_allowed"),
            Self::InvalidEnvelope => (400, "invalid_envelope"),
            Self::UnsupportedMediaType => (415, "unsupported_media_type"),
            Self::TooLarge => (413, "request_too_large"),
            Self::NotebookChanged => (409, "notebook_changed"),
            Self::CardAlreadyExists => (409, "card_already_exists"),
            Self::Internal => (500, "internal_error"),
        };
        let mut response = Response::from_json(&json!({ "error": code }))?.with_status(status);
        if let Self::MethodNotAllowed(allow) = self {
            response.headers_mut().set("Allow", allow)?;
        }
        Ok(response)
    }
}
