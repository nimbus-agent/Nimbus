//! The Linux half of `appimage_cli.rs` (a `#[path]` child): the cache copy and the `exec`.
//!
//! A copy is staged in a fresh `.stage.<pid>.<nanos>` folder and renamed into place only when
//! complete, so an interrupted copy, or two commands at once, never leave a partial copy at the
//! final path. Only a folder this user owns, holding every file, is trusted; an incomplete one
//! nothing runs from is replaced. After a new copy is made, other copies more than an hour old
//! that no running process executes from are removed (an AppImage updated in place, or moved).

use std::ffi::OsString;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime};

use super::{
    cache_root, copy_id, is_copy_id, scrub_appdir, CliSource, BIN_FILES, CACHE_SUBDIR,
    RESOURCE_FILES,
};
use crate::cli_link_exec::proc_exe_listing;

/// How old another copy must be before a new copy prunes it.
const PRUNE_GRACE: Duration = Duration::from_secs(3600);
/// Every file a complete copy holds.
const COPIED_FILES: [&str; 5] = [
    BIN_FILES[0],
    BIN_FILES[1],
    BIN_FILES[2],
    RESOURCE_FILES[0],
    RESOURCE_FILES[1],
];

/// Runs the CLI with `rest`; returns only when it could not be started (the exit code to use).
pub fn run(rest: &[OsString]) -> i32 {
    let exe = match std::env::current_exe().and_then(std::fs::canonicalize) {
        Ok(p) => p,
        Err(e) => return fail(&format!("cannot locate the app: {e}")),
    };
    let Some(beside) = CliSource::beside(&exe) else {
        return fail(&format!("no CLI beside {}", exe.display()));
    };
    let appimage = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute());
    let source = match appimage {
        Some(ai) => match cached_copy(&ai, &beside) {
            Ok(dir) => CliSource {
                bin: dir.clone(),
                resources: dir,
            },
            Err(e) => {
                eprintln!(
                    "nimbus: could not copy this AppImage's CLI to the cache ({e}), so a gateway started here stops when this command ends."
                );
                beside
            }
        },
        None => beside,
    };
    let appdir = std::env::var("APPDIR").ok();
    exec_cli(&source, rest, appdir.as_deref())
}

fn fail(msg: &str) -> i32 {
    eprintln!("nimbus: {msg}");
    127
}

/// `exec`s `<bin>/nimbus`, with `NIMBUS_SIDECAR_DIR` and `NIMBUS_GATEWAY_EXECUTABLE` naming the
/// copy, and every environment entry that points into the AppImage mount removed.
fn exec_cli(src: &CliSource, rest: &[OsString], appdir: Option<&str>) -> i32 {
    let cli = src.bin.join("nimbus");
    let mut cmd = Command::new(&cli);
    cmd.args(rest);
    if let Some(appdir) = appdir {
        for (key, value) in std::env::vars_os() {
            let Some(text) = value.to_str() else { continue };
            match scrub_appdir(text, appdir) {
                None => {
                    cmd.env_remove(&key);
                }
                Some(kept) if kept != text => {
                    cmd.env(&key, kept);
                }
                Some(_) => {}
            }
        }
    }
    cmd.env("NIMBUS_SIDECAR_DIR", &src.resources)
        .env("NIMBUS_GATEWAY_EXECUTABLE", src.bin.join("nimbus-gateway"));
    let err = cmd.exec();
    fail(&format!("cannot run {}: {err}", cli.display()))
}

/// A copy folder this user owns (not a symlink) that holds every copied file.
fn usable(dir: &Path) -> bool {
    owned_dir(dir) && COPIED_FILES.iter().all(|f| dir.join(f).is_file())
}

