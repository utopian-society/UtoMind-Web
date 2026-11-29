mod ai_settings;
mod cards;
mod courses;
mod http;
mod notes;

use http::Problem;
use worker::{Env, Request, Response, Result};

/// The Worker entry point constructs this only after verifying the sole owner.
pub struct VerifiedOwner;

/// Workspace reads and writes require verified identity before reading the body or binding D1.
/// The Worker entry point supplies the clock for card scheduling.
pub async fn serve_workspace(
    request: Request,
    env: &Env,
    owner: Option<VerifiedOwner>,
    now: impl FnOnce() -> u64,
) -> Result<Response> {
    let result = match owner {
        Some(owner) if request.path() == ai_settings::PATH => {
            ai_settings::route(request, env, owner).await
        }
        Some(owner) if cards::matches(&request.path()) => {
            cards::route(request, env, owner, now).await
        }
        Some(owner) if courses::matches(&request.path()) => {
            courses::route(request, env, owner).await
        }
        Some(owner) => notes::route(request, env, owner).await,
        None => Err(Problem::Unauthorized),
    };
    let mut response = match result {
        Ok(response) => response,
        Err(problem) => problem.into_response()?,
    };
    response.headers_mut().set("Cache-Control", "no-store")?;
    Ok(response)
}
