use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::*;
use crate::cli_link::test_util::TempDir;
use crate::cli_link::{Cleanup, LinkSteps};
use crate::cli_link_exec::Sig;

/// Records log lines; every process, signal and receipt write panics, so a test proves the step
/// never reached one. Nothing here touches a real process or the real home folder.
#[derive(Default)]
struct LogOnly {
    cli: Option<String>,
    logs: RefCell<Vec<String>>,
}

impl LogOnly {
    fn logs(&self) -> Vec<String> {
        self.logs.borrow().clone()
    }
}

impl LinkSystem for LogOnly {
    fn bundled_stop(&self) -> Result<(), String> {
        panic!("bundled_stop must not run")
    }
    fn processes(&self) -> Result<String, String> {
        panic!("ps must not run")
    }
    fn signal(&self, _pid: u32, _sig: Sig) -> Result<(), String> {
        panic!("signal must not run")
    }
    fn sleep(&self, _d: Duration) {
        panic!("sleep must not run")
    }
    fn cli_version(&self, _cli: &Path) -> Option<String> {
        self.cli.clone()
    }
    fn receipt_version(&self) -> Option<String> {
        None
    }
    fn forget_receipt(&self) -> Result<(), String> {
        panic!("forget_receipt must not run")
    }
    fn log(&self, line: &str) {
        self.logs.borrow_mut().push(line.to_string());
    }
}

const QUIT: FirstLaunch = FirstLaunch::Quit;
const PROCEED: FirstLaunch = FirstLaunch::Proceed { login_item: true };
const PROCEED_NO_LOGIN: FirstLaunch = FirstLaunch::Proceed { login_item: false };
const MOVABLE: [Location; 3] = [
    Location::DiskImage,
    Location::Translocated,
    Location::Elsewhere,
];

fn steps() -> LinkSteps {
    LinkSteps {
        stop_headless: false,
        cleanup: Cleanup::default(),
        path_targets: Vec::new(),
    }
}

fn newer_app() -> LinkPlan {
    LinkPlan::LeaveNewerApp {
        bundle: PathBuf::from("/Applications/Old/Nimbus.app"),
        version: "13.0.0".to_string(),
    }
}

fn refuse() -> LinkPlan {
    LinkPlan::Refuse {
        installed: "99.0.0".to_string(),
    }
}

#[test]
fn outcome_for_a_move_dialog_follows_the_answer() {
    for loc in MOVABLE {
        let plan = LinkPlan::NotInstalled(loc);
        assert_eq!(
            outcome_for(&plan, None, Some(true)),
            PROCEED_NO_LOGIN,
            "{loc:?}"
        );
        assert_eq!(outcome_for(&plan, None, Some(false)), QUIT, "{loc:?}");
        assert_eq!(outcome_for(&plan, None, None), QUIT, "{loc:?}");
    }
}

#[test]
fn outcome_for_not_a_bundle_proceeds_without_a_dialog() {
    let plan = LinkPlan::NotInstalled(Location::NotABundle);
    for keep in [None, Some(true), Some(false)] {
        assert_eq!(outcome_for(&plan, None, keep), PROCEED, "{keep:?}");
    }
}

#[test]
fn outcome_for_a_refusal_always_quits() {
    for keep in [None, Some(true), Some(false)] {
        assert_eq!(outcome_for(&refuse(), None, keep), QUIT, "{keep:?}");
    }
}

#[test]
fn outcome_for_every_other_plan_proceeds_with_the_login_item() {
    let failed: Result<(), String> = Err("cannot create".to_string());
    let ok: Result<(), String> = Ok(());
    let cases = [
        (LinkPlan::UpToDate(Cleanup::default()), None),
        (LinkPlan::LeaveForeign("nimbus"), None),
        (newer_app(), None),
        (LinkPlan::Link(steps()), Some(&ok)),
        (LinkPlan::Link(steps()), Some(&failed)),
        (LinkPlan::Link(steps()), None),
    ];
    for (plan, executed) in cases {
        assert_eq!(outcome_for(&plan, executed, None), PROCEED, "{plan:?}");
    }
}

#[test]
fn location_words_name_each_movable_location() {
    assert_eq!(location_words(Location::DiskImage), "the disk image");
    assert_eq!(
        location_words(Location::Translocated),
        "a temporary location macOS uses for apps that have not been moved with Finder"
    );
    assert_eq!(
        location_words(Location::Elsewhere),
        "outside the Applications folder"
    );
}

