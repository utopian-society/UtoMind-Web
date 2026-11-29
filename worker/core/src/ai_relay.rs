use crate::VerifiedOwner;
use crate::ai_settings::authorize_relay;
use crate::http::{ApiResult, MAX_SAFE_JS_INTEGER, Problem, read_json};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use worker::{
    CacheMode, Env, Fetch, Headers, Method, Request, RequestInit, RequestRedirect, Response, Url,
    url::Host,
};

const MODELS_PATH: &str = "/api/ai-relay/models";
const COMPLETION_PATH: &str = "/api/ai-relay/completions";
const GRANT_HEADER: &str = "X-UtoMind-AI-Grant";
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

#[derive(Clone, Copy)]
pub(crate) enum Failure {
    InvalidRequest,
    InvalidDestination,
    AppDestination,
    Unavailable,
    SettingsChanged,
    ConsentRequired,
    NoUpstreamResponse,
    UpstreamHttp(u16),
    UpstreamJson(u16),
    UpstreamFormat(u16),
}

impl From<Failure> for Problem {
    fn from(failure: Failure) -> Self {
        Self::Ai(failure)
    }
}

impl Failure {
    pub(crate) fn into_response(self) -> worker::Result<Response> {
        let (status, error, upstream_status) = match self {
            Self::InvalidRequest => (400, "invalid_ai_request", None),
            Self::InvalidDestination => (400, "invalid_ai_destination", None),
            Self::AppDestination => (400, "ai_destination_is_app", None),
            Self::Unavailable => (503, "ai_relay_unavailable", None),
            Self::SettingsChanged => (409, "ai_settings_changed", None),
            Self::ConsentRequired => (403, "ai_consent_required", None),
            Self::NoUpstreamResponse => (502, "ai_upstream_unavailable", None),
            Self::UpstreamHttp(status) => (502, "ai_upstream_http", Some(status)),
            Self::UpstreamJson(status) => (502, "ai_upstream_json", Some(status)),
            Self::UpstreamFormat(status) => (502, "ai_upstream_format", Some(status)),
        };
        let body = match upstream_status {
            Some(status) => json!({ "error": error, "upstreamStatus": status }),
            None => json!({ "error": error }),
        };
        Ok(Response::from_json(&body)?.with_status(status))
    }
}

pub(crate) struct RelayPolicy {
    app_hosts: Vec<String>,
}

impl RelayPolicy {
    pub(crate) fn for_request(env: &Env, request: &Request) -> Option<Self> {
        if env.var("AI_RELAY_ENABLED").ok()?.to_string() != "true" {
            return None;
        }
        let app_hosts = env
            .var("AI_RELAY_APP_HOSTS")
            .ok()?
            .to_string()
            .split(',')
            .map(|host| host.trim().trim_end_matches('.').to_ascii_lowercase())
            .collect();
        let policy = Self { app_hosts };
        policy
            .is_app_host(request.url().ok()?.host_str()?)
            .then_some(policy)
    }

    fn is_app_host(&self, host: &str) -> bool {
        let host = host.trim_end_matches('.');
        self.app_hosts
            .iter()
            .any(|app| host.eq_ignore_ascii_case(app))
    }

    fn validate_destination(&self, address: &str) -> Result<(), Failure> {
        let url = Url::parse(address).map_err(|_| Failure::InvalidDestination)?;
        let host = url.host_str().ok_or(Failure::InvalidDestination)?;
        if self.is_app_host(host) {
            return Err(Failure::AppDestination);
        }
        if url.scheme() != "https"
            || !matches!(url.host(), Some(Host::Domain(_)))
            || !host.contains('.')
            || host.ends_with('.')
            || [".localhost", ".local", ".internal", ".home.arpa"]
                .iter()
                .any(|suffix| host.ends_with(suffix))
            || host == "home.arpa"
            || !host.split('.').all(valid_dns_label)
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || address.len() > 2048
            || address
                != format!(
                    "{}{}",
                    url.origin().ascii_serialization(),
                    url.path().trim_end_matches('/')
                )
        {
            return Err(Failure::InvalidDestination);
        }
        // This only validates the URL. Actual DNS and same-zone egress rely on the
        // public global fetch in wrangler.toml and its deployment acceptance.
        Ok(())
    }
}

fn valid_dns_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 63
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

pub(crate) fn is_commitment(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

struct Grant<'a> {
    version: u64,
    destination: &'a str,
    draft: bool,
}

impl<'a> Grant<'a> {
    fn parse(header: &'a str, models: bool) -> Result<Self, Failure> {
        let (kind, rest) = header.split_once(':').ok_or(Failure::ConsentRequired)?;
        let (version, destination) = rest.split_once(':').ok_or(Failure::ConsentRequired)?;
        let version = version
            .parse::<u64>()
            .map_err(|_| Failure::ConsentRequired)?;
        let draft = match kind {
            "draft" if models => true,
            "saved" if version > 0 => false,
            _ => return Err(Failure::ConsentRequired),
        };
        if version > MAX_SAFE_JS_INTEGER || !is_commitment(destination) {
            return Err(Failure::ConsentRequired);
        }
        Ok(Self {
            version,
            destination,
            draft,
        })
    }

