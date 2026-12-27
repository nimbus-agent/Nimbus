//! Phase 9 slice 3d: what the macOS desktop app does on every launch, before the supervisor
//! boots (R-ORDER): take over a headless install's `~/.local/bin` (R-EVERY-LAUNCH), or ask to be
//! moved into Applications (Q1), or refuse to replace a newer headless install (R-REFUSE).
//!
//! The decisions are pure ([`outcome_for`], [`prompt_for`], [`plan_line`]); [`evaluate`] runs
//! the step against an injected [`LinkSystem`] and [`LinkPaths`]; [`conclude`] asks through an
//! injected prompt. Only [`run`] touches the real app: its paths, `$SHELL`, `cli-link.log`
//! (R-LOG) and the native dialogs. A debug build skips the step (R-DEV); on Linux the AppImage's
//! own step runs instead (`first_launch_linux.rs`), and every other OS skips it.

use std::future::Future;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

use crate::cli_link::{
    bundle_of_exe, install_location, plan_cli_link, refusal_message, version_parses, LinkPlan,
    Location,
};
use crate::cli_link_exec::{
    append_log_line, execute, gather_facts, run_cleanup, write_path_blocks, LinkPaths, LinkSystem,
    RealSystem,
};

/// The step's log, in the app's log dir (R-LOG).
const LOG_FILE: &str = "cli-link.log";
const MOVE_TITLE: &str = "Move Nimbus to Applications";
/// Q1: the dialog's Ok button, and its default.
const QUIT_LABEL: &str = "Quit Nimbus";
const KEEP_LABEL: &str = "Keep Running";
const REFUSAL_TITLE: &str = "Nimbus";
const PROCEED: FirstLaunch = FirstLaunch::Proceed { login_item: true };

/// What the launch does once the step has run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FirstLaunch {
    /// Boot the supervisor; register the login item only when `login_item`.
    Proceed { login_item: bool },
    /// Exit without starting a gateway or registering a login item.
    Quit,
}

/// The outcome of a plan. `keep_running` is the Q1 dialog's answer (`None` when none was
/// shown). A failed link (`executed` is `Some(Err)`, already logged) still proceeds, as every
/// other plan does: the app runs its own bundled gateway whatever `~/.local/bin` holds.
/// `_executed` is kept for the call contract (review M7): no execute result changes the outcome.
pub fn outcome_for(
    plan: &LinkPlan,
    _executed: Option<&Result<(), String>>,
    keep_running: Option<bool>,
) -> FirstLaunch {
    match plan {
        // A dev run: there is nothing to move.
        LinkPlan::NotInstalled(Location::NotABundle) => PROCEED,
        // Keep Running links nothing and registers no login item for this path (Q1).
        LinkPlan::NotInstalled(_) if keep_running == Some(true) => {
            FirstLaunch::Proceed { login_item: false }
        }
        LinkPlan::NotInstalled(_) | LinkPlan::Refuse { .. } => FirstLaunch::Quit,
        _ => PROCEED,
    }
}

/// Where the Q1 body says the app is running from.
pub fn location_words(loc: Location) -> &'static str {
    match loc {
        Location::DiskImage => "the disk image",
        // Review M18: the user cannot know the word "translocation".
        Location::Translocated => {
            "a temporary location macOS uses for apps that have not been moved with Finder"
        }
        Location::Elsewhere | Location::Installed | Location::NotABundle => {
            "outside the Applications folder"
        }
    }
}

/// The buttons of a [`Prompt`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Buttons {
    /// Q1: Quit Nimbus (Ok, the default) and Keep Running.
    QuitOrKeepRunning,
    Ok,
}

/// A native dialog to show.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Prompt {
    pub title: String,
    pub body: String,
    pub buttons: Buttons,
}

/// The dialog a plan needs: Q1's move dialog or the refusal; Q2 makes every other plan silent.
pub fn prompt_for(plan: &LinkPlan, app_version: &str) -> Option<Prompt> {
    match plan {
        LinkPlan::NotInstalled(Location::NotABundle) => None,
        LinkPlan::NotInstalled(loc) => Some(Prompt {
            title: MOVE_TITLE.to_string(),
            body: format!(
                "Nimbus is running from {}. Drag Nimbus.app into your Applications folder with Finder, then open it from there. Until then Nimbus does not set up the nimbus command or start at login.",
                location_words(*loc)
            ),
            buttons: Buttons::QuitOrKeepRunning,
        }),
        LinkPlan::Refuse { installed } => Some(Prompt {
            title: REFUSAL_TITLE.to_string(),
            body: refusal_message(installed, app_version),
            buttons: Buttons::Ok,
        }),
        _ => None,
    }
}

