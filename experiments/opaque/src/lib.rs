use opaque_ke::{CipherSuite, Ristretto255, TripleDh, argon2::Argon2};
use sha2::Sha512;

pub struct LabSuite;

impl CipherSuite for LabSuite {
    type OprfCs = Ristretto255;
    type KeyExchange = TripleDh<Ristretto255, Sha512>;
    // Used only in the client registration/login finish functions.
    type Ksf = Argon2<'static>;
}

#[cfg(any(feature = "browser", feature = "edge"))]
const CONTEXT: &[u8] = b"utomind-opaque-lab/v1";

#[cfg(feature = "browser")]
mod browser;
#[cfg(feature = "edge")]
mod edge;
