use utomind_worker_core::VerifiedOwner;
use worker::{Context, Date, Env, Request, Response, Result, event};

fn verify_fixture_owner(request: &Request, env: &Env) -> Option<VerifiedOwner> {
    let url = request.url().ok()?;
    if url.scheme() != "http" || !matches!(url.host_str(), Some("127.0.0.1" | "localhost")) {
        return None;
    }

    let token = env.var("UTOMIND_FIXTURE_TOKEN").ok()?.to_string();
    let bearer = request.headers().get("Authorization").ok()??;
    (!token.is_empty() && bearer == format!("Bearer {token}")).then_some(VerifiedOwner)
}

#[event(fetch)]
async fn fetch(request: Request, env: Env, _ctx: Context) -> Result<Response> {
    let owner = verify_fixture_owner(&request, &env);
    // Only the loopback fixture can hold server time still across browser contexts.
    let fixture_now = request
        .headers()
        .get("X-UtoMind-Fixture-Now")?
        .and_then(|value| value.parse().ok());
    utomind_worker_core::serve_workspace(request, &env, owner, || {
        fixture_now.unwrap_or_else(|| Date::now().as_millis())
    })
    .await
}
