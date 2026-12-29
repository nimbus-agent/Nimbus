//! R-STOP over the fake seam, plus the guards on the real seam. Runs on every OS: no test here
//! creates a symlink, and none reaches a real process except the one impossible-pid signal.

use super::fake::{ps_line, FakeSystem, PID};
use super::test_util::TempDir;
use super::*;

fn exes(t: &TempDir) -> (LinkPaths, Vec<PathBuf>) {
    let paths = LinkPaths::new(&t.0, &t.0.join("Applications").join("Nimbus.app"));
    let exes = paths.headless_gateway_exes();
    (paths, exes)
}

fn matching(exe: &Path) -> String {
    ps_line(PID, exe)
}

/// `n` copies of `s`.
fn times(n: usize, s: &str) -> Vec<String> {
    vec![s.to_string(); n]
}

#[test]
fn headless_gateway_exes_are_the_two_install_paths() {
    let t = TempDir::new("exes");
    let (paths, exes) = exes(&t);
    let gw = "nimbus-gateway";
    assert!(exes.contains(&paths.local_bin.join(gw)));
    assert!(exes.contains(&paths.pkg_root.join("bin").join(gw)));
    // Neither dir exists, so no canonical form differs: exactly the two literals.
    assert_eq!(exes.len(), 2, "{exes:?}");
    assert_eq!(paths.local_bin, t.0.join(".local").join("bin"));
    assert_eq!(paths.pkg_root, t.0.join(".local").join("nimbus"));
}

#[test]
fn headless_gateway_exes_add_the_canonical_form_once() {
    let t = TempDir::new("exes-canon");
    let (paths, _) = exes(&t);
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    let canon = std::fs::canonicalize(&paths.local_bin)
        .expect("io")
        .join("nimbus-gateway");
    let exes = paths.headless_gateway_exes();
    assert!(exes.contains(&canon), "{exes:?}");
    let mut dedup = exes.clone();
    dedup.sort();
    dedup.dedup();
    assert_eq!(dedup.len(), exes.len(), "{exes:?}");
}

#[test]
fn stop_with_no_headless_gateway_does_nothing() {
    let t = TempDir::new("stop-none");
    let (_, exes) = exes(&t);
    let sys = FakeSystem::new(&[ps_line(7, Path::new("/usr/bin/other"))]);
    assert_eq!(stop_headless(&sys, &exes), Ok(()));
    assert_eq!(sys.stops.get(), 0);
    assert!(sys.signals().is_empty());
    assert!(sys.logs.borrow().is_empty());
}

#[test]
fn stop_that_nimbus_stop_satisfies_sends_no_signal() {
    let t = TempDir::new("stop-ok");
    let (_, exes) = exes(&t);
    let sys = FakeSystem::new(&[matching(&exes[0]), String::new()]);
    assert_eq!(stop_headless(&sys, &exes), Ok(()));
    assert_eq!(sys.stops.get(), 1);
    assert!(sys.signals().is_empty());
    let want = format!(
        "Stopped 1 running Nimbus process(es) from {}.",
        exes[0].display()
    );
    assert!(sys.logged(&want), "{:?}", sys.logs.borrow());
}

#[test]
fn stop_escalates_term_then_kill_then_fails() {
    let t = TempDir::new("stop-stuck");
    let (_, exes) = exes(&t);
    let sys = FakeSystem::new(&[matching(&exes[0])]);
    assert!(stop_headless(&sys, &exes).is_err());
    assert_eq!(sys.signals(), vec![(PID, Sig::Term), (PID, Sig::Kill)]);
    // 10 polls after `nimbus stop`, 10 after TERM, 5 after KILL, each one second apart.
    assert_eq!(sys.sleeps.get(), 25);
    assert!(!sys.logged("Stopped"), "{:?}", sys.logs.borrow());
    for sig in ["Term", "Kill"] {
        let sent = format!("cli-link: sent {sig} to pid {PID} ({})", exes[0].display());
        assert!(sys.logged(&sent), "{:?}", sys.logs.borrow());
    }
}