    async fn authorize(&self, env: &Env) -> ApiResult<()> {
        authorize_relay(env, self.version, self.destination, self.draft).await
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RelayInput {
    base_url: String,
    api_key: String,
    salt: String,
    completion: Option<Completion>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Completion {
    model: String,
    prompt: String,
}

pub(crate) fn matches(path: &str) -> bool {
    matches!(path, MODELS_PATH | COMPLETION_PATH)
}

pub(crate) async fn route(
    mut request: Request,
    env: &Env,
    _owner: VerifiedOwner,
) -> ApiResult<Response> {
    if !matches!(request.method(), Method::Head | Method::Post) {
        return Err(Problem::MethodNotAllowed("HEAD, POST"));
    }
    let policy = RelayPolicy::for_request(env, &request).ok_or(Failure::Unavailable)?;
    let models = request.path() == MODELS_PATH;
    let header = request
        .headers()
        .get(GRANT_HEADER)?
        .ok_or(Failure::ConsentRequired)?;
    let grant = Grant::parse(&header, models)?;
    grant.authorize(env).await?;
    // The browser checks its opaque grant before uploading plaintext. POST also checks
    // independently before reading the body, including for a stale or untrusted client.
    if request.method() == Method::Head {
        return Ok(Response::empty()?.with_status(204));
    }
    let limit = if models { 16 * 1024 } else { 1024 * 1024 };
    let input: RelayInput = read_json(&mut request, limit, Failure::InvalidRequest.into()).await?;
    policy.validate_destination(&input.base_url)?;
    if !is_commitment(&input.salt)
        || input.api_key.is_empty()
        || input.api_key.len() > 4096
        || !input
            .api_key
            .bytes()
            .all(|byte| (b'!'..=b'~').contains(&byte))
    {
        return Err(Failure::InvalidRequest.into());
    }
    // The random salt is encrypted at rest and only opened for a consented request.
    let destination =
        serde_json::to_vec(&(&input.salt, &input.base_url)).map_err(|_| Problem::Internal)?;
    if format!("{:x}", Sha256::digest(destination)) != grant.destination {
        return Err(Failure::ConsentRequired.into());
    }

    let outbound = provider_request(input, models)?;
    // The body can arrive slowly. Check again at the point of dispatch so withdrawal or
    // a concurrent settings save can prevent forwarding a request still being prepared.
    grant.authorize(env).await?;
    let response = Fetch::Request(outbound)
        .send()
        .await
        .map_err(|_| Failure::NoUpstreamResponse)?;
    provider_response(response, models).await
}

fn provider_request(input: RelayInput, models: bool) -> ApiResult<Request> {
    // Construct fresh headers; the App's cookie, authorization and other headers stop here.
    let headers = Headers::new();
    headers.set("Authorization", &format!("Bearer {}", input.api_key))?;
    headers.set("Accept", "application/json")?;
    headers.set("Cache-Control", "no-store")?;
    let mut init = RequestInit::new();
    init.with_headers(headers)
        .with_redirect(RequestRedirect::Manual)
        .with_cache(CacheMode::NoStore);
    let path = match (models, input.completion) {
        (true, None) => "/models",
        (false, Some(completion))
            if !completion.model.trim().is_empty() && !completion.prompt.trim().is_empty() =>
        {
            init.headers.set("Content-Type", "application/json")?;
            let body = json!({
                "model": completion.model,
                "messages": [{ "role": "user", "content": completion.prompt }],
            });
            init.with_method(Method::Post)
                .with_body(Some(body.to_string().into()));
            "/chat/completions"
        }
        _ => return Err(Failure::InvalidRequest.into()),
    };
    Request::new_with_init(&format!("{}{path}", input.base_url), &init)
        .map_err(|_| Failure::NoUpstreamResponse.into())
}

async fn provider_response(mut response: Response, models: bool) -> ApiResult<Response> {
    let status = response.status_code();
    if !(200..300).contains(&status) {
        // Includes redirects. No provider headers or error bodies are returned or read.
        return Err(Failure::UpstreamHttp(status).into());
    }
    let mut body = response
        .stream()
        .map_err(|_| Failure::UpstreamJson(status))?;
    let mut bytes = Vec::new();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|_| Failure::NoUpstreamResponse)?;
        if chunk.len() > MAX_RESPONSE_BYTES - bytes.len() {
            return Err(Failure::UpstreamFormat(status).into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| Failure::UpstreamJson(status))?;
    let failure = Failure::UpstreamFormat(status);
    let body = if models {
        let models = data["data"].as_array().ok_or(failure)?;
        let ids = models
            .iter()
            .map(|model| {
                model["id"]
                    .as_str()
                    .filter(|id| !id.trim().is_empty())
                    .ok_or(failure)
            })
            .collect::<Result<Vec<_>, _>>()?;
        json!({ "models": ids })
    } else {
        let text = data["choices"][0]["message"]["content"]
            .as_str()
            .filter(|text| !text.trim().is_empty())
            .ok_or(failure)?;
        json!({ "text": text })
    };
    Ok(Response::from_json(&body)?)
}
