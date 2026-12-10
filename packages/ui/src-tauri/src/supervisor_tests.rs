use super::*;
use std::time::Duration;

const STOPPED: Action = Action::Stopped { ran_stop: true };

pub(super) const APP: &str = "12.3.0";

pub(super) fn booted() -> (Policy, u64) {
    let mut p = Policy::new(APP);
    let a = p.on(Event::Boot);
    let gen = match a {
        Action::RunStart { gen, after } => {
            assert_eq!(after, Duration::ZERO);
            gen
        }
        other => panic!("expected RunStart, got {other:?}"),
    };
    (p, gen)
}

pub(super) fn start_failed(gen: u64, log: Option<&str>, detail: Option<&str>) -> Event {
    Event::StartFinished {
        gen,
        ok: false,
        log_path: log.map(str::to_string),
        detail: detail.map(str::to_string),
    }
}

pub(super) fn start_ok(gen: u64) -> Event {
    Event::StartFinished {
        gen,
        ok: true,
        log_path: Some("C:\\l\\g.log".into()),
        detail: None,
    }
}

/// Boot, then Connected: returns the policy in `Checking` and the CheckVersion gen.
pub(super) fn checking() -> (Policy, u64) {
    let (mut p, _) = booted();
    match p.on(Event::Connected) {
        Action::CheckVersion { gen } => (p, gen),
        other => panic!("expected CheckVersion, got {other:?}"),
    }
}

pub(super) fn running() -> (Policy, u64) {
    let (mut p, gen) = checking();
    assert_eq!(
        p.on(Event::VersionChecked {
            gen,
            result: Ok(APP.into())
        }),
        Action::ArmStable {
            gen,
            after: STABLE_AFTER
        }
    );
    assert_eq!(p.snapshot().phase, Phase::Running);
    (p, gen)
}

// --- Boot / StartFinished / ConnectTimeout ---

#[test]
fn boot_starts_immediately() {
    let (p, _) = booted();
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::Starting);
    assert_eq!(s.app_version, APP);
}

#[test]
fn ok_start_arms_the_connect_timeout() {
    let (mut p, gen) = booted();
    assert_eq!(
        p.on(start_ok(gen)),
        Action::ArmConnectTimeout {
            gen,
            after: CONNECT_TIMEOUT
        }
    );
    assert_eq!(p.snapshot().phase, Phase::Starting);
}

#[test]
fn ok_start_after_connected_arms_no_timeout() {
    let (mut p, gen) = booted();
    let _ = p.on(Event::Connected);
    // The reused gateway connected before the start command returned.
    assert_eq!(p.on(start_ok(gen)), Action::None);
    let (mut p, gen2) = checking();
    assert_eq!(p.on(start_ok(gen2)), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Checking);
}

#[test]
fn three_failed_starts_reach_failed_with_log_path() {
    let (mut p, gen) = booted();
    assert_eq!(
        p.on(start_failed(gen, Some("C:\\l\\1.log"), Some("boom 1"))),
        Action::RunStart {
            gen,
            after: Duration::from_secs(1)
        }
    );
    assert_eq!(
        p.on(start_failed(gen, Some("C:\\l\\2.log"), Some("boom 2"))),
        Action::RunStart {
            gen,
            after: Duration::from_secs(5)
        }
    );
    assert_eq!(
        p.on(start_failed(gen, Some("C:\\l\\3.log"), Some("boom 3"))),
        Action::None
    );
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::Failed);
    assert_eq!(s.log_path.as_deref(), Some("C:\\l\\3.log"));
    assert_eq!(s.detail.as_deref(), Some("boom 3"));
}

#[test]
fn failed_start_without_log_keeps_the_earlier_log_path() {
    let (mut p, gen) = booted();
    let _ = p.on(start_failed(gen, Some("C:\\l\\1.log"), None));
    let _ = p.on(Event::ConnectTimeout { gen });
    assert_eq!(p.snapshot().log_path.as_deref(), Some("C:\\l\\1.log"));
}