#[test]
fn stop_continues_after_nimbus_stop_fails() {
    let t = TempDir::new("stop-fails");
    let (_, exes) = exes(&t);
    // F4: the snapshot and all 10 polls after `nimbus stop` see the pid; it is gone right after
    // TERM, so exactly one Term and no Kill.
    let mut q = times(11, &matching(&exes[0]));
    q.push(String::new());
    let mut sys = FakeSystem::new(&q);
    sys.stop_result = Err(StopError::Failed("stale gateway.json".to_string()));
    assert_eq!(stop_headless(&sys, &exes), Ok(()));
    assert_eq!(sys.stops.get(), 1);
    assert_eq!(sys.signals(), vec![(PID, Sig::Term)]);
    assert!(sys.logged("stale gateway.json"), "{:?}", sys.logs.borrow());
    assert!(sys.logged("Stopped 1 running Nimbus process(es)"));
    let sent = format!("cli-link: sent Term to pid {PID} ({})", exes[0].display());
    assert!(sys.logged(&sent), "{:?}", sys.logs.borrow());
    assert!(!sys.logged("cli-link: sent Kill"));
}

#[test]
fn stop_never_signals_a_recycled_pid() {
    let t = TempDir::new("stop-recycled");
    let (_, exes) = exes(&t);
    let sys = FakeSystem::new(&[
        matching(&exes[0]),
        ps_line(PID, Path::new("/usr/bin/other")),
    ]);
    assert_eq!(stop_headless(&sys, &exes), Ok(()));
    assert!(sys.signals().is_empty());
}

#[test]
fn stop_ignores_signal_errors_until_the_final_check() {
    let t = TempDir::new("stop-sigerr");
    let (_, exes) = exes(&t);
    // Alive through the snapshot, the 10 polls after `nimbus stop` and the 10 after TERM; gone
    // after KILL.
    let mut q = times(21, &matching(&exes[0]));
    q.push(String::new());
    let mut sys = FakeSystem::new(&q);
    sys.failing_signal = Some(Sig::Term);
    assert_eq!(stop_headless(&sys, &exes), Ok(()));
    assert_eq!(sys.signals(), vec![(PID, Sig::Term), (PID, Sig::Kill)]);
    assert!(sys.logged("fake Term failure"), "{:?}", sys.logs.borrow());
    assert!(
        !sys.logged("cli-link: sent Term"),
        "a failed signal is not logged as sent"
    );
    assert!(sys.logged("cli-link: sent Kill"));
}

/// `n` successful readings of `s`.
fn oks(n: usize, s: &str) -> Vec<Result<String, String>> {
    vec![Ok(s.to_string()); n]
}

fn ps_err() -> Result<String, String> {
    Err("ps broke".to_string())
}

#[test]
fn stop_continues_past_a_mid_window_ps_failure() {
    let t = TempDir::new("stop-midfail");
    let (_, exes) = exes(&t);
    let m = matching(&exes[0]);
    let sys = FakeSystem::with_ps(vec![Ok(m), ps_err(), Ok(String::new())]);
    assert_eq!(stop_headless(&sys, &exes), Ok(()));
    assert!(sys.signals().is_empty());
}

/// Minor 1: the stop window's LAST `ps` fails; `ps` is read again before TERM, so the signal is
/// not skipped.
#[test]
fn stop_rereads_ps_before_signalling_after_a_failed_window_end() {
    let t = TempDir::new("stop-reread");
    let (_, exes) = exes(&t);
    let m = matching(&exes[0]);
    let mut q = oks(10, &m); // snapshot + 9 polls
    q.push(ps_err()); // the 10th poll
    q.push(Ok(m)); // the re-read
    q.push(Ok(String::new())); // gone after TERM
    let sys = FakeSystem::with_ps(q);
    assert_eq!(stop_headless(&sys, &exes), Ok(()));
    assert_eq!(sys.signals(), vec![(PID, Sig::Term)]);
    assert_eq!(sys.ps_calls.get(), 14); // and the final scan for a newly started gateway
}