#[test]
fn prompt_for_a_movable_location_is_the_move_dialog() {
    let p = prompt_for(&LinkPlan::NotInstalled(Location::DiskImage), "12.3.0");
    assert_eq!(
        p,
        Some(Prompt {
            title: "Move Nimbus to Applications".to_string(),
            body: "Nimbus is running from the disk image. Drag Nimbus.app into your Applications folder with Finder, then open it from there. Until then Nimbus does not set up the nimbus command or start at login.".to_string(),
            buttons: Buttons::QuitOrKeepRunning,
        })
    );
}

#[test]
fn prompt_for_a_refusal_is_the_refusal_text() {
    assert_eq!(
        prompt_for(&refuse(), "12.3.0"),
        Some(Prompt {
            title: "Nimbus".to_string(),
            body: "A newer Nimbus (99.0.0) is installed. This app is 12.3.0; install Nimbus 99.0.0 or newer instead.".to_string(),
            buttons: Buttons::Ok,
        })
    );
}

#[test]
fn prompt_for_anything_else_is_none() {
    for plan in [
        LinkPlan::NotInstalled(Location::NotABundle),
        LinkPlan::UpToDate(Cleanup::default()),
        LinkPlan::LeaveForeign("nimbus"),
        newer_app(),
        LinkPlan::Link(steps()),
    ] {
        assert_eq!(prompt_for(&plan, "12.3.0"), None, "{plan:?}");
    }
}

fn paths_in(home: &Path) -> LinkPaths {
    LinkPaths::new(home, &home.join("Applications").join("Nimbus.app"))
}

#[test]
fn plan_line_is_the_logged_text_for_each_plan() {
    let paths = LinkPaths::new(Path::new("/h"), Path::new("/Volumes/Nimbus/Nimbus.app"));
    let line = |plan: &LinkPlan| plan_line(plan, &paths, "12.3.0");
    assert_eq!(
        line(&LinkPlan::NotInstalled(Location::DiskImage)),
        Some("cli-link: not installed (disk-image): /Volumes/Nimbus/Nimbus.app".to_string())
    );
    assert_eq!(
        line(&LinkPlan::UpToDate(Cleanup::default())),
        Some("cli-link: up to date".to_string())
    );
    assert_eq!(
        line(&LinkPlan::LeaveForeign("nimbus")),
        Some(format!(
            "cli-link: left {} alone: not a Nimbus install file",
            Path::new("/h")
                .join(".local")
                .join("bin")
                .join("nimbus")
                .display()
        ))
    );
    assert_eq!(
        line(&newer_app()),
        Some(
            "cli-link: left the links to the newer /Applications/Old/Nimbus.app (v13.0.0)"
                .to_string()
        )
    );
    assert_eq!(
        line(&refuse()),
        Some("cli-link: refused: A newer Nimbus (99.0.0) is installed. This app is 12.3.0; install Nimbus 99.0.0 or newer instead.".to_string())
    );
    // `execute` logs the link itself.
    assert_eq!(line(&LinkPlan::Link(steps())), None);
}

#[test]
fn evaluate_off_the_applications_folder_only_logs() {
    let t = TempDir::new("fl-dmg");
    let sys = LogOnly::default();
    let paths = paths_in(&t.0);
    let ev = evaluate(&sys, &paths, Location::DiskImage, "12.3.0", None);
    assert_eq!(ev.plan, LinkPlan::NotInstalled(Location::DiskImage));
    assert_eq!(ev.executed, None);
    assert_eq!(
        sys.logs(),
        vec![format!(
            "cli-link: not installed (disk-image): {}",
            paths.bundle.display()
        )]
    );
    assert!(!paths.local_bin.exists());
}

fn write_pkg_wrappers(paths: &LinkPaths) {
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    for name in ["nimbus", "nimbus-gateway"] {
        let text = format!(
            "#!/bin/sh\nexport NIMBUS_DISTRIBUTION_CHANNEL=pkg\nexec \"${{HOME}}/.local/nimbus/bin/{name}\" \"$@\"\n"
        );
        std::fs::write(paths.local_bin.join(name), text).expect("io");
    }
}

