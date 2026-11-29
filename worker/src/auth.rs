use utomind_worker_core::VerifiedOwner;
use worker::{Env, Request};

/// The edge cannot accept any identity until owner login is integrated.
pub(super) async fn authenticate_owner(_request: &Request, _env: &Env) -> Option<VerifiedOwner> {
    None
}
