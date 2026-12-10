//! Slice 4c-3: the snapshot fields the rollback suggestion reads (`failed_starts`, `stable`).

use super::tests::{booted, running};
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
