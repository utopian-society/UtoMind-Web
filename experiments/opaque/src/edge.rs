use std::cell::{Cell, OnceCell};

use futures_util::StreamExt;
use opaque_ke::{
    CredentialFinalization, CredentialRequest, RegistrationRequest, RegistrationUpload,
    ServerLogin, ServerLoginParameters, ServerRegistration, ServerSetup,
};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use worker::{D1Database, Env, Method, Request, Response, event};
use zeroize::{Zeroize, Zeroizing};

use crate::{CONTEXT, LabSuite};

const FIXTURE_ID: &[u8] = b"utomind-opaque-lab/v1/fixture";
const MAX_BODY: usize = 4096;

thread_local! {
    static SETUP: OnceCell<Result<ServerSetup<LabSuite>>> = const { OnceCell::new() };
    static ISOLATE: (String, Cell<bool>) = (random_hex::<12>(), Cell::new(false));
}

#[derive(Clone, Copy)]
enum Fault {
    Invalid,
    Unauthorized,
    MissingFixture,
    AlreadyRegistered,
    Internal,
}

impl Fault {
    fn response(self) -> worker::Result<Response> {
        let (status, message) = match self {
            Self::Invalid => (400, "invalid message"),
            Self::Unauthorized => (401, "authentication failed"),
            Self::MissingFixture => (404, "register a test fixture first"),
            Self::AlreadyRegistered => (409, "fixture already registered"),
            Self::Internal => (500, "test fixture unavailable"),
        };
        Response::error(message, status)
    }
}

impl From<worker::Error> for Fault {
    fn from(_: worker::Error) -> Self {
        Self::Internal
    }
}