/// The `cli-link.log` line for a plan, logged before any dialog; `None` for `Link`, whose
/// `execute` logs what it did.
pub fn plan_line(plan: &LinkPlan, paths: &LinkPaths, app_version: &str) -> Option<String> {
    Some(match plan {
        LinkPlan::NotInstalled(loc) => format!(
            "cli-link: not installed ({}): {}",
            loc.log_name(),
            paths.bundle.display()
        ),
        LinkPlan::UpToDate { .. } => "cli-link: up to date".to_string(),
        LinkPlan::LeaveForeign(name) => format!(
            "cli-link: left {} alone: not a Nimbus install file",
            paths.local_bin.join(name).display()
        ),
        LinkPlan::LeaveNewerApp { bundle, version } => format!(
            "cli-link: left the links to the newer {} (v{version})",
            bundle.display()
        ),
        LinkPlan::Refuse { installed } => format!(
            "cli-link: refused: {}",
            refusal_message(installed, app_version)
        ),
        LinkPlan::Link(_) => return None,
    })
}

/// The plan, and the result of executing it (`Some` only for `Link`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Evaluated {
    pub plan: LinkPlan,
    pub executed: Option<Result<(), String>>,
}

/// Gathers the facts, plans, logs the plan, and carries out a `Link` (or an `UpToDate`
/// plan's cleanup). Blocking: it may stop a gateway (R-STOP).
pub fn evaluate(
    sys: &dyn LinkSystem,
    paths: &LinkPaths,
    location: Location,
    app_version: &str,
    shell: Option<&str>,
) -> Evaluated {
    if !version_parses(app_version) {
        // `plan_cli_link` then compares nothing, so nothing is refused or left to a newer app.
        sys.log(&format!(
            "cli-link: app version {app_version} does not parse; no version is compared"
        ));
    }
    let plan = plan_cli_link(&gather_facts(sys, paths, location, app_version, shell));
    if let Some(line) = plan_line(&plan, paths, app_version) {
        sys.log(&line);
    }
    let executed = match &plan {
        LinkPlan::Link(steps) => {
            let result = execute(sys, paths, steps);
            if let Err(e) = &result {
                sys.log(&format!("cli-link: failed: {e}"));
            }
            Some(result)
        }
        LinkPlan::UpToDate {
            cleanup,
            path_targets,
        } => {
            run_cleanup(sys, paths, cleanup);
            write_path_blocks(sys, paths, path_targets);
            None
        }
        _ => None,
    };
    Evaluated { plan, executed }
}

/// Shows the plan's dialog, if any, through `ask` (which resolves to true for the Ok button),
/// and decides the outcome.
pub async fn conclude<F, Fut>(ev: &Evaluated, app_version: &str, ask: F) -> FirstLaunch
where
    F: FnOnce(Prompt) -> Fut,
    Fut: Future<Output = bool>,
{
    let keep_running = match prompt_for(&ev.plan, app_version) {
        Some(prompt) if prompt.buttons == Buttons::QuitOrKeepRunning => {
            // Ok is Quit Nimbus (review M14).
            let quit_clicked = ask(prompt).await;
            Some(!quit_clicked)
        }
        Some(prompt) => {
            ask(prompt).await;
            None
        }
        None => None,
    };
    outcome_for(&ev.plan, ev.executed.as_ref(), keep_running)
}

/// The outcome when the step could not decide (I1): no dialog was shown and nothing may be
/// assumed, so the login item follows `outcome_for`'s rule for the location, when it is known:
/// only an installed app (or a dev run) registers one. `autostart::first_run` runs once ever, so
/// a `/Volumes` path registered here would stay.
pub fn fallback_outcome(location: Option<Location>) -> FirstLaunch {
    FirstLaunch::Proceed {
        login_item: matches!(location, Some(Location::Installed | Location::NotABundle)),
    }
}

/// Records `line` in the app log and in `cli-link.log`, and falls back.
fn fallback(log_file: Option<&Path>, location: Option<Location>, line: &str) -> FirstLaunch {
    log::warn!("{line}");
    if let Some(file) = log_file {
        append_log_line(file, line);
    }
    fallback_outcome(location)
}

/// Everything the step needs from the running app.
struct Setup {
    sys: RealSystem,
    paths: LinkPaths,
    location: Location,
    app_version: String,
    shell: Option<String>,
}

