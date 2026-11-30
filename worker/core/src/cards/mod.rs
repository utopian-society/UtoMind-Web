mod review;
mod store;

use crate::courses::{
    COURSE_ID_WRITE_BYTES, COURSE_VERSION_WRITE_BYTES, course_filter, is_course_version,
};
use crate::http::{
    ApiResult, Envelope, MAX_SAFE_JS_INTEGER, MAX_VERSION_DIGITS, Problem, is_uuid_v4, read_json,
};
use crate::{ReviewedCard, VerifiedOwner, WorkspaceChange};
use review::Rating;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use store::CardStore;
use worker::js_sys::JsString;
use worker::wasm_bindgen::{self, JsValue, prelude::wasm_bindgen};
use worker::web_sys::{self, ResponseInit};
use worker::{Env, Method, Request, Response};

const CARDS_PATH: &str = "/api/cards";
const DUE_PATH: &str = "/api/cards/due";
const CARD_PREFIX: &str = "/api/cards/";
const MAX_CARD_WRITE_BYTES: usize = 256 * 1024;
const MAX_CARD_ACCEPT_BYTES: usize =
    MAX_CARD_WRITE_BYTES + COURSE_ID_WRITE_BYTES + COURSE_VERSION_WRITE_BYTES;
// A compact acceptance with one-digit versions can store the largest ciphertext.
const MAX_EDIT_CIPHERTEXT_BYTES: usize = MAX_CARD_ACCEPT_BYTES
    - COURSE_ID_WRITE_BYTES
    - r#"{"notebookGeneration":0,"courseVersion":1,"envelope":{"format":1,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":""}}"#
        .len();
const MAX_CARD_EDIT_BYTES: usize = MAX_EDIT_CIPHERTEXT_BYTES
    + r#"{"baseVersion":1,"envelope":{"format":1,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":""}}"#
        .len()
    + COURSE_VERSION_WRITE_BYTES
    + (MAX_VERSION_DIGITS - 1)
    + r#","notebookGeneration":"#.len()
    + MAX_VERSION_DIGITS
    + r#","resetScheduleVersion":"#.len()
    + MAX_VERSION_DIGITS;
const MAX_REVIEW_BYTES: usize = 256;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Acceptance {
    envelope: Envelope,
    notebook_generation: u64,
    course_id: String,
    course_version: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CardEdit {
    base_version: u64,
    course_version: u64,
    envelope: Envelope,
    notebook_generation: Option<u64>,
    reset_schedule_version: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewSubmission {
    content_version: u64,
    schedule_version: u64,
    course_version: u64,
    rating: Rating,
}

#[derive(Serialize)]
struct CardList {
    cards: Vec<Box<RawValue>>,
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = web_sys::Response, js_name = Response)]
    type StringResponse;

    // The web-sys string constructor takes &str, which would copy the batch into Wasm.
    #[wasm_bindgen(constructor, catch)]
    fn new(body: &JsString, init: &ResponseInit) -> Result<StringResponse, JsValue>;
}

#[derive(Default)]
struct OpenReview {
    id: String,
    content_version: u64,
    schedule_version: u64,
    course_version: u64,
}

impl OpenReview {
    fn from_query(request: &Request) -> ApiResult<Self> {
        let url = request.url()?;
        let mut values = url.query_pairs().filter(|(name, _)| name == "current");
        let Some((_, value)) = values.next() else {
            return Ok(Self::default());
        };
        let invalid = Problem::InvalidReview;
        if values.next().is_some() {
            return Err(invalid);
        }
        let mut fields = value.splitn(4, '.');
        let id = fields.next().filter(|id| is_uuid_v4(id)).ok_or(invalid)?;
        let mut version = || {
            fields
                .next()
                .and_then(|value| value.parse().ok())
                .ok_or(invalid)
        };
        let opened = Self {
            id: id.into(),
            content_version: version()?,
            schedule_version: version()?,
            course_version: version()?,
        };
        if !(1..=MAX_SAFE_JS_INTEGER).contains(&opened.content_version)
            || opened.schedule_version > MAX_SAFE_JS_INTEGER
            || !is_course_version(opened.course_version)
        {
            return Err(invalid);
        }
        Ok(opened)
    }
}

pub(crate) fn matches(path: &str) -> bool {
    path == CARDS_PATH || path.starts_with(CARD_PREFIX)
}

