//! Phase 9 slice 3e: the Linux release build's launch step, a `#[path]` child of
//! `first_launch.rs` (whose dialog, log and outcome types it shares). An AppImage takes over
//! `~/.local/bin/nimbus` (`appimage_link.rs`) or refuses to replace a newer install.sh CLI; a
//! `.deb`/`.rpm` install, whose CLI wrappers are in `/usr/local/bin`, does nothing.
//!
//! The decisions are pure ([`linux_outcome`], [`linux_prompt`], [`appimage_from`],
//! [`state_file_for`]); only [`run`] reads the environment and the app.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

use super::{
    append_log_line, ask_native, canonical_or_raw, Buttons, FirstLaunch, Prompt, LOG_FILE, PROCEED,
    REFUSAL_TITLE,
};
use crate::appimage_link::LinuxPlan;
use crate::appimage_link_exec::{evaluate_linux, LinuxPaths};
use crate::cli_link::refusal_message;
use crate::cli_link_exec::RealSystem;

/// Only a refusal quits; every other plan (a failed link included, already logged) proceeds and
/// registers the login item, which on Linux names `$APPIMAGE` wherever it is.
pub fn linux_outcome(plan: &LinuxPlan) -> FirstLaunch {
    match plan {
        LinuxPlan::Refuse { .. } => FirstLaunch::Quit,
        _ => PROCEED,
    }
}

/// The refusal dialog; every other plan is silent.
pub fn linux_prompt(plan: &LinuxPlan, app_version: &str) -> Option<Prompt> {
    match plan {
        LinuxPlan::Refuse { installed } => Some(Prompt {
            title: REFUSAL_TITLE.to_string(),
            body: refusal_message(installed, app_version),
            buttons: Buttons::Ok,
        }),
        _ => None,
    }
}

/// The running AppImage from `$APPIMAGE` (set by the AppImage runtime): `None` when unset, empty
/// or relative.
pub fn appimage_from(value: Option<OsString>) -> Option<PathBuf> {
    let path = PathBuf::from(value?);
    path.is_absolute().then_some(path)
}

/// The CLI's `gateway.json` on Linux (`packages/cli/src/paths.ts`): `$XDG_DATA_HOME/nimbus`, or
/// `<home>/.local/share/nimbus` when that is unset or empty.
pub fn state_file_for(xdg_data_home: Option<OsString>, home: &Path) -> PathBuf {
    let root = xdg_data_home
        .filter(|v| !v.is_empty())
        .map_or_else(|| home.join(".local").join("share"), PathBuf::from);
    root.join("nimbus").join("gateway.json")
}

/// Records `line` and proceeds: the app runs its own gateway whatever `~/.local/bin` holds.
fn skip(log_file: Option<&Path>, line: &str) -> FirstLaunch {
    log::warn!("{line}");
    if let Some(file) = log_file {
        append_log_line(file, line);
    }
    PROCEED
}

struct LinuxSetup {
    sys: RealSystem,
    paths: LinuxPaths,
    app_version: String,
    shell: Option<String>,
}

fn resolve(app: &AppHandle, log_file: Option<PathBuf>) -> Result<LinuxSetup, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| format!("cannot locate the home folder: {e}"))?;
    let home = canonical_or_raw(home);
    let appimage = appimage_from(std::env::var_os("APPIMAGE")).map(canonical_or_raw);
    let sys = RealSystem {
        bundled: crate::supervisor_run::resolve_paths(app)?,
        state_file: state_file_for(std::env::var_os("XDG_DATA_HOME"), &home),
        home: home.clone(),
        log_file,
    };
    Ok(LinuxSetup {
        sys,
        paths: LinuxPaths::new(&home, appimage.as_deref()),
        app_version: app.package_info().version.to_string(),
        shell: std::env::var("SHELL").ok(),
    })
}

/// The Linux step. Await it where the macOS step is awaited (R-ORDER).
pub async fn run(app: &AppHandle) -> FirstLaunch {
    let log_file = app.path().app_log_dir().ok().map(|d| d.join(LOG_FILE));
    let setup = match resolve(app, log_file.clone()) {
        Ok(s) => s,
        Err(e) => return skip(log_file.as_deref(), &format!("cli-link: skipped: {e}")),
    };
    let app_version = setup.app_version.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let ev = evaluate_linux(
            &setup.sys,
            &setup.paths,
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
            return skip(log_file.as_deref(), &line);
        }
    };
    if let Some(prompt) = linux_prompt(&ev.plan, &app_version) {
        ask_native(app, &sys, prompt).await;
    }
    linux_outcome(&ev.plan)
}

#[cfg(test)]
#[path = "first_launch_linux_tests.rs"]
mod tests;