#[test]
fn ok_start_without_connect_times_out_and_counts_as_failure() {
    let (mut p, gen) = booted();
    let _ = p.on(start_ok(gen));
    assert_eq!(
        p.on(Event::ConnectTimeout { gen }),
        Action::RunStart {
            gen,
            after: BACKOFF[0]
        }
    );
    let _ = p.on(start_ok(gen));
    assert_eq!(
        p.on(Event::ConnectTimeout { gen }),
        Action::RunStart {
            gen,
            after: BACKOFF[1]
        }
    );
    let _ = p.on(start_ok(gen));
    assert_eq!(p.on(Event::ConnectTimeout { gen }), Action::None);
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::Failed);
    assert_eq!(s.log_path.as_deref(), Some("C:\\l\\g.log"));
}

#[test]
fn connect_timeout_outside_starting_is_ignored() {
    let (mut p, gen) = running();
    assert_eq!(p.on(Event::ConnectTimeout { gen }), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Running);
}

#[test]
fn failed_state_does_not_retry_on_its_own() {
    let (mut p, gen) = booted();
    for _ in 0..MAX_FAILED_STARTS {
        let _ = p.on(start_failed(gen, None, None));
    }
    assert_eq!(p.snapshot().phase, Phase::Failed);
    assert_eq!(p.on(Event::Disconnected), Action::None);
    assert_eq!(p.on(Event::ConnectTimeout { gen }), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Failed);
}

// --- Connected ---

#[test]
fn connected_in_starting_checks_the_version() {
    let (mut p, gen) = booted();
    assert_eq!(
        p.on(Event::Connected),
        Action::CheckVersion { gen: gen + 1 }
    );
    assert_eq!(p.snapshot().phase, Phase::Checking);
}

#[test]
fn connected_in_failed_checks_the_version_without_resetting_failures() {
    let (mut p, gen) = booted();
    for _ in 0..MAX_FAILED_STARTS {
        let _ = p.on(start_failed(gen, None, None));
    }
    let g = match p.on(Event::Connected) {
        Action::CheckVersion { gen } => gen,
        other => panic!("expected CheckVersion, got {other:?}"),
    };
    let _ = p.on(Event::VersionChecked {
        gen: g,
        result: Ok(APP.into()),
    });
    // Connected alone does not reset failures: a crash before Stable fails at once.
    assert_eq!(p.on(Event::Disconnected), Action::None);
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::Failed);
    assert_eq!(s.detail.as_deref(), Some(CRASH_LOOP_DETAIL));
}

#[test]
fn connected_in_running_checks_the_version_again() {
    let (mut p, gen) = running();
    assert_eq!(
        p.on(Event::Connected),
        Action::CheckVersion { gen: gen + 1 }
    );
}

#[test]
fn connected_during_backoff_stales_the_pending_start() {
    let (mut p, gen) = booted();
    let _ = p.on(start_failed(gen, None, None));
    let _ = p.on(Event::Connected);
    assert!(!still_current(p.gen(), gen));
    assert_eq!(p.on(start_failed(gen, None, None)), Action::None);
    assert_eq!(p.on(Event::ConnectTimeout { gen }), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Checking);
}

#[test]
fn connected_while_stopping_is_ignored() {
    let (mut p, _) = running();
    let _ = p.on(Event::Quit);
    assert_eq!(p.on(Event::Connected), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Stopping);
}

// --- VersionChecked ---

#[test]
fn equal_version_is_running() {
    let (p, _) = running();
    assert_eq!(p.snapshot().gateway_version.as_deref(), Some(APP));
}