/// `path` canonical, or as given when it cannot be (review I6).
fn canonical_or_raw(path: PathBuf) -> PathBuf {
    std::fs::canonicalize(&path).unwrap_or(path)
}

fn resolve(app: &AppHandle, log_file: Option<PathBuf>) -> Result<Setup, String> {
    let exe = std::env::current_exe().map_err(|e| format!("cannot locate the app: {e}"))?;
    let exe = canonical_or_raw(exe);
    let bundle = bundle_of_exe(&exe);
    let home = app
        .path()
        .home_dir()
        .map_err(|e| format!("cannot locate the home folder: {e}"))?;
    let home = canonical_or_raw(home);
    let location = install_location(bundle.as_deref(), &home);
    let paths = LinkPaths::new(&home, bundle.as_deref().unwrap_or(&exe));
    let sys = RealSystem {
        bundled: crate::supervisor_run::resolve_paths(app)?,
        state_file: home.join("Library/Application Support/Nimbus/gateway.json"),
        home: home.clone(),
        log_file,
    };
    Ok(Setup {
        sys,
        paths,
        location,
        app_version: app.package_info().version.to_string(),
        shell: std::env::var("SHELL").ok(),
    })
}

/// Shows `prompt` as a native warning dialog; true when its Ok button was clicked.
async fn ask_native(app: &AppHandle, sys: &RealSystem, prompt: Prompt) -> bool {
    use crate::dialog_text::literal;
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let buttons = match prompt.buttons {
        Buttons::QuitOrKeepRunning => {
            MessageDialogButtons::OkCancelCustom(QUIT_LABEL.to_string(), KEEP_LABEL.to_string())
        }
        Buttons::Ok => MessageDialogButtons::Ok,
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(literal(&prompt.body))
        .title(prompt.title.clone())
        .kind(MessageDialogKind::Warning)
        .buttons(buttons)
        .show(move |ok| {
            let _ = tx.send(ok);
        });
    // A dialog that fails to show reports Cancel: for Q1 that is Keep Running, so nothing is
    // linked and no login item is registered, the safe direction. A dialog that never answers
    // blocks this task, and the launch with it. A callback dropped unanswered is logged on its
    // own line and treated as Cancel.
    match rx.await {
        Ok(ok) => {
            if prompt.buttons == Buttons::QuitOrKeepRunning {
                let label = if ok { QUIT_LABEL } else { KEEP_LABEL };
                sys.log(&format!("cli-link: move dialog answered: {label}"));
            }
            ok
        }
        Err(_) => {
            sys.log(&format!(
                "cli-link: dialog \"{}\" closed without an answer",
                prompt.title
            ));
            false
        }
    }
}

/// Runs the step on a macOS or Linux release build (Linux: `linux::run`, slice 3e); every other
/// build proceeds at once. Await it before the supervisor boots, the bridge connects and the
/// login item is registered (R-ORDER).
pub async fn run(app: &AppHandle) -> FirstLaunch {
    // R-DEV: `tauri dev` must never link `target/debug`.
    if cfg!(debug_assertions) {
        return PROCEED;
    }
    if cfg!(target_os = "linux") {
        return linux::run(app).await;
    }
    if !cfg!(target_os = "macos") {
        return PROCEED;
    }
    // First, and on its own, so a failure to resolve anything else is still recorded (I1).
    let log_file = app.path().app_log_dir().ok().map(|d| d.join(LOG_FILE));
    let setup = match resolve(app, log_file.clone()) {
        Ok(s) => s,
        Err(e) => {
            return fallback(
                log_file.as_deref(),
                None,
                &format!("cli-link: skipped: {e}"),
            )
        }
    };
    let location = setup.location;
    let app_version = setup.app_version.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let ev = evaluate(
            &setup.sys,
            &setup.paths,
            setup.location,
            &setup.app_version,
            setup.shell.as_deref(),
        );
        (setup.sys, ev)
    })
    .await;
    let (sys, ev) = match joined {
        Ok(done) => done,
        Err(e) => {
            let line = format!("cli-link: the step did not finish: {e}");
            return fallback(log_file.as_deref(), Some(location), &line);
        }
    };
    conclude(&ev, &app_version, |prompt| ask_native(app, &sys, prompt)).await
}

#[path = "first_launch_linux.rs"]
mod linux;

#[cfg(test)]
#[path = "first_launch_tests.rs"]
mod tests;
