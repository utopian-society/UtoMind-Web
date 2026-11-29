use fsrs::{FSRS, MemoryState};
use serde::Deserialize;

const MILLIS_PER_DAY: f64 = 86_400_000.0;
const MIN_INTERVAL_MILLIS: f64 = 60_000.0;
const DESIRED_RETENTION: f32 = 0.90;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Rating {
    Again,
    Hard,
    Good,
    Easy,
}

pub(super) struct NextReview {
    pub due_at: u64,
    pub memory: MemoryState,
}

pub(super) fn schedule_review(
    previous: Option<(MemoryState, u64)>,
    reviewed_at: u64,
    rating: Rating,
) -> fsrs::Result<NextReview> {
    let (memory, elapsed_days) = previous.map_or((None, 0.0), |(memory, last_reviewed_at)| {
        let elapsed_ms = reviewed_at.saturating_sub(last_reviewed_at);
        (Some(memory), (elapsed_ms as f64 / MILLIS_PER_DAY) as f32)
    });
    let states =
        FSRS::default().next_states_with_elapsed_days(memory, DESIRED_RETENTION, elapsed_days)?;
    let state = match rating {
        Rating::Again => states.again,
        Rating::Hard => states.hard,
        Rating::Good => states.good,
        Rating::Easy => states.easy,
    };
    Ok(NextReview {
        due_at: review_due_at(reviewed_at, state.interval),
        memory: state.memory,
    })
}

fn review_due_at(reviewed_at: u64, interval_days: f32) -> u64 {
    let interval_ms = (f64::from(interval_days) * MILLIS_PER_DAY).max(MIN_INTERVAL_MILLIS);
    reviewed_at + interval_ms.round() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_intervals_below_one_minute_are_extended() {
        let reviewed_at = 946_728_000_000;
        assert_eq!(
            review_due_at(reviewed_at, 3.0 / 86_400.0),
            reviewed_at + 60_000
        );
        assert_eq!(
            review_due_at(reviewed_at, 2.0 / 24.0),
            reviewed_at + 7_200_000
        );
    }

    #[test]
    fn fsrs_distinguishes_two_hours_of_elapsed_time_from_zero() -> fsrs::Result<()> {
        let first_reviewed_at = 946_728_000_000;
        let first = schedule_review(None, first_reviewed_at, Rating::Good)?;
        let previous = Some((first.memory, first_reviewed_at));
        let after_two_hours = first_reviewed_at + 7_200_000;

        let immediate = schedule_review(previous, first_reviewed_at, Rating::Good)?;
        let delayed = schedule_review(previous, after_two_hours, Rating::Good)?;
        // Reference outputs from FSRS 7 for two Good ratings at 90% retention.
        let hours = |millis: u64| millis as f64 / 3_600_000.0;
        assert!((hours(immediate.due_at - first_reviewed_at) - 116.1791).abs() < 0.001);
        assert!((hours(delayed.due_at - after_two_hours) - 322.4754).abs() < 0.001);
        Ok(())
    }
}
