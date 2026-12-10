//! Slice 5b (B1 S4-F8): `Event::Restart`, the restart that applies a switched profile.

use super::tests::{booted, checking, running, start_ok, APP};
use super::*;

/// A running gateway, restarted: the stop is asked for under the next generation.
fn restarting() -> (Policy, u64) {
    let (mut p, gen) = running();
    assert_eq!(p.on(Event::Restart), Action::RunStop { gen: gen + 1 });
    (p, gen + 1)
}

#[test]
fn restart_stops_the_own_gateway_then_starts_it_again() {
    let (mut p, gen) = restarting();
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::Starting);
    assert_eq!(
        (s.gateway_version, s.log_path, s.detail),
        (None, None, None)
    );
    // The disconnect the stop causes is not a crash.
    assert_eq!(p.on(Event::Disconnected), Action::None);
    assert_eq!(p.snapshot().failed_starts, 0);
    assert_eq!(
        p.on(Event::StopFinished { gen, ok: true }),
        Action::RunStart {
            gen,
            after: Duration::ZERO
        }
    );
    assert_eq!(
        p.on(start_ok(gen)),
        Action::ArmConnectTimeout {
            gen,
            after: CONNECT_TIMEOUT
        }
    );
    assert_eq!(
        p.on(Event::Connected),
        Action::CheckVersion { gen: gen + 1 }
    );
    p.on(Event::VersionChecked {
        gen: gen + 1,
        result: Ok(APP.into()),
    });
    assert_eq!(p.snapshot().phase, Phase::Running);
}

#[test]
fn a_disconnect_the_bridge_reports_after_the_stop_is_not_a_crash_of_the_next_gateway() {
    // The bridge's `disconnected` can reach the policy after `StopFinished` and the next start.
    let (mut p, gen) = restarting();
    p.on(Event::StopFinished { gen, ok: true });
    assert_eq!(
        p.on(start_ok(gen)),
        Action::ArmConnectTimeout {
            gen,
            after: CONNECT_TIMEOUT
        }
    );
    assert_eq!(p.on(Event::Disconnected), Action::None);
    assert_eq!(p.snapshot().failed_starts, 0);
    assert_eq!(p.snapshot().phase, Phase::Starting);
}

#[test]
fn a_failed_stop_identifies_the_gateway_again_and_says_the_profile_is_not_applied() {
    let (mut p, gen) = restarting();
    assert_eq!(
        p.on(Event::StopFinished { gen, ok: false }),
        Action::CheckVersion { gen: gen + 1 }
    );
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::Checking);
    assert_eq!(s.detail.as_deref(), Some(RESTART_STOP_FAILED_DETAIL));
    p.on(Event::VersionChecked {
        gen: gen + 1,
        result: Ok(APP.into()),
    });
    assert_eq!(p.snapshot().phase, Phase::Running);
    assert_eq!(
        p.snapshot().detail.as_deref(),
        Some(RESTART_STOP_FAILED_DETAIL)
    );
}

#[test]
fn only_a_running_gateway_of_this_version_is_restarted() {
    let (mut p, _) = booted();
    assert_eq!(p.on(Event::Restart), Action::None);
    let (mut p, _) = checking();
    assert_eq!(p.on(Event::Restart), Action::None);
    // Running, but its version could not be read.
    let (mut p, gen) = checking();
    p.on(Event::VersionChecked {
        gen,
        result: Err("timeout".into()),
    });
    assert_eq!(p.snapshot().phase, Phase::Running);
    assert_eq!(p.on(Event::Restart), Action::None);
    // A newer gateway.
    let (mut p, gen) = checking();
    p.on(Event::VersionChecked {
        gen,
        result: Ok("99.0.0".into()),
    });
    assert_eq!(p.on(Event::Restart), Action::None);
    // A stop in progress.
    let (mut p, _) = running();
    p.on(Event::Quit);
    assert_eq!(p.on(Event::Restart), Action::None);
}

#[test]
fn restart_keeps_the_failures_and_clears_stable() {
    let (mut p, gen) = running();
    p.on(Event::Stable { gen });
    assert!(p.snapshot().stable);
    p.on(Event::Disconnected);
    p.on(Event::Connected);
    let g = p.gen();
    p.on(Event::VersionChecked {
        gen: g,
        result: Ok(APP.into()),
    });
    assert_eq!(p.snapshot().failed_starts, 1);
    p.on(Event::Restart);
    let s = p.snapshot();
    assert_eq!(s.failed_starts, 1);
    assert!(!s.stable);
    assert_eq!(p.on(Event::Stable { gen: g }), Action::None);
    assert!(!p.snapshot().stable);
}

#[test]
fn an_update_stop_mid_restart_stops_once_and_the_restarts_stop_is_stale() {
    let (mut p, gen) = restarting();
    assert_eq!(p.on(Event::UpdateStop), Action::RunStop { gen: gen + 1 });
    assert_eq!(p.on(Event::StopFinished { gen, ok: true }), Action::None);
    assert_eq!(
        p.on(Event::StopFinished {
            gen: gen + 1,
            ok: true
        }),
        Action::Stopped { ran_stop: true }
    );
}

#[test]
fn quit_mid_restart_exits_after_its_own_stop() {
    let (mut p, gen) = restarting();
    assert_eq!(p.on(Event::Quit), Action::RunStop { gen: gen + 1 });
    assert_eq!(p.on(Event::StopFinished { gen, ok: true }), Action::None);
    assert_eq!(
        p.on(Event::StopFinished {
            gen: gen + 1,
            ok: true
        }),
        Action::Exit
    );
}

#[test]
fn a_restart_does_not_spend_the_older_gateway_replacement() {
    // An older gateway found after the restart is still replaced once (`replaced_once` untouched).
    let (mut p, gen) = restarting();
    p.on(Event::StopFinished { gen, ok: true });
    p.on(start_ok(gen));
    p.on(Event::Connected);
    assert_eq!(
        p.on(Event::VersionChecked {
            gen: gen + 1,
            result: Ok("1.0.0".into()),
        }),
        Action::RunStop { gen: gen + 2 }
    );
}

#[test]
fn a_failed_stop_after_the_gateway_disconnected_starts_the_new_one() {
    let (mut p, gen) = restarting();
    p.on(Event::Disconnected);
    assert_eq!(
        p.on(Event::StopFinished { gen, ok: false }),
        Action::RunStart {
            gen,
            after: Duration::ZERO
        }
    );
    assert_eq!(p.snapshot().detail, None);
}

#[test]
fn every_event_that_ends_the_replacement_ends_the_restart_too() {
    // A restart left marked would send a later older-gateway replacement whose stop fails down
    // the profile restart's failure path instead of its own start.
    for end in [Event::OwnerStart, Event::Quit, Event::UpdateStop] {
        let (mut p, _) = restarting();
        p.on(end);
        assert!(!p.restarting && !p.replacing);
    }
}

#[test]
fn an_older_gateway_replacement_is_not_a_restart() {
    let (mut p, _) = restarting();
    p.restarting = true;
    p.replacing = false;
    p.phase = Phase::Checking;
    p.bridge_connected = true;
    let gen = p.gen;
    assert!(matches!(
        p.on(Event::VersionChecked {
            gen,
            result: Ok("1.0.0".into()),
        }),
        Action::RunStop { .. }
    ));
    assert!(p.replacing && !p.restarting);
}