#[test]
fn older_gateway_is_stopped_then_started() {
    let (mut p, gen) = checking();
    let stop_gen = match p.on(Event::VersionChecked {
        gen,
        result: Ok("12.2.9".into()),
    }) {
        Action::RunStop { gen: g } => g,
        other => panic!("expected RunStop, got {other:?}"),
    };
    assert_eq!(stop_gen, gen + 1);
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::Starting);
    assert_eq!(s.gateway_version.as_deref(), Some("12.2.9"));
    // The stop takes the gateway down: that disconnect is expected.
    assert_eq!(p.on(Event::Disconnected), Action::None);
    assert_eq!(
        p.on(Event::StopFinished { gen: stop_gen }),
        Action::RunStart {
            gen: stop_gen,
            after: Duration::ZERO
        }
    );
    assert_eq!(p.snapshot().phase, Phase::Starting);
    // Replacement done: the next Connected checks the version again.
    assert_eq!(
        p.on(Event::Connected),
        Action::CheckVersion { gen: stop_gen + 1 }
    );
}

#[test]
fn connected_while_replacing_is_ignored() {
    let (mut p, gen) = checking();
    let _ = p.on(Event::VersionChecked {
        gen,
        result: Ok("12.0.0".into()),
    });
    assert_eq!(p.on(Event::Connected), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Starting);
}

#[test]
fn newer_gateway_is_left_running() {
    let (mut p, gen) = checking();
    assert_eq!(
        p.on(Event::VersionChecked {
            gen,
            result: Ok("13.0.0".into())
        }),
        Action::ArmStable {
            gen,
            after: STABLE_AFTER
        }
    );
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::NewerGateway);
    assert_eq!(s.gateway_version.as_deref(), Some("13.0.0"));
    assert_eq!(s.app_version, APP);
}

#[test]
fn version_check_error_keeps_running() {
    let (mut p, gen) = checking();
    assert_eq!(
        p.on(Event::VersionChecked {
            gen,
            result: Err("ERR_TIMEOUT".into())
        }),
        Action::ArmStable {
            gen,
            after: STABLE_AFTER
        }
    );
    assert_eq!(p.snapshot().phase, Phase::Running);
}

#[test]
fn unparsable_version_keeps_running() {
    let (mut p, gen) = checking();
    assert_eq!(
        p.on(Event::VersionChecked {
            gen,
            result: Ok("dev".into())
        }),
        Action::ArmStable {
            gen,
            after: STABLE_AFTER
        }
    );
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::Running);
    assert_eq!(s.gateway_version.as_deref(), Some("dev"));
    let mut p = Policy::new("not-a-version");
    let _ = p.on(Event::Boot);
    let g = match p.on(Event::Connected) {
        Action::CheckVersion { gen } => gen,
        other => panic!("expected CheckVersion, got {other:?}"),
    };
    let _ = p.on(Event::VersionChecked {
        gen: g,
        result: Ok(APP.into()),
    });
    assert_eq!(p.snapshot().phase, Phase::Running);
}

#[test]
fn version_checked_outside_checking_is_ignored() {
    let (mut p, gen) = running();
    assert_eq!(
        p.on(Event::VersionChecked {
            gen,
            result: Ok("1.0.0".into())
        }),
        Action::None
    );
    assert_eq!(p.snapshot().phase, Phase::Running);
}

// --- Disconnected ---

#[test]
fn disconnect_from_running_restarts_after_one_second() {
    let (mut p, gen) = running();
    assert_eq!(
        p.on(Event::Disconnected),
        Action::RunStart {
            gen: gen + 1,
            after: BACKOFF[0]
        }
    );
    assert_eq!(p.snapshot().phase, Phase::Starting);
}

#[test]
fn newer_gateway_disconnect_goes_failed() {
    let (mut p, gen) = checking();
    let _ = p.on(Event::VersionChecked {
        gen,
        result: Ok("99.0.0".into()),
    });
    // No RunStart: the app never starts its older gateway on its own.
    assert_eq!(p.on(Event::Disconnected), Action::None);
    assert_eq!(p.gen(), gen + 1);
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::Failed);
    assert_eq!(s.detail.as_deref(), Some(NEWER_GATEWAY_STOPPED_DETAIL));
    // The owner's Start Gateway starts this app's gateway.
    assert_eq!(
        p.on(Event::OwnerStart),
        Action::RunStart {
            gen: gen + 2,
            after: Duration::ZERO
        }
    );
}

