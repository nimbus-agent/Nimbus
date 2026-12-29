//! A gateway that refuses to stop, because an approved infrastructure change runs. The other R-STOP
//! tests are in `cli_link_exec_tests.rs`.

use super::*;
use crate::cli_link::test_util::TempDir;
use crate::cli_link_exec::fake::{ps_line, FakeSystem, PID};
use crate::cli_link_exec::real::stop_result;
use crate::cli_link_exec::LinkPaths;

#[test]
fn a_gateway_that_refuses_to_stop_gets_no_signal() {
    let t = TempDir::new("stop-refused");
    let paths = LinkPaths::new(&t.0, &t.0.join("Applications").join("Nimbus.app"));
    let exes = paths.headless_gateway_exes();
    let mut sys = FakeSystem::new(&[ps_line(PID, &exes[0])]);
    sys.stop_result = Err(StopError::Refused);
    let why = stop_headless(&sys, &exes).expect_err("it still runs");
    assert!(
        why.contains("approved infrastructure change") && why.contains(&PID.to_string()),
        "{why}"
    );
    assert_eq!(sys.stops.get(), 1);
    assert!(sys.signals().is_empty());
    assert_eq!(sys.sleeps.get(), 0);
}

#[test]
fn only_exit_code_3_is_a_refusal() {
    assert_eq!(stop_result(Some(0)), Ok(()));
    assert_eq!(stop_result(Some(3)), Err(StopError::Refused));
    for code in [Some(1), Some(2), Some(130), None] {
        assert!(
            matches!(stop_result(code), Err(StopError::Failed(_))),
            "{code:?}"
        );
    }
}
