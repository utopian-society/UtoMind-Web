mod sync;

use utomind_worker_core::auth;
use worker::{Context, Date, Env, Request, Response, Result, event};

#[event(fetch)]
async fn fetch(request: Request, env: Env, ctx: Context) -> Result<Response> {
    let now = Date::now().as_millis();
    if request.path() == sync::PATH {
        return sync::connect(&request, &env, now).await;
    }

    let mut changed = None;
    let mut revoked = None;
    let response = auth::serve_owner_app(
        request,
        &env,
        now,
        |change| changed = Some(change),
        |session| revoked = Some(session),
    )
    .await;
    if let Some(session) = revoked {
        let _ = sync::revoke(&env, session).await;
    }
    if let Some(change) = changed {
        ctx.wait_until(async move {
            let _ = sync::notify(&env, change).await;
        });
    }
    response
}