/// A gateway started (a concurrent `nimbus start`) while the snapshot's pid stopped is not in
/// the snapshot: the step fails rather than move the links under it, and never kills it.
#[test]
fn stop_fails_when_a_new_gateway_starts_during_the_stop() {
    let t = TempDir::new("stop-restarted");
    let (_, exes) = exes(&t);
    let replacement = ps_line(PID - 1, &exes[0]);
    let sys = FakeSystem::new(&[matching(&exes[0]), replacement]);
    let err = stop_headless(&sys, &exes).expect_err("a new gateway runs");
    assert!(err.contains(&format!("pid [{}]", PID - 1)), "{err}");
    assert!(sys.signals().is_empty(), "{:?}", sys.signals());
    assert!(!sys.logged("Stopped "));
}

/// `nimbus stop` signals gateway.json's pid; when that pid is not one of the listed headless
/// gateways (or there is none), it is not run, and only the filtered signals stop them.
#[test]
fn stop_runs_nimbus_stop_only_for_a_listed_recorded_pid() {
    let t = TempDir::new("stop-recorded");
    let (_, exes) = exes(&t);
    for (recorded, needle) in [
        (Some(PID - 7), "gateway.json names pid"),
        (None, "no gateway.json pid"),
    ] {
        let mut q = oks(11, &matching(&exes[0])); // snapshot + the 10 polls after the skip
        q.push(Ok(String::new())); // gone after TERM
        let mut sys = FakeSystem::with_ps(q);
        sys.recorded_pid = recorded;
        let _ = stop_headless(&sys, &exes);
        assert_eq!(sys.stops.get(), 0, "{recorded:?}");
        assert!(sys.logged(needle), "{:?}", sys.logs.borrow());
        assert_eq!(sys.signals().first(), Some(&(PID, Sig::Term)));
    }
}

#[test]
fn stop_fails_when_the_reread_before_term_fails_too() {
    let t = TempDir::new("stop-reread-fail");
    let (_, exes) = exes(&t);
    let mut q = oks(10, &matching(&exes[0]));
    q.push(ps_err()); // repeats: the re-read fails as well
    let sys = FakeSystem::with_ps(q);
    assert!(stop_headless(&sys, &exes).is_err());
    assert!(sys.signals().is_empty());
}

/// A TERM window whose end and re-read both fail ends the step: no KILL ever follows a window
/// that could not be read.
#[test]
fn stop_never_kills_after_an_unread_term_window() {
    let t = TempDir::new("stop-no-kill");
    let (_, exes) = exes(&t);
    let mut q = oks(20, &matching(&exes[0])); // snapshot + 10 + 9 polls after TERM
    q.push(ps_err());
    let sys = FakeSystem::with_ps(q);
    assert!(stop_headless(&sys, &exes).is_err());
    assert_eq!(sys.signals(), vec![(PID, Sig::Term)]);
}

#[test]
fn stop_fails_when_the_final_poll_fails() {
    let t = TempDir::new("stop-final-fail");
    let (_, exes) = exes(&t);
    // snapshot + 10 + 10 + 4 readings that match, then the 5th poll after KILL fails.
    let mut q = oks(25, &matching(&exes[0]));
    q.push(ps_err());
    let sys = FakeSystem::with_ps(q);
    let run = stop_headless(&sys, &exes);
    assert!(
        run.as_ref().is_err_and(|e| e.contains("ps broke")),
        "{run:?}"
    );
    assert_eq!(sys.signals(), vec![(PID, Sig::Term), (PID, Sig::Kill)]);
}

