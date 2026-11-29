use crate::ai_relay::{Failure, RelayPolicy, is_commitment};
use crate::http::{ApiResult, Envelope, MAX_SAFE_JS_INTEGER, Problem, read_json};
use crate::{VerifiedOwner, WorkspaceChange};
use serde::Deserialize;
use serde_json::json;
use worker::{Env, Method, Request, Response, wasm_bindgen::JsValue};

const PATH: &str = "/api/ai-settings";
const CONSENT_PATH: &str = "/api/ai-settings/consent";
const MAX_SETTINGS_BYTES: usize = 16 * 1024;
// Version the disclosure together with web/src/lib/ai-settings.ts.
pub(crate) const DISCLOSURE_SCOPE: u16 = 1;

#[derive(Deserialize)]
struct SettingsState {
    version: Option<u64>,
    envelope: Option<String>,
    consent_destination: Option<String>,
    consent_scope: Option<u16>,
    draft_destination: Option<String>,
    draft_scope: Option<u16>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Consent {
    destination: String,
    scope: u16,
}

impl Consent {
    fn is_current(&self) -> bool {
        self.scope == DISCLOSURE_SCOPE && is_commitment(&self.destination)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SettingsWrite {
    base_version: u64,
    envelope: Envelope,
    consent: Option<Consent>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DraftConsent {
    base_version: u64,
    consent: Consent,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Withdrawal {
    base_version: u64,
    draft: Option<Consent>,
}

pub(crate) fn matches(path: &str) -> bool {
    matches!(path, PATH | CONSENT_PATH)
}

pub(crate) async fn route(
    mut request: Request,
    env: &Env,
    _owner: VerifiedOwner,
    on_commit: impl FnOnce(WorkspaceChange),
) -> ApiResult<Response> {
    match (request.path().as_str(), request.method()) {
        (PATH, Method::Get) => load(&request, env).await,
        (PATH, Method::Put) => version_response(save(&mut request, env).await?, on_commit),
        (CONSENT_PATH, Method::Post) => approve_draft(&mut request, env).await,
        (CONSENT_PATH, Method::Delete) => withdraw(&mut request, env, on_commit).await,
        (PATH, _) => Err(Problem::MethodNotAllowed("GET, PUT")),
        _ => Err(Problem::MethodNotAllowed("POST, DELETE")),
    }
}

async fn load(request: &Request, env: &Env) -> ApiResult<Response> {
    let stored: SettingsState = env
        .d1("DB")?
        .prepare(
            "SELECT saved.version, saved.envelope, saved.consent_destination, saved.consent_scope,
                    draft.destination AS draft_destination, draft.scope AS draft_scope
             FROM (SELECT 1 AS singleton) AS owner
             LEFT JOIN ai_settings AS saved ON saved.singleton = owner.singleton
             LEFT JOIN ai_relay_draft AS draft ON draft.singleton = owner.singleton
                    AND draft.base_version = COALESCE(saved.version, 0)",
        )
        .first(None)
        .await?
        .ok_or(Problem::Internal)?;
    let body = match stored.version {
        Some(version) => {
            let envelope: Envelope =
                serde_json::from_str(stored.envelope.as_deref().ok_or(Problem::Internal)?)
                    .map_err(|_| Problem::Internal)?;
            let consent = stored
                .consent_destination
                .zip(stored.consent_scope)
                .map(|(destination, scope)| json!({ "destination": destination, "scope": scope }));
            json!({ "version": version, "envelope": envelope, "consent": consent })
        }
        None => json!(null),
    };
    let mut response = Response::from_json(&body)?;
    if RelayPolicy::for_request(env, request).is_some() {
        response
            .headers_mut()
            .set("X-UtoMind-AI-Relay", "enabled")?;
    }
    if let Some((destination, scope)) = stored.draft_destination.zip(stored.draft_scope) {
        response
            .headers_mut()
            .set("X-UtoMind-AI-Draft", &format!("{scope}:{destination}"))?;
    }
    Ok(response)
}

async fn save(request: &mut Request, env: &Env) -> ApiResult<Option<u64>> {
    let write: SettingsWrite =
        read_json(request, MAX_SETTINGS_BYTES, Problem::InvalidEnvelope).await?;
    if !write.envelope.is_supported()
        || write.base_version >= MAX_SAFE_JS_INTEGER
        || write
            .consent
            .as_ref()
            .is_some_and(|consent| !consent.is_current())
    {
        return Err(Problem::InvalidEnvelope);
    }
    let (destination, scope) = match write.consent {
        Some(consent) => (consent.destination.into(), consent.scope.into()),
        None => (JsValue::NULL, JsValue::NULL),
    };
    let envelope = serde_json::to_string(&write.envelope).map_err(|_| Problem::Internal)?;
    // One write compares the settings version and any consent before promoting a draft.
    Ok(env
        .d1("DB")?
        .prepare(
            "INSERT INTO ai_settings (singleton, version, envelope, consent_destination, consent_scope)
             SELECT 1, ?1 + 1, ?2, ?3, ?4
             WHERE ?1 = COALESCE((SELECT version FROM ai_settings WHERE singleton = 1), 0)
               AND (?3 IS NULL
                    OR EXISTS (SELECT 1 FROM ai_settings WHERE singleton = 1
                               AND consent_destination = ?3 AND consent_scope = ?4)
                    OR EXISTS (SELECT 1 FROM ai_relay_draft WHERE singleton = 1 AND base_version = ?1
                               AND destination = ?3 AND scope = ?4))
             ON CONFLICT(singleton) DO UPDATE SET version = excluded.version, envelope = excluded.envelope,
                consent_destination = excluded.consent_destination, consent_scope = excluded.consent_scope
             RETURNING version",
        )
        .bind(&[(write.base_version as f64).into(), envelope.into(), destination, scope])?
        .first::<u64>(Some("version"))
        .await?)
}

async fn approve_draft(request: &mut Request, env: &Env) -> ApiResult<Response> {
    if RelayPolicy::for_request(env, request).is_none() {
        return Err(Failure::Unavailable.into());
    }
    let draft: DraftConsent = read_json(request, 512, Failure::InvalidRequest.into()).await?;
    if !draft.consent.is_current() || draft.base_version >= MAX_SAFE_JS_INTEGER {
        return Err(Failure::InvalidRequest.into());
    }
    // A single pending draft is sufficient for the sole owner. It never changes saved consent.
    let approved = env
        .d1("DB")?
        .prepare(
            "INSERT INTO ai_relay_draft (singleton, base_version, destination, scope)
             SELECT 1, ?1, ?2, ?3
             WHERE ?1 = COALESCE((SELECT version FROM ai_settings WHERE singleton = 1), 0)
             ON CONFLICT(singleton) DO UPDATE SET base_version = excluded.base_version,
                destination = excluded.destination, scope = excluded.scope
             RETURNING singleton",
        )
        .bind(&[
            (draft.base_version as f64).into(),
            draft.consent.destination.into(),
            draft.consent.scope.into(),
        ])?
        .first::<u8>(Some("singleton"))
        .await?;
    if approved.is_none() {
        return Err(Failure::SettingsChanged.into());
    }
    Ok(Response::empty()?.with_status(204))
}

async fn withdraw(
    request: &mut Request,
    env: &Env,
    on_commit: impl FnOnce(WorkspaceChange),
) -> ApiResult<Response> {
    let write: Withdrawal = read_json(request, 512, Failure::InvalidRequest.into()).await?;
    if write.base_version >= MAX_SAFE_JS_INTEGER {
        return Err(Failure::InvalidRequest.into());
    }
    if let Some(draft) = write.draft {
        return withdraw_draft(env, write.base_version, draft).await;
    }
    if write.base_version == 0 {
        return Err(Failure::InvalidRequest.into());
    }
    let version = env
        .d1("DB")?
        .prepare(
            "UPDATE ai_settings SET version = version + 1, consent_destination = NULL, consent_scope = NULL
             WHERE singleton = 1 AND version = ?1 AND consent_scope IS NOT NULL RETURNING version",
        )
        .bind(&[(write.base_version as f64).into()])?
        .first::<u64>(Some("version"))
        .await?;
    version_response(version, on_commit)
}

async fn withdraw_draft(env: &Env, base_version: u64, draft: Consent) -> ApiResult<Response> {
    if !is_commitment(&draft.destination) || draft.scope == 0 {
        return Err(Failure::InvalidRequest.into());
    }
    // A new grant can replace this draft at the same base version, or a save can promote it.
    // Compare the exact grant and the current settings version in the deletion itself.
    let withdrawn = env
        .d1("DB")?
        .prepare(
            "DELETE FROM ai_relay_draft
             WHERE singleton = 1 AND base_version = ?1 AND destination = ?2 AND scope = ?3
               AND ?1 = COALESCE((SELECT version FROM ai_settings WHERE singleton = 1), 0)
             RETURNING singleton",
        )
        .bind(&[
            (base_version as f64).into(),
            draft.destination.into(),
            draft.scope.into(),
        ])?
        .first::<u8>(Some("singleton"))
        .await?;
    if withdrawn.is_none() {
        return Err(Failure::SettingsChanged.into());
    }
    Ok(Response::empty()?.with_status(204))
}

fn version_response(
    version: Option<u64>,
    on_commit: impl FnOnce(WorkspaceChange),
) -> ApiResult<Response> {
    let version = version.ok_or(Failure::SettingsChanged)?;
    on_commit(WorkspaceChange::AiSettings { version });
    Ok(Response::from_json(&json!({ "version": version }))?)
}

pub(crate) async fn authorize_relay(
    env: &Env,
    version: u64,
    destination: &str,
    draft: bool,
) -> ApiResult<()> {
    // Use D1 directly (primary), with the latest version and grant in the same read.
    let allowed = env
        .d1("DB")?
        .prepare(
            "SELECT CASE WHEN ?1 != COALESCE((SELECT version FROM ai_settings WHERE singleton = 1), 0) THEN 0
                    WHEN ?4 = 1 THEN EXISTS (SELECT 1 FROM ai_relay_draft WHERE singleton = 1
                        AND base_version = ?1 AND destination = ?2 AND scope = ?3)
                    ELSE EXISTS (SELECT 1 FROM ai_settings WHERE singleton = 1
                        AND consent_destination = ?2 AND consent_scope = ?3) END AS allowed",
        )
        .bind(&[(version as f64).into(), destination.into(), DISCLOSURE_SCOPE.into(), u8::from(draft).into()])?
        .first::<u8>(Some("allowed"))
        .await?;
    if allowed != Some(1) {
        return Err(Failure::ConsentRequired.into());
    }
    Ok(())
}
