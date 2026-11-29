use argon2::{Algorithm, Argon2, Block, Params, Version};
use js_sys::Uint8Array;
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

/// Version 1 of the owner KDF uses Argon2id v19, 19 MiB, 2 passes and one lane.
#[wasm_bindgen]
pub fn derive_owner_root(passphrase: Box<[u8]>, salt: &[u8]) -> Result<Uint8Array, JsValue> {
    let passphrase = Zeroizing::new(passphrase);
    let params = Params::new(19 * 1024, 2, 1, Some(32)).map_err(derive_error)?;
    let mut blocks = Zeroizing::new(vec![Block::default(); params.block_count()]);
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut root = Zeroizing::new([0; 32]);
    argon2
        .hash_password_into_with_memory(&passphrase, salt, &mut *root, blocks.as_mut_slice())
        .map_err(derive_error)?;
    Ok(Uint8Array::from(&root[..]))
}

fn derive_error(_: argon2::Error) -> JsValue {
    JsValue::from_str("Could not derive the owner key")
}
