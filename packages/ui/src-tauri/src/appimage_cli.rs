//! Phase 9 slice 3e: `<AppImage> --cli <args>` runs the bundled `nimbus` CLI, never the app.
//!
//! `main()` calls [`run_cli_if_requested`] first, before Tauri, GTK or single-instance start, so
//! it works over SSH with no display and is never forwarded to a running app. On Linux the CLI,
//! the gateway and their sidecars are copied once per AppImage file into
//! `<cache>/nimbus/desktop-appimage/<id>` and run from there: the AppImage's FUSE mount lasts
//! only as long as this process, and a gateway that `nimbus start` leaves running must not run
//! from it (the headless AppImage's `AppRun` does the same). A `.deb`/`.rpm` install runs the
//! CLI beside the app directly. Every other OS ignores `--cli`.
// The pure helpers serve the Linux child module; elsewhere only their tests use them.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

/// The first argument that selects the CLI.
pub const CLI_FLAG: &str = "--cli";
/// The copied files: from the app's `bin` folder, then from its resource folder.
const BIN_FILES: [&str; 3] = ["nimbus", "nimbus-gateway", "nimbus-sandbox-helper"];
const RESOURCE_FILES: [&str; 2] = ["vec0.so", "nimbus-channel"];
/// The cache folder's parent, under `<cache>/nimbus`. Not the headless AppImage's `appimage`:
/// that copy has no `desktop` channel marker.
const CACHE_SUBDIR: &str = "desktop-appimage";

/// Whether `args` (as `std::env::args_os`, program first) ask for the CLI.
pub fn wants_cli(args: &[OsString]) -> bool {
    args.get(1).is_some_and(|a| a == CLI_FLAG)
}

/// `$XDG_CACHE_HOME` when absolute (a relative one is invalid, per XDG), else `<home>/.cache`.
pub fn cache_root(xdg_cache_home: Option<&OsStr>, home: Option<&OsStr>) -> PathBuf {
    match xdg_cache_home.map(Path::new) {
        Some(p) if p.is_absolute() => p.to_path_buf(),
        _ => Path::new(home.unwrap_or(OsStr::new("/nonexistent"))).join(".cache"),
    }
}

/// The copy's id: 64-bit FNV-1a over the AppImage file's size, modification time and inode,
/// as 16 hex digits. An AppImage replaced in place (an update) gets a new id; reading the
/// stat is all it costs, where hashing the binaries would read 100+ MB on every command.
pub fn copy_id(size: u64, mtime_secs: i64, mtime_nanos: i64, ino: u64) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut bytes = Vec::with_capacity(32);
    bytes.extend_from_slice(&size.to_le_bytes());
    bytes.extend_from_slice(&mtime_secs.to_le_bytes());
    bytes.extend_from_slice(&mtime_nanos.to_le_bytes());
    bytes.extend_from_slice(&ino.to_le_bytes());
    for b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// Whether a cache entry name is a copy id (16 lowercase hex digits).
pub fn is_copy_id(name: &str) -> bool {
    name.len() == 16
        && name
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `value` without the `:`-separated entries under `appdir` (the AppImage's `AppRun` points
/// library and data paths into the mount, which goes away with this process); `None` when
/// nothing is left. A value with no such entry is returned unchanged.
pub fn scrub_appdir(value: &str, appdir: &str) -> Option<String> {
    if appdir.is_empty() || !value.contains(appdir) {
        return Some(value.to_string());
    }
    let inside = |e: &str| e == appdir || e.starts_with(&format!("{appdir}/"));
    let kept: Vec<&str> = value.split(':').filter(|e| !inside(e)).collect();
    let joined = kept.join(":");
    (!joined.is_empty()).then_some(joined)
}

/// Where the CLI runs from: its folder and the sidecar folder (the same for a copy).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliSource {
    pub bin: PathBuf,
    pub resources: PathBuf,
}

impl CliSource {
    /// The layout Tauri gives a Linux app: the main binary and its sidecars in `<root>/usr/bin`,
    /// the resources in `<root>/usr/lib/<productName>`.
    pub fn beside(exe: &Path) -> Option<Self> {
        let bin = exe.parent()?.to_path_buf();
        let resources = bin.parent()?.join("lib").join("Nimbus");
        Some(Self { bin, resources })
    }

    fn files(&self) -> Vec<(PathBuf, &'static str)> {
        let from_bin = BIN_FILES.iter().map(|n| (self.bin.join(n), *n));
        let from_res = RESOURCE_FILES.iter().map(|n| (self.resources.join(n), *n));
        from_bin.chain(from_res).collect()
    }
}

#[cfg(target_os = "linux")]
#[path = "appimage_cli_linux.rs"]
mod linux;

/// Runs the CLI when the first argument is `--cli` (Linux); returns the exit code to use when
/// the CLI could not be started. `None`: not a CLI run, so start the app.
pub fn run_cli_if_requested() -> Option<i32> {
    let args: Vec<OsString> = std::env::args_os().collect();
    if !wants_cli(&args) {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        Some(linux::run(&args[2..]))
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

#[cfg(test)]
#[path = "appimage_cli_tests.rs"]
mod tests;
