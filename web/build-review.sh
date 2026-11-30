#!/bin/sh
set -eu

cargo build --package utomind-review-scheduler --lib --release --target wasm32-unknown-unknown --locked
"${WASM_BINDGEN_BIN:-wasm-bindgen}" --target web --out-dir web/src/generated/review-scheduler --out-name review_scheduler \
    "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/utomind_review_scheduler.wasm"