#[test]
fn stop_counts_each_exe_separately() {
    let t = TempDir::new("stop-two");
    let (_, exes) = exes(&t);
    let pkg_exe = exes
        .iter()
        .find(|e| e.starts_with(t.0.join(".local").join("nimbus")))
        .expect("pkg exe")
        .clone();
    let both = format!(
        "{}{}{}",
        ps_line(11, &exes[0]),
        ps_line(12, &pkg_exe),
        ps_line(13, &pkg_exe)
    );
    let sys = FakeSystem::new(&[both, String::new()]);
    assert_eq!(stop_headless(&sys, &exes), Ok(()));
    assert!(sys.logged(&format!(
        "Stopped 1 running Nimbus process(es) from {}.",
        exes[0].display()
    )));
    assert!(sys.logged(&format!(
        "Stopped 2 running Nimbus process(es) from {}.",
        pkg_exe.display()
    )));
}

#[test]
fn stop_fails_closed_when_ps_cannot_run() {
    struct NoPs(FakeSystem);
    impl LinkSystem for NoPs {
        fn bundled_stop(&self) -> Result<(), StopError> {
            self.0.bundled_stop()
        }
        fn recorded_gateway_pid(&self) -> Option<u32> {
            self.0.recorded_gateway_pid()
        }
        fn processes(&self) -> Result<String, String> {
            Err("no ps".to_string())
        }
        fn signal(&self, pid: u32, sig: Sig) -> Result<(), String> {
            self.0.signal(pid, sig)
        }
        fn sleep(&self, d: Duration) {
            self.0.sleep(d)
        }
        fn cli_version(&self, cli: &Path) -> Option<String> {
            self.0.cli_version(cli)
        }
        fn receipt_version(&self) -> Option<String> {
            None
        }
        fn forget_receipt(&self) -> Result<(), String> {
            Ok(())
        }
        fn log(&self, line: &str) {
            self.0.log(line)
        }
    }
    let t = TempDir::new("stop-nops");
    let (_, exes) = exes(&t);
    let sys = NoPs(FakeSystem::new(&[]));
    assert!(stop_headless(&sys, &exes).is_err());
    assert!(sys.0.signals().is_empty());
}

#[cfg(not(unix))]
#[test]
fn execute_is_unsupported_off_unix() {
    let t = TempDir::new("exec-win");
    let (paths, _) = exes(&t);
    let sys = FakeSystem::new(&[]);
    let steps = LinkSteps {
        stop_headless: false,
        cleanup: Cleanup::default(),
        path_targets: Vec::new(),
    };
    assert_eq!(
        execute(&sys, &paths, &steps),
        Err("unsupported".to_string())
    );
    assert!(!paths.local_bin.exists());
}

/// F2: the only real signal any test sends. The pid is above every OS's `pid_max`, so `kill`
/// answers ESRCH, which counts as success.
#[cfg(unix)]
#[test]
fn real_signal_to_an_impossible_pid_is_ok() {
    let t = TempDir::new("real-signal");
    let sys = RealSystem {
        bundled: crate::sidecar::bundled_paths(&t.0, &t.0, crate::gateway_endpoint::Os::Mac),
        home: t.0.clone(),
        log_file: None,
        state_file: t.0.join("gateway.json"),
    };
    assert_eq!(sys.signal(PID, Sig::Term), Ok(()));
}

#[test]
fn receipt_probe_keeps_a_failed_run_apart_from_an_absent_receipt() {
    use super::real::{receipt_probe, ReceiptProbe};
    assert_eq!(
        receipt_probe(Ok((
            true,
            "package-id: dev.nimbus.headless\nversion: 12.3.0\n".into()
        ))),
        ReceiptProbe::Present(Some("12.3.0".into()))
    );
    // A receipt whose version does not parse is still a receipt (it is forgotten).
    assert_eq!(
        receipt_probe(Ok((true, "package-id: dev.nimbus.headless\n".into()))),
        ReceiptProbe::Present(None)
    );
    assert_eq!(
        receipt_probe(Ok((false, String::new()))),
        ReceiptProbe::Absent
    );
    assert_eq!(
        receipt_probe(Err("timed out".into())),
        ReceiptProbe::Unknown("timed out".into())
    );
}

