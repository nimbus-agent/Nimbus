//! Policy tests for the owner's actions (Start Gateway, Quit) and the pure helpers.

use super::tests::{booted, checking, running, start_failed, start_ok, APP};
use super::*;
use std::cmp::Ordering;
use std::time::Duration;

// --- OwnerStart ---

#[test]
fn owner_start_resets_failures() {
    let (mut p, gen) = booted();
    for _ in 0..MAX_FAILED_STARTS {
        let _ = p.on(start_failed(gen, None, None));
    }
    let g = match p.on(Event::OwnerStart) {
        Action::RunStart { gen: g, after } => {
            assert_eq!(after, Duration::ZERO);
            g
        }
        other => panic!("expected RunStart, got {other:?}"),
    };
    assert_eq!(g, gen + 1);
    assert_eq!(p.snapshot().phase, Phase::Starting);
    assert_eq!(
        p.on(start_failed(g, None, None)),
        Action::RunStart {
            gen: g,
            after: BACKOFF[0]
        }
    );
}

#[test]
fn stale_start_finished_after_owner_start_is_ignored() {
    let (mut p, gen) = booted();
    let _ = p.on(Event::OwnerStart);
    assert_eq!(p.on(start_failed(gen, None, None)), Action::None);
    assert_eq!(p.on(start_ok(gen)), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Starting);
}

#[test]
fn owner_start_during_replace_clears_replacing() {
    let (mut p, gen) = checking();
    let stop_gen = match p.on(Event::VersionChecked {
        gen,
        result: Ok("1.0.0".into()),
    }) {
        Action::RunStop { gen } => gen,
        other => panic!("expected RunStop, got {other:?}"),
    };
    let g = match p.on(Event::OwnerStart) {
        Action::RunStart { gen, .. } => gen,
        other => panic!("expected RunStart, got {other:?}"),
    };
    assert_eq!(
        p.on(Event::StopFinished {
            gen: stop_gen,
            ok: true
        }),
        Action::None
    );
    assert_eq!(p.on(Event::Connected), Action::CheckVersion { gen: g + 1 });
}

#[test]
fn owner_start_while_stopping_is_ignored() {
    let (mut p, _) = running();
    let _ = p.on(Event::Quit);
    assert_eq!(p.on(Event::OwnerStart), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Stopping);
}

// --- Quit / StopFinished ---

#[test]
fn quit_stops_then_exits() {
    let (mut p, gen) = running();
    assert_eq!(p.on(Event::Quit), Action::RunStop { gen: gen + 1 });
    assert_eq!(p.snapshot().phase, Phase::Stopping);
    assert_eq!(p.on(Event::Disconnected), Action::None);
    assert_eq!(
        p.on(Event::StopFinished {
            gen: gen + 1,
            ok: true
        }),
        Action::Exit
    );
}

#[test]
fn quit_during_backoff_yields_no_start() {
    let (mut p, gen) = booted();
    let _ = p.on(start_failed(gen, None, None));
    let _ = p.on(Event::Quit);
    assert!(!still_current(p.gen(), gen));
    assert_eq!(p.on(start_failed(gen, None, None)), Action::None);
    assert_eq!(p.on(start_ok(gen)), Action::None);
    assert_eq!(p.on(Event::ConnectTimeout { gen }), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Stopping);
}

#[test]
fn quit_during_replace_exits_not_restarts() {
    let (mut p, gen) = checking();
    let stop_gen = match p.on(Event::VersionChecked {
        gen,
        result: Ok("1.0.0".into()),
    }) {
        Action::RunStop { gen } => gen,
        other => panic!("expected RunStop, got {other:?}"),
    };
    let quit_gen = match p.on(Event::Quit) {
        Action::RunStop { gen } => gen,
        other => panic!("expected RunStop, got {other:?}"),
    };
    assert_eq!(
        p.on(Event::StopFinished {
            gen: stop_gen,
            ok: true
        }),
        Action::None
    );
    assert_eq!(
        p.on(Event::StopFinished {
            gen: quit_gen,
            ok: true
        }),
        Action::Exit
    );
}

#[test]
fn quit_in_newer_gateway_exits_without_stop() {
    let (mut p, gen) = checking();
    let _ = p.on(Event::VersionChecked {
        gen,
        result: Ok("99.0.0".into()),
    });
    assert_eq!(p.snapshot().phase, Phase::NewerGateway);
    // The newer gateway is not this app's: no `nimbus stop`.
    assert_eq!(p.on(Event::Quit), Action::Exit);
    assert_eq!(p.gen(), gen + 1);
    assert_eq!(p.snapshot().phase, Phase::Stopping);
    assert_eq!(p.on(Event::Quit), Action::None);
}

#[test]
fn second_quit_is_ignored() {
    let (mut p, _) = running();
    let _ = p.on(Event::Quit);
    assert_eq!(p.on(Event::Quit), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Stopping);
}

#[test]
fn stop_finished_outside_stop_or_replace_is_ignored() {
    let (mut p, gen) = running();
    assert_eq!(p.on(Event::StopFinished { gen, ok: true }), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Running);
}

// --- Pure helpers ---

#[test]
fn still_current_compares_generations() {
    assert!(still_current(4, 4));
    assert!(!still_current(5, 4));
    assert!(!still_current(4, 5));
}

#[test]
fn no_start_runs_once_a_quit_has_begun() {
    assert!(should_run_start(4, 4, false));
    assert!(!should_run_start(4, 4, true));
    assert!(!should_run_start(5, 4, false));
    assert!(!should_run_start(5, 4, true));
}

#[test]
fn compare_versions_uses_major_minor_patch_only() {
    assert_eq!(compare_versions("12.3.0", "12.10.0"), Some(Ordering::Less));
    assert_eq!(
        compare_versions("12.3.0-rc.1", "12.3.0"),
        Some(Ordering::Equal)
    );
    assert_eq!(
        compare_versions("12.3.0+b7", "12.3.0"),
        Some(Ordering::Equal)
    );
    assert_eq!(
        compare_versions("13.0.0", "12.99.99"),
        Some(Ordering::Greater)
    );
    assert_eq!(compare_versions("x.y", "12.3.0"), None);
    assert_eq!(compare_versions("12.3.0", "x.y"), None);
    assert_eq!(compare_versions("12.3", "12.3.0"), None);
    assert_eq!(compare_versions("12.3.0.1", "12.3.0"), None);
}

#[test]
fn log_path_from_output_takes_the_last_log_line() {
    assert_eq!(
        log_path_from_output("Socket: s\r\nLog:    C:\\l\\g.log\r\n").as_deref(),
        Some("C:\\l\\g.log")
    );
    assert_eq!(
        log_path_from_output("Log: /a/first.log\nother\nLog: /b/second.log\n").as_deref(),
        Some("/b/second.log")
    );
    assert_eq!(log_path_from_output("Socket: s\nno log here\n"), None);
    assert_eq!(log_path_from_output("Log:   \n"), None);
}

#[test]
fn snapshot_serializes_camel_case_with_kebab_phase() {
    let (mut p, gen) = checking();
    let _ = p.on(Event::VersionChecked {
        gen,
        result: Ok("13.0.0".into()),
    });
    let v = serde_json::to_value(p.snapshot()).unwrap_or_default();
    assert_eq!(v["phase"], "newer-gateway");
    assert_eq!(v["gatewayVersion"], "13.0.0");
    assert_eq!(v["appVersion"], APP);
    assert!(v.get("logPath").is_some());
}
