//! Policy tests for `UpdateStop` (Phase 9 slice 4a), moved out of `supervisor_tests.rs` to keep it
//! under the 500-line cap (slice 5b).

use super::tests::*;
use super::*;

const STOPPED: Action = Action::Stopped { ran_stop: true };

#[test]
fn update_stop_stops_the_gateway_and_reports_instead_of_exiting() {
    let (mut p, gen) = running();
    assert_eq!(p.on(Event::UpdateStop), Action::RunStop { gen: gen + 1 });
    assert_eq!(p.snapshot().phase, Phase::Stopping);
    // The stop takes the gateway down: nothing restarts it.
    assert_eq!(p.on(Event::Disconnected), Action::None);
    assert_eq!(p.on(Event::OwnerStart), Action::None);
    assert_eq!(
        p.on(Event::StopFinished {
            gen: gen + 1,
            ok: true
        }),
        STOPPED
    );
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
    assert_eq!(
        p.on(Event::StopFinished {
            gen: gen + 1,
            ok: true
        }),
        Action::None
    );
    assert_eq!(
        p.on(Event::StopFinished {
            gen: gen + 2,
            ok: true
        }),
        STOPPED
    );
}
