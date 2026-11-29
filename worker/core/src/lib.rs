mod ai_relay;
mod ai_settings;
mod cards;
mod courses;
mod http;
mod notes;

use http::Problem;
use worker::{Env, Request, Response, Result};

/// The Worker entry point constructs this only after verifying the sole owner.
pub struct VerifiedOwner;

/// Metadata that can be sent to other owner devices so they can read D1 again.
#[non_exhaustive]
pub enum WorkspaceChange {
    Course { id: String, version: u64 },
}

/// Workspace reads and writes require verified identity before reading the body or binding D1.
/// The Worker entry point supplies the clock for card scheduling.
pub async fn serve_workspace(
    request: Request,
    env: &Env,
    owner: Option<VerifiedOwner>,
    now: impl FnOnce() -> u64,
) -> Result<Response> {
    serve_workspace_with_notifications(request, env, owner, now, |_| {}).await
}

/// `on_commit` observes committed changes, never an attempt or an uncommitted draft.
pub async fn serve_workspace_with_notifications(
    request: Request,
    env: &Env,
    owner: Option<VerifiedOwner>,
    now: impl FnOnce() -> u64,
    on_commit: impl FnOnce(WorkspaceChange),
) -> Result<Response> {
    let result = match owner {
        Some(owner) if ai_settings::matches(&request.path()) => {
            ai_settings::route(request, env, owner).await
        }
        Some(owner) if ai_relay::matches(&request.path()) => {
            ai_relay::route(request, env, owner).await
        }
        Some(owner) if cards::matches(&request.path()) => {
            cards::route(request, env, owner, now).await
        }
        Some(owner) if courses::matches(&request.path()) => {
            courses::route(request, env, owner, on_commit).await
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