pub(crate) async fn route(
    mut request: Request,
    env: &Env,
    _owner: VerifiedOwner,
    now: impl FnOnce() -> u64,
    on_commit: impl FnOnce(WorkspaceChange),
) -> ApiResult<Response> {
    let path = request.path();
    if path == CARDS_PATH {
        if request.method() != Method::Get {
            return Err(Problem::MethodNotAllowed("GET"));
        }
        let course_id = course_filter(&request)?;
        let cards = CardStore::new(env.d1("DB")?)
            .list(course_id.as_deref())
            .await?;
        return Ok(Response::from_json(&CardList { cards })?);
    }
    if path == DUE_PATH {
        if request.method() != Method::Get {
            return Err(Problem::MethodNotAllowed("GET"));
        }
        let opened = OpenReview::from_query(&request)?;
        let batch = CardStore::new(env.d1("DB")?).due(now(), &opened).await?;
        let init = Response::builder()
            .with_header("Content-Type", "application/json")?
            .into();
        let response = StringResponse::new(&batch, &init).map_err(worker::Error::from)?;
        return Ok(web_sys::Response::from(response).into());
    }

    let suffix = path.strip_prefix(CARD_PREFIX).ok_or(Problem::NotFound)?;
    if let Some(id) = suffix.strip_suffix("/review").filter(|id| is_uuid_v4(id)) {
        if request.method() != Method::Post {
            return Err(Problem::MethodNotAllowed("POST"));
        }
        let submission: ReviewSubmission =
            read_json(&mut request, MAX_REVIEW_BYTES, Problem::InvalidReview).await?;
        if !(1..=MAX_SAFE_JS_INTEGER).contains(&submission.content_version)
            || submission.schedule_version >= MAX_SAFE_JS_INTEGER
            || !is_course_version(submission.course_version)
        {
            return Err(Problem::InvalidReview);
        }
        let schedule = CardStore::new(env.d1("DB")?)
            .review(id, submission, now())
            .await?
            .ok_or(Problem::ReviewUnavailable)?;
        on_commit(WorkspaceChange::Cards {
            reviewed: Some(ReviewedCard {
                id: id.into(),
                schedule_version: schedule.schedule_version,
            }),
        });
        return Ok(Response::from_json(&schedule)?);
    }

    if !is_uuid_v4(suffix) {
        return Err(Problem::NotFound);
    }
    let id = suffix;
    if request.method() == Method::Patch {
        let edit: CardEdit =
            read_json(&mut request, MAX_CARD_EDIT_BYTES, Problem::InvalidEnvelope).await?;
        if edit.envelope.ciphertext.len() > MAX_EDIT_CIPHERTEXT_BYTES {
            return Err(Problem::TooLarge);
        }
        if !edit.envelope.is_supported()
            || !(1..MAX_SAFE_JS_INTEGER).contains(&edit.base_version)
            || !is_course_version(edit.course_version)
            || edit
                .notebook_generation
                .is_some_and(|generation| generation > MAX_SAFE_JS_INTEGER)
            || edit
                .reset_schedule_version
                .is_some_and(|version| version >= MAX_SAFE_JS_INTEGER)
        {
            return Err(Problem::InvalidEnvelope);
        }
        let store = CardStore::new(env.d1("DB")?);
        if let Some(card) = store.update(id, &edit, now()).await? {
            on_commit(WorkspaceChange::Cards { reviewed: None });
            return Ok(Response::from_json(&card)?);
        }
        if let Some(generation) = edit.notebook_generation
            && !store.notebook_generation_matches(generation).await?
        {
            return Err(Problem::NotebookChanged);
        }
        if !store.course_matches(id, edit.course_version).await? {
            return Err(Problem::CourseChanged);
        }
        return Err(Problem::CardChanged);
    }
    if request.method() != Method::Put {
        return Err(Problem::MethodNotAllowed("PUT, PATCH"));
    }

    let acceptance: Acceptance = read_json(
        &mut request,
        MAX_CARD_ACCEPT_BYTES,
        Problem::InvalidEnvelope,
    )
    .await?;
    if !acceptance.envelope.is_supported() || acceptance.notebook_generation > MAX_SAFE_JS_INTEGER {
        return Err(Problem::InvalidEnvelope);
    }
    if !is_uuid_v4(&acceptance.course_id) || !is_course_version(acceptance.course_version) {
        return Err(Problem::InvalidCourse);
    }
    let store = CardStore::new(env.d1("DB")?);
    if let Some(card) = store.insert(id, &acceptance, now()).await? {
        on_commit(WorkspaceChange::Cards { reviewed: None });
        return Ok(Response::from_json(&card)?.with_status(201));
    }
    if store.exists(id).await? {
        return Err(Problem::CardAlreadyExists);
    }
    if !store
        .notebook_generation_matches(acceptance.notebook_generation)
        .await?
    {
        return Err(Problem::NotebookChanged);
    }
    Err(Problem::CourseChanged)
}