#[test]
fn a_new_check_clears_the_previous_gateway_version() {
    let (mut p, _) = running();
    assert_eq!(p.snapshot().gateway_version.as_deref(), Some(APP));
    let g = match p.on(Event::Connected) {
        Action::CheckVersion { gen } => gen,
        other => panic!("expected CheckVersion, got {other:?}"),
    };
    assert_eq!(p.snapshot().gateway_version, None);
    let _ = p.on(Event::VersionChecked {
        gen: g,
        result: Err("ERR_TIMEOUT".into()),
    });
    let s = p.snapshot();
    assert_eq!(s.phase, Phase::Running);
    assert_eq!(s.gateway_version, None);
}

#[test]
fn disconnect_during_check_restarts() {
    let (mut p, gen) = checking();
    assert_eq!(
        p.on(Event::Disconnected),
        Action::RunStart {
            gen: gen + 1,
            after: BACKOFF[0]
        }
    );
    assert_eq!(
        p.on(Event::VersionChecked {
            gen,
            result: Ok(APP.into())
        }),
        Action::None
    );
    assert_eq!(p.snapshot().phase, Phase::Starting);
}

#[test]
fn disconnect_while_starting_is_ignored() {
    let (mut p, _) = booted();
    assert_eq!(p.on(Event::Disconnected), Action::None);
    assert_eq!(p.snapshot().phase, Phase::Starting);
}

// --- UpdateStop (Phase 9 slice 4a) ---

#[test]
fn update_stop_stops_the_gateway_and_reports_instead_of_exiting() {
    let (mut p, gen) = running();
    assert_eq!(p.on(Event::UpdateStop), Action::RunStop { gen: gen + 1 });
    assert_eq!(p.snapshot().phase, Phase::Stopping);
    // The stop takes the gateway down: nothing restarts it.
    assert_eq!(p.on(Event::Disconnected), Action::None);
    assert_eq!(p.on(Event::OwnerStart), Action::None);
    assert_eq!(p.on(Event::StopFinished { gen: gen + 1 }), STOPPED);
}

#[test]
fn update_stop_leaves_a_newer_gateway_alone() {
    let (mut p, gen) = checking();
    let _ = p.on(Event::VersionChecked {
        gen,
        result: Ok("99.0.0".into()),
    });
    assert_eq!(p.snapshot().phase, Phase::NewerGateway);
    assert_eq!(p.on(Event::UpdateStop), Action::Stopped { ran_stop: false });
    assert_eq!(p.snapshot().phase, Phase::Stopping);
}

#[test]
fn update_stop_and_quit_do_not_stack() {
    let (mut p, _) = running();
    let _ = p.on(Event::Quit);
    assert_eq!(p.on(Event::UpdateStop), Action::None);
    let (mut p, _) = running();
    let _ = p.on(Event::UpdateStop);
    assert_eq!(p.on(Event::Quit), Action::None);
}

#[test]
fn update_stop_cancels_a_replacement() {
    let (mut p, gen) = checking();
    let _ = p.on(Event::VersionChecked {
        gen,
        result: Ok("12.2.9".into()),
    });
    let stop = p.on(Event::UpdateStop);
    assert_eq!(stop, Action::RunStop { gen: gen + 2 });
    // The replacement's own stop is superseded; the update's stop does not start a gateway.
    assert_eq!(p.on(Event::StopFinished { gen: gen + 1 }), Action::None);
    assert_eq!(p.on(Event::StopFinished { gen: gen + 2 }), STOPPED);
}
