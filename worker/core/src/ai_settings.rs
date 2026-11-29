use crate::VerifiedOwner;
use crate::http::{ApiResult, Envelope, MAX_SAFE_JS_INTEGER, Problem, read_json};
use serde::Deserialize;
use serde_json::json;
use worker::{Env, Method, Request, Response};

pub(crate) const PATH: &str = "/api/ai-settings";
const MAX_SETTINGS_BYTES: usize = 16 * 1024;

#[derive(Deserialize)]
struct StoredSettings {
    version: u64,
    envelope: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SettingsWrite {
    base_version: u64,
    envelope: Envelope,
}

pub(crate) async fn route(
    mut request: Request,
    env: &Env,
    _owner: VerifiedOwner,
) -> ApiResult<Response> {
    match request.method() {
        Method::Get => {
            let stored: Option<StoredSettings> = env
                .d1("DB")?
                .prepare("SELECT version, envelope FROM ai_settings WHERE singleton = 1")
                .first(None)
                .await?;
            let Some(stored) = stored else {
                return Ok(Response::from_json(&json!(null))?);
            };
            let envelope: Envelope =
                serde_json::from_str(&stored.envelope).map_err(|_| Problem::Internal)?;
            Ok(Response::from_json(
                &json!({ "version": stored.version, "envelope": envelope }),
            )?)
        }
        Method::Put => {
            let write: SettingsWrite =
                read_json(&mut request, MAX_SETTINGS_BYTES, Problem::InvalidEnvelope).await?;
            if !write.envelope.is_supported() || write.base_version >= MAX_SAFE_JS_INTEGER {
                return Err(Problem::InvalidEnvelope);
            }
            let envelope = serde_json::to_string(&write.envelope).map_err(|_| Problem::Internal)?;
            let db = env.d1("DB")?;
            let statement = if write.base_version == 0 {
                db.prepare(
                    "INSERT INTO ai_settings (singleton, version, envelope) VALUES (1, 1, ?1)
                     ON CONFLICT(singleton) DO NOTHING RETURNING version",
                )
                .bind(&[envelope.into()])?
            } else {
                db.prepare(
                    "UPDATE ai_settings SET version = version + 1, envelope = ?1
                     WHERE singleton = 1 AND version = ?2 RETURNING version",
                )
                .bind(&[envelope.into(), (write.base_version as f64).into()])?
            };
            let version = statement.first::<u64>(Some("version")).await?;
            match version {
                Some(version) => Ok(Response::from_json(&json!({ "version": version }))?),
                None => Ok(
                    Response::from_json(&json!({ "error": "ai_settings_changed" }))?
                        .with_status(409),
                ),
            }
        }
        _ => Err(Problem::MethodNotAllowed("GET, PUT")),
    }
}
