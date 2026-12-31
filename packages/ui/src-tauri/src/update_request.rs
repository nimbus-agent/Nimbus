//! `nimbus update` in a desktop install: the request the terminal leaves for the app and the progress
//! the app writes back, as files beside `gateway.json`. This module holds the formats, the checks and
//! the file work; `update_request_run.rs` runs a request. The CLI's half is
//! `packages/cli/src/update/desktop-request.ts`; `scripts/desktop/update-request-contract.test.ts` holds the
//! names equal.
//!
//! A request can name a version and nothing else: no URL, path or key. What is installed is
//! decided by the app's own updater (pinned key, signed version, newer stable release only).

use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::desktop_update::valid_version;

/// Passed with `--hidden` by the CLI. It only tells a running app to look for the request file.
pub const UPDATE_REQUESTED_FLAG: &str = "--update-requested";
pub const REQUEST_FILE: &str = "update-request.json";
pub const PROGRESS_PREFIX: &str = "update-progress.";
const CLAIMED_PREFIX: &str = "update-request.";
const CLAIMED_SUFFIX: &str = ".claimed";
const MAX_BYTES: u64 = 4096;
const MAX_AGE_MS: u64 = 120_000;
/// How far in the future a request may be dated: rounding and a small clock step.
const FUTURE_TOLERANCE_MS: u64 = 10_000;
const ID_LENGTH: usize = 32;
const LEFTOVER_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const RENAME_TRIES: u32 = 10;
const RENAME_PAUSE: Duration = Duration::from_millis(50);
/// Windows' "the file is in use by another process".
const SHARING_VIOLATION: i32 = 32;
const MAX_ERROR_CHARS: usize = 500;

/// Counts this process's claims and temp files, so no two share a name.
static SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateRequest {
    pub id: String,
    /// The version the owner said yes to.
    pub version: String,
    /// Unix milliseconds.
    pub requested_at: u64,
}

/// What a claimed file turned out to be.
#[derive(Debug, PartialEq, Eq)]
pub enum Claim {
    Valid(UpdateRequest),
    /// The request can be answered (its id is sound) but not followed.
    Refused {
        id: String,
        reason: String,
    },
    /// Not a request: nothing to answer.
    Unreadable(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Accepted,
    Downloading,
    Installing,
    Installed,
    Failed,
}

impl Phase {
    pub fn is_final(self) -> bool {
        matches!(self, Phase::Installed | Phase::Failed)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Progress {
    pub id: String,
    pub phase: Phase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Unix milliseconds; rewritten while the app works, so the terminal can tell it is alive.
    pub at: u64,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

/// 32 lower-case hex characters: safe as part of a file name.
pub fn valid_id(id: &str) -> bool {
    id.len() == ID_LENGTH
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn progress_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{PROGRESS_PREFIX}{id}.json"))
}

pub fn bounded_error(e: &str) -> String {
    e.chars().take(MAX_ERROR_CHARS).collect()
}

/// Checks a request's text. Everything here happens before any network call.
pub fn read_request(text: &str, now: u64) -> Claim {
    let request: UpdateRequest = match serde_json::from_str(text) {
        Ok(r) => r,
        Err(e) => return Claim::Unreadable(format!("not a request: {e}")),
    };
    if !valid_id(&request.id) {
        return Claim::Unreadable("the request's id is malformed".into());
    }
    let refused = |reason: &str| Claim::Refused {
        id: request.id.clone(),
        reason: reason.to_string(),
    };
    if !valid_version(&request.version) {
        return refused("the requested version is not a release version");
    }
    if request.requested_at > now.saturating_add(FUTURE_TOLERANCE_MS) {
        return refused("the request is dated in the future; check this computer's clock");
    }
    if now.saturating_sub(request.requested_at) > MAX_AGE_MS {
        return refused("the request is too old; run nimbus update again");
    }
    Claim::Valid(request)
}

/// Takes the waiting request, if there is one, so that a start and a second launch never both follow
/// it. The lock decides, not the rename: on Windows two renames of one file at the same moment can
/// both succeed. One process is enough, because the app is single-instance. The file is gone
/// afterwards, so a relaunch after the install finds nothing.
pub fn claim(dir: &Path, now: u64) -> Option<Claim> {
    static CLAIMING: Mutex<()> = Mutex::new(());
    let _held = CLAIMING.lock().unwrap_or_else(PoisonError::into_inner);
    let n = SEQUENCE.fetch_add(1, Ordering::SeqCst);
    let mine = dir.join(format!(
        "{CLAIMED_PREFIX}{}.{n}{CLAIMED_SUFFIX}",
        std::process::id()
    ));
    std::fs::rename(dir.join(REQUEST_FILE), &mine).ok()?;
    let text = read_plain_file(&mine);
    if let Err(e) = std::fs::remove_file(&mine) {
        log::warn!("update request: cannot delete {}: {e}", mine.display());
    }
    Some(match text {
        Ok(t) => read_request(&t, now),
        Err(e) => Claim::Unreadable(e),
    })
}

/// A small regular file's text; a symlink is never followed.
fn read_plain_file(path: &Path) -> Result<String, String> {
    let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("the request is not a plain file".into());
    }
    if meta.len() > MAX_BYTES {
        return Err("the request is too large".into());
    }
    std::fs::read_to_string(path).map_err(|e| e.to_string())
}

/// True for the refusals Windows gives while another process reads the target.
fn is_busy(e: &std::io::Error) -> bool {
    e.kind() == ErrorKind::PermissionDenied || e.raw_os_error() == Some(SHARING_VIOLATION)
}

fn retry_while_busy(
    tries: u32,
    pause: Duration,
    mut op: impl FnMut() -> std::io::Result<()>,
) -> std::io::Result<()> {
    let mut left = tries;
    loop {
        match op() {
            Err(e) if is_busy(&e) && left > 1 => {
                left -= 1;
                std::thread::sleep(pause);
            }
            other => return other,
        }
    }
}

fn create_private(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// Writes one progress file whole: a private temp file, then a rename. The terminal reads the target
/// every 250 ms, and Windows may refuse to replace a file that is being read. A missed
/// `downloading` is followed by another, so only the other phases are worth the wait.
pub fn write_progress(dir: &Path, progress: &Progress) -> std::io::Result<()> {
    let n = SEQUENCE.fetch_add(1, Ordering::SeqCst);
    let tmp = dir.join(format!("{PROGRESS_PREFIX}{}.{n}.tmp", std::process::id()));
    let text = serde_json::to_string(progress).map_err(std::io::Error::other)?;
    let target = progress_path(dir, &progress.id);
    let tries = if progress.phase == Phase::Downloading {
        1
    } else {
        RENAME_TRIES
    };
    let written = create_private(&tmp)
        .and_then(|mut f| f.write_all(text.as_bytes()))
        .and_then(|()| retry_while_busy(tries, RENAME_PAUSE, || std::fs::rename(&tmp, &target)));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

/// True for a name this module writes and a terminal that went away may have left behind.
fn is_leftover_name(name: &str) -> bool {
    name.starts_with(PROGRESS_PREFIX)
        || (name.starts_with(CLAIMED_PREFIX) && name.ends_with(CLAIMED_SUFFIX))
}

/// Deletes progress and claimed files older than a day.
pub fn remove_leftovers(dir: &Path, now: SystemTime) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_name().to_str().is_some_and(is_leftover_name) {
            continue;
        }
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .is_some_and(|age| age > LEFTOVER_AGE);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
#[path = "update_request_tests.rs"]
mod tests;
