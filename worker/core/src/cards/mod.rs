mod store;

use crate::VerifiedOwner;
use crate::http::{ApiResult, Envelope, MAX_SAFE_JS_INTEGER, Problem, is_uuid_v4, read_json};
use serde::Deserialize;
use serde_json::json;
use store::CardStore;
use worker::{Env, Method, Request, Response};

const CARDS_PATH: &str = "/api/cards";
const CARD_PREFIX: &str = "/api/cards/";
const MAX_ACCEPTANCE_BYTES: usize = 256 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Acceptance {
    envelope: Envelope,
    notebook_generation: u64,
}

pub(crate) fn matches(path: &str) -> bool {
    path == CARDS_PATH || path.starts_with(CARD_PREFIX)
}

pub(crate) async fn route(
    mut request: Request,
    env: &Env,
    _owner: VerifiedOwner,
) -> ApiResult<Response> {
    let path = request.path();
    if path == CARDS_PATH {
        if request.method() != Method::Get {
            return Err(Problem::MethodNotAllowed("GET"));
        }
        let cards = CardStore::new(env.d1("DB")?).list().await?;
        return Ok(Response::from_json(&json!({ "cards": cards }))?);
    }

    let id = path
        .strip_prefix(CARD_PREFIX)
        .filter(|id| is_uuid_v4(id))
        .ok_or(Problem::NotFound)?;
    if request.method() != Method::Put {
        return Err(Problem::MethodNotAllowed("PUT"));
    }

    let acceptance: Acceptance =
        read_json(&mut request, MAX_ACCEPTANCE_BYTES, Problem::InvalidEnvelope).await?;
    if !acceptance.envelope.is_supported() || acceptance.notebook_generation > MAX_SAFE_JS_INTEGER {
        return Err(Problem::InvalidEnvelope);
    }
    let store = CardStore::new(env.d1("DB")?);
    if let Some(card) = store
        .insert(id, &acceptance.envelope, acceptance.notebook_generation)
        .await?
    {
        return Ok(Response::from_json(&card)?.with_status(201));
    }
    if store.exists(id).await? {
        return Err(Problem::CardAlreadyExists);
    }
    Err(Problem::NotebookChanged)
}