#[test]
fn evaluate_logs_a_refusal_and_changes_nothing() {
    let t = TempDir::new("fl-refuse");
    let sys = LogOnly {
        cli: Some("99.0.0".to_string()),
        ..LogOnly::default()
    };
    let paths = paths_in(&t.0);
    write_pkg_wrappers(&paths);
    let before = std::fs::read(paths.local_bin.join("nimbus")).expect("io");
    let ev = evaluate(&sys, &paths, Location::Installed, "12.3.0", None);
    assert_eq!(ev.plan, refuse());
    assert_eq!(ev.executed, None);
    assert_eq!(
        sys.logs(),
        vec!["cli-link: refused: A newer Nimbus (99.0.0) is installed. This app is 12.3.0; install Nimbus 99.0.0 or newer instead.".to_string()]
    );
    assert_eq!(
        std::fs::read(paths.local_bin.join("nimbus")).expect("io"),
        before
    );
}

#[test]
fn evaluate_with_an_unparsable_app_version_logs_it_and_refuses_nothing() {
    let t = TempDir::new("fl-badver");
    let sys = LogOnly::default();
    let paths = paths_in(&t.0);
    let ev = evaluate(&sys, &paths, Location::DiskImage, "dev", None);
    assert_eq!(ev.plan, LinkPlan::NotInstalled(Location::DiskImage));
    assert_eq!(
        sys.logs().first().map(String::as_str),
        Some("cli-link: app version dev does not parse; no version is compared")
    );
}

#[test]
fn evaluate_logs_a_failed_link() {
    let t = TempDir::new("fl-fail");
    let sys = LogOnly::default();
    let paths = paths_in(&t.0);
    // `.local/bin` is a regular file: every entry is absent and the link cannot be made (off unix
    // `execute` is unsupported, which fails the same way).
    std::fs::create_dir_all(t.0.join(".local")).expect("io");
    std::fs::write(&paths.local_bin, b"not a folder").expect("io");
    let ev = evaluate(
        &sys,
        &paths,
        Location::Installed,
        "12.3.0",
        Some("/bin/zsh"),
    );
    assert!(matches!(ev.plan, LinkPlan::Link(_)), "{:?}", ev.plan);
    assert!(matches!(ev.executed, Some(Err(_))), "{:?}", ev.executed);
    // On unix the PATH block is written before the links fail (I2); off unix nothing is.
    let logs = sys.logs();
    let failed: Vec<&String> = logs
        .iter()
        .filter(|l| l.starts_with("cli-link: failed: "))
        .collect();
    assert_eq!(failed.len(), 1, "{logs:?}");
    assert_eq!(logs.last(), failed.first().copied(), "{logs:?}");
    assert!(
        !logs.iter().any(|l| l.starts_with("cli-link: linked ")),
        "{logs:?}"
    );
}

/// A fake installed bundle with `Contents/MacOS/{nimbus,nimbus-gateway}` and our plist,
/// returned canonical (as the app canonicalizes its own path).
#[cfg(unix)]
fn fake_bundle(home: &Path) -> PathBuf {
    let bundle = home.join("Applications").join("Nimbus.app");
    let macos = bundle.join("Contents").join("MacOS");
    std::fs::create_dir_all(&macos).expect("io");
    for name in ["nimbus", "nimbus-gateway"] {
        std::fs::write(macos.join(name), b"bin").expect("io");
    }
    let plist = format!(
        "<plist><dict><key>CFBundleIdentifier</key><string>{}</string><key>CFBundleShortVersionString</key><string>12.3.0</string></dict></plist>",
        crate::cli_link::APP_BUNDLE_ID
    );
    std::fs::write(bundle.join("Contents").join("Info.plist"), plist).expect("io");
    std::fs::canonicalize(&bundle).expect("io")
}

#[cfg(unix)]
#[test]
fn evaluate_links_a_clean_home() {
    let t = TempDir::new("fl-link");
    let sys = LogOnly::default();
    let home = std::fs::canonicalize(&t.0).expect("io");
    let paths = LinkPaths::new(&home, &fake_bundle(&home));
    let ev = evaluate(
        &sys,
        &paths,
        Location::Installed,
        "12.3.0",
        Some("/bin/zsh"),
    );
    assert_eq!(ev.executed, Some(Ok(())));
    let target = std::fs::read_link(paths.local_bin.join("nimbus")).expect("io");
    assert_eq!(target, paths.bundle.join("Contents/MacOS/nimbus"));
    assert!(
        sys.logs()
            .iter()
            .any(|l| l.starts_with("cli-link: linked ")),
        "{:?}",
        sys.logs()
    );
}