/// The copy for the AppImage at `appimage`, made from `source` if it is not there yet.
fn cached_copy(appimage: &Path, source: &CliSource) -> Result<PathBuf, String> {
    let meta = std::fs::metadata(appimage).map_err(|e| format!("{}: {e}", appimage.display()))?;
    let id = copy_id(meta.size(), meta.mtime(), meta.mtime_nsec(), meta.ino());
    let home = std::env::var_os("HOME");
    let given = cache_root(
        std::env::var_os("XDG_CACHE_HOME").as_deref(),
        home.as_deref(),
    )
    .join("nimbus")
    .join(CACHE_SUBDIR);
    std::fs::create_dir_all(&given).map_err(|e| format!("{}: {e}", given.display()))?;
    // Canonical, so a copy's path compares with `/proc/<pid>/exe` (always canonical) even when
    // HOME or the cache goes through a symlink: otherwise prune could not see a copy in use.
    let parent = std::fs::canonicalize(&given).map_err(|e| format!("{}: {e}", given.display()))?;
    let dir = parent.join(&id);
    if usable(&dir) {
        touch(&dir);
        return Ok(dir);
    }
    make_copy(&parent, &dir, source)?;
    if let Ok(listing) = proc_exe_listing(Path::new("/proc")) {
        let cutoff = SystemTime::now()
            .checked_sub(PRUNE_GRACE)
            .unwrap_or(SystemTime::UNIX_EPOCH);
        prune(&parent, &id, &running_exes(&listing), cutoff);
    }
    Ok(dir)
}

fn make_copy(parent: &Path, dir: &Path, source: &CliSource) -> Result<(), String> {
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    let stage = parent.join(format!(".stage.{}.{nanos}", std::process::id()));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&stage)
        .map_err(|e| format!("{}: {e}", stage.display()))?;
    let filled = fill(&stage, source).and_then(|()| {
        clear_broken(dir);
        std::fs::rename(&stage, dir).map_err(|e| format!("{}: {e}", dir.display()))
    });
    if filled.is_err() {
        let _ = std::fs::remove_dir_all(&stage);
        // Another command made the same copy first.
        if usable(dir) {
            return Ok(());
        }
    }
    filled
}

/// Removes an incomplete copy of ours at `dir` (a file deleted from it by a cache cleaner, say)
/// that nothing runs from, so the fresh copy can be renamed into its place.
fn clear_broken(dir: &Path) {
    if !owned_dir(dir) || usable(dir) {
        return;
    }
    // A listing that fails counts as in use: nothing is removed on a guess.
    let in_use = match proc_exe_listing(Path::new("/proc")) {
        Ok(l) => running_exes(&l).iter().any(|e| e.starts_with(dir)),
        Err(_) => true,
    };
    if !in_use {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// Marks a reused copy as just used, so another AppImage's prune leaves it its grace period.
/// Best effort.
fn touch(dir: &Path) {
    if let Ok(f) = std::fs::File::open(dir) {
        let _ = f.set_modified(SystemTime::now());
    }
}

fn fill(stage: &Path, source: &CliSource) -> Result<(), String> {
    for (from, name) in source.files() {
        // `fs::copy` keeps each file's mode, so the executables stay executable.
        std::fs::copy(&from, stage.join(name)).map_err(|e| format!("{}: {e}", from.display()))?;
    }
    Ok(())
}

/// The executables in a `<pid> <exe>` listing.
fn running_exes(listing: &str) -> Vec<PathBuf> {
    listing
        .lines()
        .filter_map(|l| l.split_once(' ').map(|(_, exe)| PathBuf::from(exe)))
        .collect()
}

/// Removes the other copies last changed before `cutoff`, and the stages of exited commands,
/// that no `running` executable is under. The grace period keeps a copy another AppImage's
/// command has just made or found, before it reaches `exec`. Best effort: anything that cannot
/// be listed or removed stays.
fn prune(parent: &Path, keep: &str, running: &[PathBuf], cutoff: SystemTime) {
    let Ok(entries) = std::fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let path = entry.path();
        let stale = if is_copy_id(name) {
            name != keep
                && std::fs::symlink_metadata(&path)
                    .and_then(|m| m.modified())
                    .is_ok_and(|t| t < cutoff)
        } else {
            stage_pid(name).is_some_and(|pid| !Path::new("/proc").join(pid.to_string()).exists())
        };
        if stale && owned_dir(&path) && !running.iter().any(|exe| exe.starts_with(&path)) {
            let _ = std::fs::remove_dir_all(&path);
        }
    }
}

/// The pid in `.stage.<pid>.<nanos>`.
fn stage_pid(name: &str) -> Option<u32> {
    name.strip_prefix(".stage.")?
        .split('.')
        .next()?
        .parse()
        .ok()
}

/// A folder (not a symlink) this user owns.
fn owned_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .is_ok_and(|m| m.is_dir() && m.uid() == rustix::process::getuid().as_raw())
}

#[cfg(test)]
#[path = "appimage_cli_linux_tests.rs"]
mod tests;
