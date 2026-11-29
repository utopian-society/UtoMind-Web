mod notes;

pub use notes::serve_notes;

/// The Worker entry point constructs this only after verifying the sole owner.
pub struct VerifiedOwner;