#[cfg(unix)]
#[test]
fn evaluate_up_to_date_still_runs_the_cleanup() {
    let t = TempDir::new("fl-uptodate");
    let sys = LogOnly::default();
    let home = std::fs::canonicalize(&t.0).expect("io");
    let paths = LinkPaths::new(&home, &fake_bundle(&home));
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    for name in ["nimbus", "nimbus-gateway"] {
        let target = paths.bundle.join("Contents").join("MacOS").join(name);
        std::os::unix::fs::symlink(target, paths.local_bin.join(name)).expect("io");
    }
    let leftover = paths.pkg_root.join("bin").join("nimbus");
    std::fs::create_dir_all(leftover.parent().expect("parent")).expect("io");
    std::fs::write(&leftover, b"old").expect("io");
    let ev = evaluate(&sys, &paths, Location::Installed, "12.3.0", None);
    assert!(matches!(ev.plan, LinkPlan::UpToDate(_)), "{:?}", ev.plan);
    assert_eq!(ev.executed, None);
    assert!(!leftover.exists());
    let logs = sys.logs();
    assert_eq!(logs[0], "cli-link: up to date");
    assert!(
        logs.contains(&format!("cli-link: removed {}", leftover.display())),
        "{logs:?}"
    );
}

fn evaluated(plan: LinkPlan) -> Evaluated {
    Evaluated {
        plan,
        executed: None,
    }
}

#[tokio::test]
async fn conclude_quit_clicked_quits_and_keep_running_proceeds_without_login() {
    let ev = evaluated(LinkPlan::NotInstalled(Location::Translocated));
    let asked = RefCell::new(Vec::new());
    let quit = conclude(&ev, "12.3.0", |p| {
        asked.borrow_mut().push(p);
        async { true }
    })
    .await;
    assert_eq!(quit, QUIT);
    let keep = conclude(&ev, "12.3.0", |_| async { false }).await;
    assert_eq!(keep, PROCEED_NO_LOGIN);
    let asked = asked.into_inner();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].buttons, Buttons::QuitOrKeepRunning);
}

#[tokio::test]
async fn conclude_a_refusal_quits_whichever_button() {
    for answer in [true, false] {
        let out = conclude(&evaluated(refuse()), "12.3.0", |p| {
            assert_eq!(p.buttons, Buttons::Ok);
            async move { answer }
        })
        .await;
        assert_eq!(out, QUIT);
    }
}

#[tokio::test]
async fn conclude_shows_no_dialog_for_a_link() {
    let ev = Evaluated {
        plan: LinkPlan::Link(steps()),
        executed: Some(Err("boom".to_string())),
    };
    let out = conclude(&ev, "12.3.0", |_| -> std::future::Ready<bool> {
        panic!("Q2: linking is silent")
    })
    .await;
    assert_eq!(out, PROCEED);
}

/// I1: when the step cannot decide, a login item is registered only where `outcome_for` would
/// register one (an installed app, or a dev run); `autostart::first_run` is once-only, so a
/// `/Volumes` path registered here would stick.
#[test]
fn fallback_outcome_registers_a_login_item_only_where_outcome_for_would() {
    assert_eq!(fallback_outcome(None), PROCEED_NO_LOGIN);
    assert_eq!(fallback_outcome(Some(Location::Installed)), PROCEED);
    assert_eq!(fallback_outcome(Some(Location::NotABundle)), PROCEED);
    for loc in MOVABLE {
        assert_eq!(fallback_outcome(Some(loc)), PROCEED_NO_LOGIN, "{loc:?}");
    }
}

#[test]
fn fallback_records_its_line_in_the_log_file() {
    let t = TempDir::new("fl-fallback");
    let file = t.0.join("logs").join("cli-link.log");
    let out = fallback(Some(&file), None, "cli-link: skipped: no home");
    assert_eq!(out, PROCEED_NO_LOGIN);
    let text = std::fs::read_to_string(&file).expect("io");
    let (stamp, rest) = text.trim_end().split_once(' ').expect("stamp");
    assert!(stamp.ends_with('Z'), "{text}");
    assert_eq!(rest, "cli-link: skipped: no home");
    assert_eq!(
        fallback(None, Some(Location::DiskImage), "cli-link: x"),
        PROCEED_NO_LOGIN
    );
}
