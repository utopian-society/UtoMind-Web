use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as BASE64URL};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use worker::{D1Database, D1PreparedStatement, Env, Error, Method, Request, Response, Result};

use crate::http::{ApiResult, Envelope, Problem, read_json, respond_no_store};
use crate::{VerifiedOwner, WorkspaceChange, serve_workspace_with_notifications};

const BOOTSTRAP_PATH: &str = "/api/auth/bootstrap";
const LOGIN_PATH: &str = "/api/auth/login";
const SESSION_PATH: &str = "/api/auth/session";
const SESSION_COOKIE: &str = "__Host-utomind-session";
const SESSION_AGE_SECONDS: u64 = 30 * 24 * 60 * 60;

/// A verified D1 session. The ID is independent of the bearer cookie and its digest.
#[derive(Deserialize, Serialize)]
pub struct OwnerSession {
    pub id: String,
    pub expires_at: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct KdfParameters {
    format: u8,
    salt: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Bootstrap {
    parameters: KdfParameters,
    login_hash: String,
    envelope: Envelope,
}

#[derive(Deserialize)]
struct LoginRecord {
    kdf_format: u8,
    kdf_salt: String,
    login_salt: String,
    login_verifier: String,
    envelope: String,
}

/// Serve the production auth and workspace APIs; report revocation only after commit.
pub async fn serve_owner_app(
    request: Request,
    env: &Env,
    now: u64,
    on_commit: impl FnOnce(WorkspaceChange),
    on_revoke: impl FnOnce(OwnerSession),
) -> Result<Response> {
    if !secure_origin(&request)? {
        return respond_no_store(Err(Problem::Forbidden));
    }
    if request.path().starts_with("/api/auth/") {
        return respond_no_store(route(request, env, now, on_revoke).await);
    }
    let session = match authenticate_owner(&request, env, now).await {
        Ok(session) => session,
        Err(_) => return respond_no_store(Err(Problem::Internal)),
    };
    if session.is_some() && needs_origin(&request) && !same_origin(&request)? {
        return respond_no_store(Err(Problem::Forbidden));
    }
    serve_workspace_with_notifications(
        request,
        env,
        session.map(|_| VerifiedOwner),
        || now,
        on_commit,
    )
    .await
}

/// Check the browser Origin on writes and on any cookie-authenticated socket upgrade.
pub fn same_origin(request: &Request) -> Result<bool> {
    if !secure_origin(request)? {
        return Ok(false);
    }
    let origin = request.url()?.origin().ascii_serialization();
    Ok(request.headers().get("Origin")?.as_deref() == Some(&origin))
}

fn secure_origin(request: &Request) -> Result<bool> {
    let url = request.url()?;
    Ok(url.scheme() == "https"
        || (url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost"))))
}

fn needs_origin(request: &Request) -> bool {
    !matches!(
        request.method(),
        Method::Get | Method::Head | Method::Options
    )
}

/// Look up a cookie's active session without exposing the bearer value or its digest.
pub async fn authenticate_owner(
    request: &Request,
    env: &Env,
    now: u64,
) -> Result<Option<OwnerSession>> {
    let token = request.headers().get("Cookie")?.and_then(|cookies| {
        cookies
            .split(';')
            .filter_map(|entry| entry.trim().split_once('='))
            .find(|(name, _)| *name == SESSION_COOKIE)
            .and_then(|(_, value)| decode::<32>(value))
    });
    let Some(token) = token else { return Ok(None) };

    env.d1("DB")?
        .prepare(
            "SELECT id, expires_at FROM owner_sessions
         WHERE token_digest = ?1 AND revoked_at IS NULL AND expires_at > ?2",
        )
        .bind(&[
            BASE64URL.encode(Sha256::digest(token)).into(),
            (now as f64).into(),
        ])?
        .first(None)
        .await
}

async fn route(
    mut request: Request,
    env: &Env,
    now: u64,
    on_revoke: impl FnOnce(OwnerSession),
) -> ApiResult<Response> {
    if needs_origin(&request) && !same_origin(&request)? {
        return Err(Problem::Forbidden);
    }
    match (request.path().as_str(), request.method()) {
        (BOOTSTRAP_PATH, Method::Post) => bootstrap(&mut request, env, now).await,
        (LOGIN_PATH, Method::Post) => login(&request, env, now).await,
        (SESSION_PATH, Method::Get) => status(&request, env, now).await,
        (SESSION_PATH, Method::Delete) => revoke(&request, env, now, on_revoke).await,
        (BOOTSTRAP_PATH | LOGIN_PATH, _) => Err(Problem::MethodNotAllowed("POST")),
        (SESSION_PATH, _) => Err(Problem::MethodNotAllowed("GET, DELETE")),
        _ => Err(Problem::NotFound),
    }
}

async fn status(request: &Request, env: &Env, now: u64) -> ApiResult<Response> {
    let session = authenticate_owner(request, env, now).await?;
    let db = env.d1("DB")?;
    if let Some(session) = session {
        let owner = login_record(&db).await?.ok_or(Problem::Internal)?;
        let envelope = owner.read_envelope()?;
        return signed_in(
            owner.into_parameters(),
            &envelope,
            &session.id,
            session.expires_at,
        );
    }
    let parameters: Option<KdfParameters> = db
        .prepare(
            "SELECT kdf_format AS format, kdf_salt AS salt FROM owner_auth WHERE singleton = 1",
        )
        .first(None)
        .await?;
    Ok(Response::from_json(&match parameters {
        Some(parameters) => json!({ "state": "signedOut", "parameters": parameters }),
        None => json!({ "state": "uninitialized" }),
    })?)
}

async fn bootstrap(request: &mut Request, env: &Env, now: u64) -> ApiResult<Response> {
    let secret = env
        .secret("OWNER_BOOTSTRAP_SECRET")
        .map_err(|_| Problem::Unauthorized)?
        .to_string();
    let supplied = bearer(request)?.ok_or(Problem::Unauthorized)?;
    if !is_bootstrap_secret(&secret) || !bool::from(secret.as_bytes().ct_eq(supplied.as_bytes())) {
        return Err(Problem::Unauthorized);
    }

    let setup: Bootstrap = read_json(request, 1024, Problem::InvalidEnvelope).await?;
    let login_hash = decode::<32>(&setup.login_hash).ok_or(Problem::InvalidEnvelope)?;
    if setup.parameters.format != 1
        || decode::<16>(&setup.parameters.salt).is_none()
        || setup.envelope.format != 1
        || decode::<12>(&setup.envelope.nonce).is_none()
        || decode::<48>(&setup.envelope.ciphertext).is_none()
    {
        return Err(Problem::InvalidEnvelope);
    }

    let db = env.d1("DB")?;
    let salt = random_bytes::<16>()?;
    let verifier = BASE64URL.encode(login_verifier(&salt, &login_hash));
    let salt = BASE64URL.encode(salt);
    let envelope = serde_json::to_string(&setup.envelope).map_err(|_| Problem::Internal)?;
    let new_session = NewSession::generate(now)?;
    let create_owner = db
        .prepare(
            "INSERT INTO owner_auth (singleton, kdf_format, kdf_salt, login_salt, login_verifier, envelope)
             VALUES (1, ?1, ?2, ?3, ?4, ?5) ON CONFLICT (singleton) DO NOTHING",
        )
        .bind(&[
            setup.parameters.format.into(),
            setup.parameters.salt.as_str().into(),
            salt.as_str().into(),
            verifier.into(),
            envelope.into(),
        ])?;
    // The session belongs only to this attempt's singleton insert. Both writes commit together.
    let create_session = new_session.insert(&db, Some(&salt))?;
    let results = db.batch(vec![create_owner, create_session]).await?;
    let initialized = results.first().ok_or(Problem::Internal)?.meta()?;
    if initialized.and_then(|meta| meta.changes) != Some(1) {
        return Err(Problem::OwnerAlreadyInitialized);
    }

    new_session.respond(setup.parameters, &setup.envelope, 201)
}

async fn login(request: &Request, env: &Env, now: u64) -> ApiResult<Response> {
    let login_hash = bearer(request)?
        .and_then(|value| decode::<32>(&value))
        .ok_or(Problem::Unauthorized)?;
    let db = env.d1("DB")?;
    let owner = login_record(&db).await?.ok_or(Problem::Unauthorized)?;
    let salt = decode::<16>(&owner.login_salt).ok_or(Problem::Internal)?;
    let verifier = decode::<32>(&owner.login_verifier).ok_or(Problem::Internal)?;
    if !bool::from(verifier.ct_eq(&login_verifier(&salt, &login_hash))) {
        return Err(Problem::Unauthorized);
    }

    let envelope = owner.read_envelope()?;
    let new_session = NewSession::generate(now)?;
    new_session.insert(&db, None)?.run().await?;
    new_session.respond(owner.into_parameters(), &envelope, 200)
}

async fn revoke(
    request: &Request,
    env: &Env,
    now: u64,
    on_revoke: impl FnOnce(OwnerSession),
) -> ApiResult<Response> {
    if let Some(session) = authenticate_owner(request, env, now).await? {
        let revoked: Option<String> = env
            .d1("DB")?
            .prepare(
                "UPDATE owner_sessions SET revoked_at = ?2
             WHERE id = ?1 AND revoked_at IS NULL AND expires_at > ?2 RETURNING id",
            )
            .bind(&[session.id.as_str().into(), (now as f64).into()])?
            .first(Some("id"))
            .await?;
        if revoked.is_some() {
            on_revoke(session);
        }
    }
    let mut response = Response::empty()?.with_status(204);
    set_session_cookie(&mut response, "", 0)?;
    Ok(response)
}

fn bearer(request: &Request) -> Result<Option<String>> {
    Ok(request
        .headers()
        .get("Authorization")?
        .and_then(|value| value.strip_prefix("Bearer ").map(str::to_owned)))
}

fn is_bootstrap_secret(secret: &str) -> bool {
    secret.len() == 64
        && secret
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn decode<const LEN: usize>(value: &str) -> Option<[u8; LEN]> {
    if value.len() != (LEN * 8).div_ceil(6) {
        return None;
    }
    let mut bytes = [0; LEN];
    let written = BASE64URL.decode_slice(value, &mut bytes).ok()?;
    (written == LEN).then_some(bytes)
}

fn random_bytes<const LEN: usize>() -> Result<[u8; LEN]> {
    let mut bytes = [0; LEN];
    getrandom::fill(&mut bytes)
        .map_err(|_| Error::RustError("Secure randomness unavailable".into()))?;
    Ok(bytes)
}

fn login_verifier(salt: &[u8; 16], login_hash: &[u8; 32]) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(b"UtoMind owner login verifier v1\0");
    hash.update(salt);
    hash.update(login_hash);
    hash.finalize().into()
}

async fn login_record(db: &D1Database) -> Result<Option<LoginRecord>> {
    db.prepare(
        "SELECT kdf_format, kdf_salt, login_salt, login_verifier, envelope FROM owner_auth WHERE singleton = 1",
    )
    .first(None)
    .await
}

impl LoginRecord {
    fn read_envelope(&self) -> ApiResult<Envelope> {
        serde_json::from_str(&self.envelope).map_err(|_| Problem::Internal)
    }

    fn into_parameters(self) -> KdfParameters {
        KdfParameters {
            format: self.kdf_format,
            salt: self.kdf_salt,
        }
    }
}

struct NewSession {
    id: String,
    token: [u8; 32],
    expires_at: u64,
}

impl NewSession {
    fn generate(now: u64) -> Result<Self> {
        Ok(Self {
            id: BASE64URL.encode(random_bytes::<16>()?),
            token: random_bytes()?,
            expires_at: now + SESSION_AGE_SECONDS * 1000,
        })
    }

    fn insert(&self, db: &D1Database, bootstrap_salt: Option<&str>) -> Result<D1PreparedStatement> {
        let mut bindings = vec![
            self.id.as_str().into(),
            BASE64URL.encode(Sha256::digest(self.token)).into(),
            (self.expires_at as f64).into(),
        ];
        let statement = if let Some(salt) = bootstrap_salt {
            bindings.push(salt.into());
            db.prepare(
                "INSERT INTO owner_sessions (id, token_digest, expires_at)
                        SELECT ?1, ?2, ?3 FROM owner_auth WHERE singleton = 1 AND login_salt = ?4",
            )
        } else {
            db.prepare(
                "INSERT INTO owner_sessions (id, token_digest, expires_at) VALUES (?1, ?2, ?3)",
            )
        };
        statement.bind(&bindings)
    }

    fn respond(
        self,
        parameters: KdfParameters,
        envelope: &Envelope,
        status: u16,
    ) -> ApiResult<Response> {
        let mut response =
            signed_in(parameters, envelope, &self.id, self.expires_at)?.with_status(status);
        set_session_cookie(
            &mut response,
            &BASE64URL.encode(self.token),
            SESSION_AGE_SECONDS,
        )?;
        Ok(response)
    }
}

fn signed_in(
    parameters: KdfParameters,
    envelope: &Envelope,
    session_id: &str,
    expires_at: u64,
) -> ApiResult<Response> {
    Ok(Response::from_json(&json!({
        "state": "signedIn", "parameters": parameters, "envelope": envelope,
        "sessionId": session_id, "expiresAt": expires_at,
    }))?)
}

fn set_session_cookie(response: &mut Response, token: &str, max_age: u64) -> Result<()> {
    response.headers_mut().set(
        "Set-Cookie",
        &format!(
            "{SESSION_COOKIE}={token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age={max_age}"
        ),
    )
}