type Result<T> = std::result::Result<T, Fault>;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Message {
    message: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Sealed {
    wrap_iv: String,
    wrapped_key: String,
    content_iv: String,
    ciphertext: String,
}

impl Sealed {
    fn valid(&self) -> bool {
        is_hex(&self.wrap_iv, 12)
            && is_hex(&self.wrapped_key, 32 + 16)
            && is_hex(&self.content_iv, 12)
            && (17..=512 + 16).contains(&(self.ciphertext.len() / 2))
            && is_hex(&self.ciphertext, self.ciphertext.len() / 2)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Register {
    message: String,
    sealed: Sealed,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Exchange {
    challenge: String,
    message: String,
}

#[event(fetch)]
pub async fn fetch(mut request: Request, env: Env, _: worker::Context) -> worker::Result<Response> {
    let path = request.path();
    let is_post = request.method() == Method::Post;
    let sample = (is_post && path.starts_with("/api/")).then(mark_isolate);
    let mut response = if !is_post {
        Response::error("POST required", 405)?
    } else {
        match dispatch(&path, &mut request, &env).await {
            Ok(response) => response,
            Err(fault) => fault.response()?,
        }
    };
    response.headers_mut().set("Cache-Control", "no-store")?;
    response
        .headers_mut()
        .set("X-Content-Type-Options", "nosniff")?;
    if let Some((isolate, first)) = sample {
        response
            .headers_mut()
            .set("X-Opaque-Lab-Isolate", &isolate)?;
        response.headers_mut().set("X-Opaque-Lab-First", first)?;
    }
    Ok(response)
}

fn mark_isolate() -> (String, &'static str) {
    let (id, first) = ISOLATE.with(|(id, seen)| {
        let first = if seen.replace(true) { "0" } else { "1" };
        (id.clone(), first)
    });
    // Emit before protocol work, so an interrupted invocation can still be classified.
    worker::console_log!("opaque-lab isolate={id} first={first}");
    (id, first)
}

async fn dispatch(path: &str, request: &mut Request, env: &Env) -> Result<Response> {
    match path {
        "/api/registration/start" => {
            let input: Message = read(request).await?;
            let request = RegistrationRequest::deserialize(&decode(&input.message)?)
                .map_err(|_| Fault::Invalid)?;
            let output = with_setup(env, |setup| {
                ServerRegistration::start(setup, request, FIXTURE_ID).map_err(|_| Fault::Invalid)
            })?;
            Ok(Response::from_json(&Message {
                message: hex::encode(output.message.serialize()),
            })?)
        }
        "/api/registration/finish" => register(env.d1("LAB_DB")?, read(request).await?).await,
        "/api/login/start" => login_start(env, read(request).await?).await,
        "/api/login/finish" => login_finish(env.d1("LAB_DB")?, read(request).await?).await,
        _ => Ok(Response::error("not found", 404)?),
    }
}

async fn register(db: D1Database, input: Register) -> Result<Response> {
    let upload = RegistrationUpload::<LabSuite>::deserialize(&decode(&input.message)?)
        .map_err(|_| Fault::Invalid)?;
    if !input.sealed.valid() {
        return Err(Fault::Invalid);
    }
    let record = hex::encode(ServerRegistration::finish(upload).serialize());
    let sealed = serde_json::to_string(&input.sealed).map_err(|_| Fault::Internal)?;
    let inserted = db
        .prepare("INSERT OR IGNORE INTO fixture (id, record, sealed) VALUES (1, ?, ?) RETURNING id")
        .bind(&[record.into(), sealed.into()])?
        .first::<u32>(Some("id"))
        .await?;
    if inserted.is_none() {
        return Err(Fault::AlreadyRegistered);
    }
    Ok(Response::empty()?.with_status(201))
}

async fn login_start(env: &Env, input: Message) -> Result<Response> {
    let request =
        CredentialRequest::deserialize(&decode(&input.message)?).map_err(|_| Fault::Invalid)?;
    let db = env.d1("LAB_DB")?;
    let record = db
        .prepare("SELECT record FROM fixture WHERE id = 1")
        .first::<String>(Some("record"))
        .await?
        .ok_or(Fault::MissingFixture)?;
    let record =
        ServerRegistration::deserialize(&hex::decode(record).map_err(|_| Fault::Internal)?)
            .map_err(|_| Fault::Internal)?;
    let output = with_setup(env, |setup| {
        ServerLogin::start(
            &mut OsRng,
            setup,
            Some(record),
            request,
            FIXTURE_ID,
            login_parameters(),
        )
        .map_err(|_| Fault::Invalid)
    })?;
    let challenge = random_hex::<16>();
    let state = hex::encode(output.state.serialize());
    db.batch(vec![
        db.prepare("DELETE FROM pending_login WHERE expires_at <= unixepoch()"),
        db.prepare("INSERT INTO pending_login (challenge, state, expires_at) VALUES (?, ?, unixepoch() + 300)")
            .bind(&[challenge.clone().into(), state.into()])?,
    ])
    .await?;
    Ok(Response::from_json(&Exchange {
        challenge,
        message: hex::encode(output.message.serialize()),
    })?)
}

async fn login_finish(db: D1Database, input: Exchange) -> Result<Response> {
    if !is_hex(&input.challenge, 16) {
        return Err(Fault::Invalid);
    }
    let proof = CredentialFinalization::<LabSuite>::deserialize(&decode(&input.message)?)
        .map_err(|_| Fault::Invalid)?;
    let pending = db
        .prepare("DELETE FROM pending_login WHERE challenge = ? AND expires_at > unixepoch() RETURNING state")
        .bind(&[input.challenge.into()])?
        .first::<String>(Some("state"))
        .await?
        .ok_or(Fault::Unauthorized)?;
    let encoded = Zeroizing::new(pending);
    let pending = Zeroizing::new(hex::decode(encoded.as_bytes()).map_err(|_| Fault::Internal)?);
    let state = ServerLogin::deserialize(&pending).map_err(|_| Fault::Internal)?;
    worker::console_log!("opaque-lab verify-ke3");
    let mut verified = state
        .finish(proof, login_parameters())
        .map_err(|_| Fault::Unauthorized)?;
    verified.session_key.zeroize();

    let sealed = db
        .prepare("SELECT sealed FROM fixture WHERE id = 1")
        .first::<String>(Some("sealed"))
        .await?
        .ok_or(Fault::Internal)?;
    Ok(Response::from_json(
        &serde_json::from_str::<Sealed>(&sealed).map_err(|_| Fault::Internal)?,
    )?)
}

fn login_parameters() -> ServerLoginParameters<'static, 'static> {
    ServerLoginParameters {
        context: Some(CONTEXT),
        ..Default::default()
    }
}

fn with_setup<T>(env: &Env, run: impl FnOnce(&ServerSetup<LabSuite>) -> Result<T>) -> Result<T> {
    // Wrangler secrets are fixed for the lifetime of this Worker version/isolate.
    SETUP.with(|cell| {
        let setup = cell.get_or_init(|| {
            let secret = Zeroizing::new(env.secret("OPAQUE_SERVER_SETUP")?.to_string());
            let bytes =
                Zeroizing::new(hex::decode(secret.as_bytes()).map_err(|_| Fault::Internal)?);
            ServerSetup::deserialize(&bytes).map_err(|_| Fault::Internal)
        });
        match setup {
            Ok(setup) => run(setup),
            Err(fault) => Err(*fault),
        }
    })
}

async fn read<T: DeserializeOwned>(request: &mut Request) -> Result<T> {
    if request.headers().get("Content-Type")?.as_deref() != Some("application/json") {
        return Err(Fault::Invalid);
    }
    let mut body = Vec::new();
    let mut stream = request.stream().map_err(|_| Fault::Invalid)?;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| Fault::Invalid)?;
        if chunk.len() > MAX_BODY - body.len() {
            return Err(Fault::Invalid);
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| Fault::Invalid)
}

fn decode(text: &str) -> Result<Vec<u8>> {
    hex::decode(text).map_err(|_| Fault::Invalid)
}

fn is_hex(text: &str, bytes: usize) -> bool {
    text.len() == bytes * 2 && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn random_hex<const N: usize>() -> String {
    let mut bytes = [0; N];
    OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}