/// F2: the ESRCH mapping as a pure function; no signal is sent.
#[cfg(unix)]
#[test]
fn signal_outcome_maps_esrch_to_ok() {
    use super::real::signal_outcome;
    use rustix::io::Errno;
    assert_eq!(signal_outcome(Ok(())), Ok(()));
    assert_eq!(signal_outcome(Err(Errno::SRCH)), Ok(()));
    assert!(signal_outcome(Err(Errno::PERM)).is_err());
}

#[test]
fn real_system_log_appends_timestamped_lines() {
    let t = TempDir::new("real-log");
    let file = t.0.join("logs").join("cli-link.log");
    let sys = RealSystem {
        bundled: crate::sidecar::bundled_paths(&t.0, &t.0, crate::gateway_endpoint::Os::Mac),
        home: t.0.clone(),
        log_file: Some(file.clone()),
        state_file: t.0.join("gateway.json"),
    };
    sys.log("cli-link: up to date");
    sys.log("cli-link: second");
    let text = std::fs::read_to_string(&file).expect("io");
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 2, "{text}");
    let (stamp, rest) = lines[0].split_once(' ').expect("stamp");
    assert_eq!(stamp.len(), "2026-12-08T00:00:00Z".len(), "{stamp}");
    assert!(stamp.ends_with('Z'), "{stamp}");
    assert_eq!(rest, "cli-link: up to date");
    assert!(text.ends_with('\n'));
}

/// A version probe that cannot run is unknown (the step goes on) and says why in the log.
/// Nothing is executed: the CLI path does not exist.
#[test]
fn real_cli_version_that_cannot_run_is_unknown_and_logged() {
    let t = TempDir::new("real-cli-version");
    let file = t.0.join("cli-link.log");
    let sys = RealSystem {
        bundled: crate::sidecar::bundled_paths(&t.0, &t.0, crate::gateway_endpoint::Os::Mac),
        home: t.0.clone(),
        log_file: Some(file.clone()),
        state_file: t.0.join("gateway.json"),
    };
    let cli = t.0.join("no-such-nimbus");
    assert_eq!(sys.cli_version(&cli), None);
    let text = std::fs::read_to_string(&file).expect("io");
    let expected = format!("cli-link: version of {} unknown: cannot run", cli.display());
    assert!(text.contains(&expected), "{text}");
}

/// F3: the exec module builds every path from the injected home. Its non-test source never
/// reads the environment, names the home variable, or hardcodes a macOS user folder. The
/// needles are built by concatenation so this file never contains them.
#[test]
fn exec_source_never_reaches_for_the_real_home() {
    let sources = [
        ("cli_link_exec.rs", include_str!("cli_link_exec.rs")),
        ("cli_link_real.rs", include_str!("cli_link_real.rs")),
        ("cli_link_stop.rs", include_str!("cli_link_stop.rs")),
    ];
    let needles = [
        ["\"", "HO", "ME", "\""].concat(),
        ["home", "_dir"].concat(),
        ["/Us", "ers/"].concat(),
        ["env::", "var"].concat(),
    ];
    for (name, src) in sources {
        for needle in &needles {
            assert!(!src.contains(needle.as_str()), "{name} contains {needle}");
        }
    }
}

/// Slice 3e: Linux reads each process's executable from `/proc/<pid>/exe`, in `ps`'s form.
#[cfg(unix)]
#[test]
fn the_proc_listing_reads_each_numeric_exe_link() {
    let t = TempDir::new("proc-listing");
    let exe = t.0.join("bin").join("nimbus-gateway");
    for (dir, link) in [("123", true), ("self", true), ("456", false)] {
        let d = t.0.join("proc").join(dir);
        std::fs::create_dir_all(&d).expect("io");
        if link {
            std::os::unix::fs::symlink(&exe, d.join("exe")).expect("io");
        }
    }
    let out = super::real::proc_exe_listing(&t.0.join("proc")).expect("listed");
    assert_eq!(out, format!("123 {}\n", exe.display()));
    assert!(super::real::proc_exe_listing(&t.0.join("missing")).is_err());
}
