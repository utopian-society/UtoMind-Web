#!/bin/sh
set -eu

cargo build --locked --release --lib --target wasm32-unknown-unknown --features browser
"${WASM_BINDGEN_BIN:-wasm-bindgen}" --target web --no-typescript --out-dir assets/pkg \
    "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/opaque_lab.wasm"
