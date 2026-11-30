// Keep the browser and the legacy Worker route on the same pure Rust scheduler.
#[path = "../../../worker/core/src/cards/review.rs"]
mod review;

use fsrs::MemoryState;
use review::Rating;
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewInput {
    rating: Rating,
    reviewed_at: u64,
    last_reviewed_at: Option<u64>,
    memory: Option<ReviewMemory>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReviewMemory {
    stability: f32,
    difficulty: f32,
    stability_fast: f32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReviewResult {
    due_at: u64,
    memory: ReviewMemory,
}

#[wasm_bindgen]
pub fn schedule_review(input: JsValue) -> Result<JsValue, JsValue> {
    let input: ReviewInput = serde_wasm_bindgen::from_value(input)?;
    let previous = match (input.memory, input.last_reviewed_at) {
        (None, None) => None,
        (Some(memory), Some(last_reviewed_at)) => Some((
            MemoryState {
                stability: memory.stability,
                difficulty: memory.difficulty,
                stability_fast: memory.stability_fast,
            },
            last_reviewed_at,
        )),
        _ => return Err(JsValue::from_str("Incomplete stored review state")),
    };
    let next = review::schedule_review(previous, input.reviewed_at, input.rating)
        .map_err(|_| JsValue::from_str("Could not schedule review"))?;
    Ok(serde_wasm_bindgen::to_value(&ReviewResult {
        due_at: next.due_at,
        memory: ReviewMemory {
            stability: next.memory.stability,
            difficulty: next.memory.difficulty,
            stability_fast: next.memory.stability_fast,
        },
    })?)
}
