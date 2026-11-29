use utomind_worker_core::auth;
use worker::{Context, Date, Env, Request, Response, Result, event};

#[event(fetch)]
async fn fetch(request: Request, env: Env, _ctx: Context) -> Result<Response> {
    auth::serve_owner_app(request, &env, Date::now().as_millis(), |_| {}, |_| {}).await
}
