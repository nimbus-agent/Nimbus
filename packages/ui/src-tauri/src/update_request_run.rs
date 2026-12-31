//! Runs the update `nimbus update` asked for in a desktop install (see `update_request.rs`). The app
//! installs it with the function behind the Settings button; this module takes the request, checks
//! that the signed offer is the version the owner agreed to, and tells the terminal how it goes.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime};

use tauri::{AppHandle, Manager};

use crate::desktop_update::install_guard;
use crate::desktop_update_run::{channel, check_now, install_offer, state_file, DesktopUpdate};
use crate::supervisor_run::{booted, quit_started};
use crate::update_request::{
    bounded_error, claim, now_ms, remove_leftovers, write_progress, Claim, Phase, Progress,
    UpdateRequest,
};

/// The terminal gives up after 60 s without a sign of life.
const HEARTBEAT: Duration = Duration::from_secs(5);
const CLOSING: &str = "Nimbus is closing; try again";
const NOT_SET_UP: &str = "open the Nimbus app once to finish setting it up, then try again";
const BUSY: &str = "an update or a rollback is under way";
const NO_OFFER: &str = "no update for this computer was found; it may already be installed";

/// Tells the waiting terminal how the update goes. Nothing is written after a final phase.
pub struct Reporter {
    dir: PathBuf,
    last: Mutex<Progress>,
}

impl Reporter {
    fn new(dir: PathBuf, id: String) -> Self {
        let reporter = Self {
            dir,
            last: Mutex::new(Progress {
                id,
                phase: Phase::Accepted,
                percent: None,
                error: None,
                at: now_ms(),
            }),
        };
        reporter.beat();
        reporter
    }

    fn change(&self, apply: impl FnOnce(&mut Progress)) {
        let mut last = self.last.lock().unwrap_or_else(PoisonError::into_inner);
        if last.phase.is_final() {
            return;
        }
        apply(&mut last);
        last.at = now_ms();
        if let Err(e) = write_progress(&self.dir, &last) {
            log::warn!("update request: cannot write the progress: {e}");
        }
    }

    /// Writes the current phase again with a new time.
    fn beat(&self) {
        self.change(|_| {});
    }

    pub fn downloading(&self, percent: Option<u8>) {
        self.change(|p| {
            p.phase = Phase::Downloading;
            p.percent = percent;
        });
    }

    pub fn installing(&self) {
        self.change(|p| {
            p.phase = Phase::Installing;
            p.percent = None;
        });
    }

    pub fn installed(&self) {
        self.change(|p| p.phase = Phase::Installed);
    }

    pub fn failed(&self, error: &str) {
        self.change(|p| {
            p.phase = Phase::Failed;
            p.percent = None;
            p.error = Some(bounded_error(error));
        });
    }
}

/// Why the signed offer is not installed, or `None` when it is the version the owner agreed to.
fn offer_refusal(requested: &str, offered: Option<&str>) -> Option<String> {
    match offered {
        None => Some(NO_OFFER.to_string()),
        Some(v) if v == requested => None,
        Some(v) => Some(format!(
            "the newest version is now {v}; run nimbus update again"
        )),
    }
}

/// Claims the waiting request. A request that cannot be followed is answered here.
fn take(app: &AppHandle) -> Option<(UpdateRequest, Reporter)> {
    let dir = state_file(app)?.parent()?.to_path_buf();
    match claim(&dir, now_ms())? {
        Claim::Valid(request) => {
            let reporter = Reporter::new(dir, request.id.clone());
            Some((request, reporter))
        }
        Claim::Refused { id, reason } => {
            log::warn!("update request: refused: {reason}");
            Reporter::new(dir, id).failed(&reason);
            None
        }
        Claim::Unreadable(why) => {
            log::warn!("update request: ignored: {why}");
            None
        }
    }
}

/// After `boot`, on every start: follows a request the terminal left before it started the app.
pub fn at_startup(app: &AppHandle) {
    if let Some(dir) = state_file(app).as_deref().and_then(|f| f.parent()) {
        remove_leftovers(dir, SystemTime::now());
    }
    follow(app);
}

/// The terminal launched the app while it runs. Before `boot` the file is left for `at_startup`.
pub fn on_second_launch(app: &AppHandle) {
    if booted() || quit_started() {
        follow(app);
    }
}

/// The first-launch step ended the app before it could update anything.
pub fn refuse_at_first_launch_quit(app: &AppHandle) {
    if let Some((_, reporter)) = take(app) {
        reporter.failed(NOT_SET_UP);
    }
}

fn follow(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some((request, reporter)) = take(&app) else {
            return;
        };
        log::info!("update request: {} from the terminal", request.version);
        let reporter = Arc::new(reporter);
        let beating = reporter.clone();
        let heart = tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(HEARTBEAT).await;
                beating.beat();
            }
        });
        if let Err(e) = run(&app, &request, &reporter).await {
            log::warn!("update request: {e}");
            reporter.failed(&e);
        }
        heart.abort();
    });
}

async fn run(app: &AppHandle, request: &UpdateRequest, reporter: &Reporter) -> Result<(), String> {
    if quit_started() {
        return Err(CLOSING.into());
    }
    // The offer is not known yet, so only the channel and the slot can refuse here.
    install_guard(&channel(app), true, false).map_err(|refusal| refusal.message())?;
    let state = app.state::<DesktopUpdate>();
    let slot = state.try_begin().ok_or(BUSY)?;
    let found = check_now(app)
        .await
        .map_err(|e| format!("the check for updates failed: {e}"))?;
    if let Some(why) = offer_refusal(&request.version, found.as_ref().map(|u| u.version.as_str())) {
        return Err(why);
    }
    let update = found.ok_or(NO_OFFER)?;
    install_offer(app, slot, update, Some(reporter)).await
}

#[cfg(test)]
#[path = "update_request_run_tests.rs"]
mod tests;
