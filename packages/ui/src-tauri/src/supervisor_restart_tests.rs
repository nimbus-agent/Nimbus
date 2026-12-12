//! Policy tests for restart limits: a crash loop, the stable window, a start that reuses a
//! gateway the bridge is already connected to, and a replacement that could not stop the old one.

use super::tests::{booted, checking, running, start_ok, APP};
use super::*;
use std::time::Duration;

fn version(p: &mut Policy, gen: u64, v: &str) -> Action {
    p.on(Event::VersionChecked {
        gen,
        result: Ok(v.into()),
    })
}

fn check_gen(a: Action) -> u64 {
    match a {
        Action::CheckVersion { gen } => gen,
        other => panic!("expected CheckVersion, got {other:?}"),
    }
}

fn stop_gen(a: Action) -> u64 {
    match a {
        Action::RunStop { gen } => gen,
        other => panic!("expected RunStop, got {other:?}"),
    }
}

/// Running, then a disconnect and a reconnect: returns the stable gen of the new Running.
fn crash_and_reconnect(p: &mut Policy, expected_backoff: Duration) -> u64 {
    match p.on(Event::Disconnected) {
        Action::RunStart { after, .. } => assert_eq!(after, expected_backoff),
        other => panic!("expected RunStart, got {other:?}"),
    }
    let g = check_gen(p.on(Event::Connected));
    assert_eq!(
        version(p, g, APP),
        Action::ArmStable {
            gen: g,
            after: STABLE_AFTER
        }
    );
    g
}

#[test]
fn crash_loop_reaches_failed() {
    let (mut p, _) = running();
    crash_and_reconnect(&mut p, BACKOFF[0]);
    crash_and_reconnect(&mut p, BACKOFF[1]);
    assert_eq!(p.on(Event::Disconnected), Action::None);
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::Failed);
    assert_eq!(s.detail.as_deref(), Some(CRASH_LOOP_DETAIL));
    // Failed waits for the owner or for the bridge.
    assert_eq!(p.on(Event::Disconnected), Action::None);
}

#[test]
fn stable_resets_failures() {
    let (mut p, _) = running();
    let g = crash_and_reconnect(&mut p, BACKOFF[0]);
    assert_eq!(p.on(Event::Stable { gen: g }), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Running);
    crash_and_reconnect(&mut p, BACKOFF[0]);
}

#[test]
fn stable_in_newer_gateway_resets_failures() {
    let (mut p, _) = running();
    let _ = p.on(Event::Disconnected);
    let g = check_gen(p.on(Event::Connected));
    assert_eq!(
        version(&mut p, g, "99.0.0"),
        Action::ArmStable {
            gen: g,
            after: STABLE_AFTER
        }
    );
    let _ = p.on(Event::Stable { gen: g });
    assert_eq!(p.snapshot().phase, Phase::NewerGateway);
    // The newer gateway stops (Failed, no restart), and this app's own version comes back.
    assert_eq!(p.on(Event::Disconnected), Action::None);
    let g = check_gen(p.on(Event::Connected));
    let _ = version(&mut p, g, APP);
    assert_eq!(p.snapshot().phase, Phase::Running);
    // The first failure's count was reset: the next crash waits the first backoff again.
    crash_and_reconnect(&mut p, BACKOFF[0]);
}

#[test]
fn stale_stable_is_ignored() {
    let (mut p, gen) = running();
    crash_and_reconnect(&mut p, BACKOFF[0]);
    // The first Running's window was superseded by the crash: it resets nothing.
    assert_eq!(p.on(Event::Stable { gen }), Action::None);
    crash_and_reconnect(&mut p, BACKOFF[1]);
}

#[test]
fn ok_start_after_disconnect_arms_the_connect_timeout() {
    let (mut p, _) = running();
    let g = match p.on(Event::Disconnected) {
        Action::RunStart { gen, .. } => gen,
        other => panic!("expected RunStart, got {other:?}"),
    };
    assert_eq!(
        p.on(start_ok(g)),
        Action::ArmConnectTimeout {
            gen: g,
            after: CONNECT_TIMEOUT
        }
    );
}

/// An older gateway whose replacement stop failed: the bridge never disconnects.
fn replacement_whose_stop_failed() -> (Policy, u64) {
    let (mut p, gen) = checking();
    let s = stop_gen(version(&mut p, gen, "12.2.9"));
    assert_eq!(
        p.on(Event::StopFinished { gen: s, ok: false }),
        Action::RunStart {
            gen: s,
            after: Duration::ZERO
        }
    );
    (p, s)
}

#[test]
fn ok_start_while_connected_checks_version() {
    let (mut p, s) = replacement_whose_stop_failed();
    // `nimbus start` reused the gateway the bridge is still connected to: no Connected will
    // come, so waiting for one would only time out.
    assert_eq!(p.on(start_ok(s)), Action::CheckVersion { gen: s + 1 });
    assert_eq!(p.snapshot().phase, Phase::Checking);
}

#[test]
fn failed_replacement_reaches_failed_not_loop() {
    let (mut p, s) = replacement_whose_stop_failed();
    let g = check_gen(p.on(start_ok(s)));
    assert_eq!(version(&mut p, g, "12.2.9"), Action::None);
    let snap = p.snapshot();
    assert_eq!(snap.phase, Phase::Failed);
    assert_eq!(
        snap.detail.as_deref(),
        Some("An older Nimbus gateway (v12.2.9) is still running and could not be stopped.")
    );
    // The owner's Start Gateway allows one more replacement.
    let o = match p.on(Event::OwnerStart) {
        Action::RunStart { gen, .. } => gen,
        other => panic!("expected RunStart, got {other:?}"),
    };
    let g = check_gen(p.on(start_ok(o)));
    let _ = stop_gen(version(&mut p, g, "12.2.9"));
}

#[test]
fn boot_allows_a_replacement() {
    let (mut p, _) = booted();
    let g = check_gen(p.on(Event::Connected));
    let _ = stop_gen(version(&mut p, g, "1.0.0"));
}

// 2026-12-12 Windows smoke pass: the app log stayed empty through crashes and the supervisor
// giving up. Each failure is a warning while it retries, an error once it gives up.
#[test]
fn each_failure_is_logged_and_giving_up_is_an_error() {
    let (level, line) = failure_log_line(1, Some("the gateway exited"));
    assert_eq!(level, log::Level::Warn);
    assert!(line.contains("failure 1 of 3"), "{line}");
    assert!(line.contains("the gateway exited"), "{line}");
    assert!(line.contains("restarting"), "{line}");

    let (level, line) = failure_log_line(MAX_FAILED_STARTS, None);
    assert_eq!(level, log::Level::Error);
    assert!(line.contains("giving up"), "{line}");
    assert!(line.contains("no detail"), "{line}");

    // An exit before the last retry is one exit, not "stopped repeatedly"; giving up says it.
    let (_, line) = failure_log_line(1, Some(CRASH_LOOP_DETAIL));
    assert!(line.contains("it exited unexpectedly"), "{line}");
    assert!(!line.contains(CRASH_LOOP_DETAIL), "{line}");
    let (_, line) = failure_log_line(MAX_FAILED_STARTS, Some(CRASH_LOOP_DETAIL));
    assert!(line.contains(CRASH_LOOP_DETAIL), "{line}");
}
