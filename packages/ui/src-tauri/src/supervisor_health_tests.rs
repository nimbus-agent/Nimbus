//! Slice 4c-3: the snapshot fields the rollback suggestion reads (`failed_starts`, `stable`).

use super::tests::{booted, checking, running};
use super::*;

fn start_failed(gen: u64) -> Event {
    Event::StartFinished {
        gen,
        ok: false,
        log_path: None,
        detail: Some("boom".into()),
    }
}

#[test]
fn failed_starts_count_in_the_snapshot() {
    let (mut p, gen) = booted();
    assert_eq!(p.snapshot().failed_starts, 0);
    p.on(start_failed(gen));
    assert_eq!(p.snapshot().failed_starts, 1);
    assert_eq!(p.snapshot().phase, Phase::Starting);
    p.on(start_failed(gen));
    assert_eq!(p.snapshot().failed_starts, 2);
    p.on(start_failed(gen));
    let s = p.snapshot();
    assert_eq!(
        (s.failed_starts, s.phase),
        (MAX_FAILED_STARTS, Phase::Failed)
    );
}

#[test]
fn a_crash_counts_and_start_gateway_resets() {
    let (mut p, _) = running();
    p.on(Event::Disconnected);
    assert_eq!(p.snapshot().failed_starts, 1);
    p.on(Event::OwnerStart);
    assert_eq!(p.snapshot().failed_starts, 0);
}

#[test]
fn stable_is_set_by_stable_and_cleared_by_the_next_attempt() {
    let (mut p, gen) = running();
    assert!(!p.snapshot().stable);
    p.on(Event::Stable { gen });
    assert!(p.snapshot().stable);
    p.on(Event::Disconnected);
    assert!(!p.snapshot().stable);
}

#[test]
fn a_stale_stable_sets_nothing() {
    let (mut p, gen) = running();
    p.on(Event::Disconnected);
    p.on(Event::Stable { gen });
    assert!(!p.snapshot().stable);
}

#[test]
fn a_rollback_stop_leaves_a_gateway_still_being_identified() {
    let (mut p, gen) = checking();
    assert_eq!(
        p.on(Event::RollbackStop),
        Action::Stopped { ran_stop: false }
    );
    assert_eq!(p.snapshot().phase, Phase::Stopping);
    // An update's stop still stops it.
    let (mut q, _) = checking();
    assert_eq!(q.on(Event::UpdateStop), Action::RunStop { gen: gen + 1 });
}

#[test]
fn a_rollback_stop_stops_this_apps_gateway_and_a_failing_one() {
    let (mut p, gen) = running();
    assert_eq!(p.on(Event::RollbackStop), Action::RunStop { gen: gen + 1 });
    let (mut q, gen) = booted();
    for _ in 0..MAX_FAILED_STARTS {
        q.on(start_failed(gen));
    }
    assert_eq!(q.snapshot().phase, Phase::Failed);
    assert!(matches!(q.on(Event::RollbackStop), Action::RunStop { .. }));
}
