#!/bin/sh
set -eu

cargo build --package utomind-owner-kdf --lib --release --target wasm32-unknown-unknown --locked
"${WASM_BINDGEN_BIN:-wasm-bindgen}" --target web --out-dir web/src/generated/owner-kdf --out-name owner_kdf \
    "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/utomind_owner_kdf.wasm"
