mod auth;

use worker::{Context, Date, Env, Request, Response, Result, event};

#[event(fetch)]
async fn fetch(request: Request, env: Env, _ctx: Context) -> Result<Response> {
    let owner = auth::authenticate_owner(&request, &env).await;
    utomind_worker_core::serve_workspace(request, &env, owner, || Date::now().as_millis()).await
}
