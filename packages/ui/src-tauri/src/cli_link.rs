//! Phase 9 slice 3d: how the macOS desktop app takes over `<HOME>/.local/bin` on first launch.
//!
//! The decisions here are pure: where the app runs from (R-LOCATION), what each
//! `~/.local/bin` entry is (R-IDENTIFY), and the resulting [`LinkPlan`]. The parsers read the
//! output of `pkgutil`, `nimbus --version`, `ps` and an `Info.plist`. The one I/O helper,
//! [`probe_link_target`], is shared by [`classify_entry`]'s callers so the link resolution is
//! written once. The side effects live in the first-launch step that consumes this module.

use std::cmp::Ordering;
use std::path::{Component, Path, PathBuf};

use crate::supervisor::compare_versions;

/// The `.pkg` receipt id of the headless install.
pub const PKG_RECEIPT_ID: &str = "dev.nimbus.headless";
/// The two `~/.local/bin` entries, gateway first (R-CLEANUP: links are written in this order).
pub const LINK_NAMES: [&str; 2] = ["nimbus-gateway", "nimbus"];
/// The PATH block's first line, byte for byte the one `install.sh` and the `.pkg` write.
pub const PATH_BEGIN: &str = "# >>> nimbus PATH >>>";
/// The PATH block's last line.
pub const PATH_END: &str = "# <<< nimbus PATH <<<";
/// The rc files that receive the PATH block when they exist, in this order (R-PATH).
pub const RC_CANDIDATES: [&str; 3] = [".zshrc", ".bash_profile", ".bashrc"];
/// The rc files searched for [`PATH_BEGIN`]; a marker in any of them means no block is written.
pub const RC_MARKER_FILES: [&str; 5] = [
    ".zshrc",
    ".zprofile",
    ".bash_profile",
    ".bashrc",
    ".profile",
];
/// The rc file used when no candidate applies.
pub const RC_FALLBACK: &str = ".profile";

/// The text a `.pkg` wrapper always contains (see `scripts/package-macos-installer.sh`).
const PKG_WRAPPER_CHANNEL: &str = "export NIMBUS_DISTRIBUTION_CHANNEL=pkg";
/// Mach-O magics: 64-bit, 32-bit (little-endian on disk) and fat.
const MACHO_MAGICS: [[u8; 4]; 3] = [
    [0xcf, 0xfa, 0xed, 0xfe],
    [0xce, 0xfa, 0xed, 0xfe],
    [0xca, 0xfe, 0xba, 0xbe],
];

/// Where the running app bundle is (R-LOCATION).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Location {
    Installed,
    DiskImage,
    Translocated,
    Elsewhere,
    NotABundle,
}

impl Location {
    /// The word used in `cli-link: not installed (<word>): <bundle>`.
    pub fn log_name(self) -> &'static str {
        match self {
            Location::Installed => "installed",
            Location::DiskImage => "disk-image",
            Location::Translocated => "translocated",
            Location::Elsewhere => "elsewhere",
            Location::NotABundle => "not-a-bundle",
        }
    }
}

/// The `X.app` that contains `X.app/Contents/MacOS/<file>`; `None` for any other layout.
pub fn bundle_of_exe(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    bundle_of_macos_dir(macos)
}

fn bundle_of_macos_dir(macos: &Path) -> Option<PathBuf> {
    if macos.file_name()? != "MacOS" {
        return None;
    }
    let contents = macos.parent()?;
    if contents.file_name()? != "Contents" {
        return None;
    }
    let bundle = contents.parent()?;
    let name = bundle.file_name()?.to_str()?;
    (name.len() > ".app".len() && name.ends_with(".app")).then(|| bundle.to_path_buf())
}

/// Classifies the (canonical) bundle path. The allowlist is `/Applications/…` and
/// `<HOME>/Applications/…`, matched by whole path components.
pub fn install_location(bundle: Option<&Path>, home: &Path) -> Location {
    let Some(bundle) = bundle else {
        return Location::NotABundle;
    };
    if bundle.starts_with("/Applications") || bundle.starts_with(home.join("Applications")) {
        Location::Installed
    } else if bundle.starts_with("/Volumes") {
        Location::DiskImage
    } else if bundle
        .components()
        .any(|c| c == Component::Normal("AppTranslocation".as_ref()))
    {
        Location::Translocated
    } else {
        Location::Elsewhere
    }
}

/// A symlink's target as the OS would follow it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkTarget {
    /// Absolute: a relative target is resolved against the link's own directory, and the
    /// result is canonicalized when it exists.
    pub path: PathBuf,
    /// `std::fs::metadata(<link>)` failed, i.e. following the link reaches nothing.
    pub dangling: bool,
}

/// The one probe of a `~/.local/bin` entry's link target (review I7). `None` when `entry` is
/// not a symlink (or is missing, or cannot be read).
pub fn probe_link_target(entry: &Path) -> Option<LinkTarget> {
    let raw = std::fs::read_link(entry).ok()?;
    let resolved = if raw.is_absolute() {
        raw
    } else {
        entry.parent().unwrap_or_else(|| Path::new("")).join(raw)
    };
    let dangling = std::fs::metadata(entry).is_err();
    let path = if dangling {
        resolved
    } else {
        std::fs::canonicalize(&resolved).unwrap_or(resolved)
    };
    Some(LinkTarget { path, dangling })
}

/// What the caller observed at `<HOME>/.local/bin/<name>`, without executing anything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntryProbe {
    /// `symlink_metadata` says it is a symlink.
    pub is_symlink: bool,
    /// [`probe_link_target`] of the entry (`None` for a non-link).
    pub link: Option<LinkTarget>,
    /// The entry (followed) is a regular file.
    pub is_file: bool,
    /// At most the first 512 bytes of a regular file.
    pub head: Vec<u8>,
    /// The other link name's entry is a regular file.
    pub sibling_is_file: bool,
}

/// What an entry is (R-IDENTIFY).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EntryKind {
    Absent,
    /// A symlink into `<bundle>/Contents/MacOS/<name>`; `version` is that bundle's
    /// `CFBundleShortVersionString` as the caller read it.
    Link {
        bundle: PathBuf,
        dangling: bool,
        version: Option<String>,
    },
    PkgWrapper,
    ScriptBinary,
    Foreign,
}

/// Classifies `<HOME>/.local/bin/<name>`. `bundle_version` is what the caller read from the
/// link's bundle (review I8); it is ignored for anything but a link.
pub fn classify_entry(
    name: &str,
    probe: Option<&EntryProbe>,
    bundle_version: Option<&str>,
) -> EntryKind {
    let Some(probe) = probe else {
        return EntryKind::Absent;
    };
    if probe.is_symlink {
        return match probe.link.as_ref().and_then(|l| link_bundle(name, l)) {
            Some((bundle, dangling)) => EntryKind::Link {
                bundle,
                dangling,
                version: bundle_version.map(str::to_string),
            },
            None => EntryKind::Foreign,
        };
    }
    if !probe.is_file {
        return EntryKind::Foreign;
    }
    if is_pkg_wrapper(name, &probe.head) {
        EntryKind::PkgWrapper
    } else if probe.sibling_is_file && MACHO_MAGICS.iter().any(|m| probe.head.starts_with(m)) {
        EntryKind::ScriptBinary
    } else {
        EntryKind::Foreign
    }
}

fn link_bundle(name: &str, link: &LinkTarget) -> Option<(PathBuf, bool)> {
    if link.path.file_name()? != name {
        return None;
    }
    bundle_of_exe(&link.path).map(|b| (b, link.dangling))
}

fn is_pkg_wrapper(name: &str, head: &[u8]) -> bool {
    let text = String::from_utf8_lossy(head);
    let exec_target = format!(".local/nimbus/bin/{name}\"");
    text.contains(PKG_WRAPPER_CHANNEL) && text.contains(&exec_target)
}

/// Everything [`plan_cli_link`] decides from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkFacts {
    pub location: Location,
    pub nimbus: EntryKind,
    pub gateway: EntryKind,
    pub current_bundle: PathBuf,
    pub app_version: String,
    pub receipt_version: Option<String>,
    pub headless_cli_version: Option<String>,
    pub rc_has_marker: bool,
}

/// The side effects of a link event, run in this field order by the caller.
#[derive(Debug, PartialEq, Eq, Clone)]
pub struct LinkSteps {
    pub stop_headless: bool,
    pub remove_pkg_payload: bool,
    pub remove_script_extras: bool,
    pub forget_receipt: bool,
    pub write_path_block: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkPlan {
    NotInstalled(Location),
    UpToDate,
    /// Names the foreign entry (`nimbus` or `nimbus-gateway`).
    LeaveForeign(&'static str),
    LeaveNewerApp {
        bundle: PathBuf,
        version: String,
    },
    Refuse {
        installed: String,
    },
    Link(LinkSteps),
}

/// The rules, in order: location, foreign, up to date, newer app, newer headless, link.
pub fn plan_cli_link(f: &LinkFacts) -> LinkPlan {
    if f.location != Location::Installed {
        return LinkPlan::NotInstalled(f.location);
    }
    let entries = [(LINK_NAMES[0], &f.gateway), (LINK_NAMES[1], &f.nimbus)];
    if let Some((name, _)) = entries.iter().find(|(_, e)| **e == EntryKind::Foreign) {
        return LinkPlan::LeaveForeign(name);
    }
    if entries
        .iter()
        .all(|(_, e)| live_link(e).is_some_and(|(b, _)| *b == f.current_bundle))
    {
        return LinkPlan::UpToDate;
    }
    if let Some((bundle, version)) = newest_other_app(&entries, f) {
        return LinkPlan::LeaveNewerApp {
            bundle: bundle.clone(),
            version: version.to_string(),
        };
    }
    let installed = newest_version(
        f.receipt_version.as_deref(),
        f.headless_cli_version.as_deref(),
    );
    if let Some(installed) = installed {
        if compare_versions(&installed, &f.app_version) == Some(Ordering::Greater) {
            return LinkPlan::Refuse { installed };
        }
    }
    let any = |kind: &EntryKind| entries.iter().any(|(_, e)| *e == kind);
    let receipt = f.receipt_version.is_some();
    let pkg = any(&EntryKind::PkgWrapper);
    let script = any(&EntryKind::ScriptBinary);
    LinkPlan::Link(LinkSteps {
        stop_headless: pkg || script || receipt,
        remove_pkg_payload: pkg || receipt,
        remove_script_extras: script,
        forget_receipt: receipt,
        write_path_block: !f.rc_has_marker,
    })
}

/// A non-dangling link's bundle and version.
fn live_link(e: &EntryKind) -> Option<(&PathBuf, Option<&str>)> {
    match e {
        EntryKind::Link {
            bundle,
            dangling: false,
            version,
        } => Some((bundle, version.as_deref())),
        _ => None,
    }
}

/// The newest bundle, other than this app's, that a live link points into and whose version is
/// newer than this app (R-NEWER-APP).
fn newest_other_app<'a>(
    entries: &[(&str, &'a EntryKind)],
    f: &LinkFacts,
) -> Option<(&'a PathBuf, &'a str)> {
    let mut best: Option<(&PathBuf, &str)> = None;
    for (bundle, version) in entries.iter().filter_map(|(_, e)| live_link(e)) {
        let Some(version) = version else { continue };
        if *bundle == f.current_bundle
            || compare_versions(version, &f.app_version) != Some(Ordering::Greater)
        {
            continue;
        }
        if best.is_none_or(|(_, v)| compare_versions(version, v) == Some(Ordering::Greater)) {
            best = Some((bundle, version));
        }
    }
    best
}

fn parses(v: &str) -> bool {
    compare_versions(v, v).is_some()
}

/// The newer of two versions by `major.minor.patch`; an unparsable value is ignored.
pub fn newest_version(a: Option<&str>, b: Option<&str>) -> Option<String> {
    let a = a.filter(|v| parses(v));
    let b = b.filter(|v| parses(v));
    match (a, b) {
        (Some(a), Some(b)) if compare_versions(b, a) == Some(Ordering::Greater) => {
            Some(b.to_string())
        }
        (Some(a), _) => Some(a.to_string()),
        (None, b) => b.map(str::to_string),
    }
}

/// The refusal text (R-REFUSE), byte for byte the 3b template with "app".
pub fn refusal_message(installed: &str, app_version: &str) -> String {
    format!(
        "A newer Nimbus ({installed}) is installed. This app is {app_version}; install Nimbus {installed} or newer instead."
    )
}

/// The `version: ` line of `pkgutil --pkg-info`.
pub fn parse_pkg_info_version(stdout: &str) -> Option<String> {
    stdout
        .lines()
        .find_map(|l| l.trim_end().strip_prefix("version: "))
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

/// The last non-empty line of `nimbus --version`, when it is `N.N.N` with an optional
/// `-<[0-9A-Za-z.-]+>` suffix.
pub fn parse_cli_version(stdout: &str) -> Option<String> {
    let line = stdout.lines().map(str::trim).rfind(|l| !l.is_empty())?;
    let (core, suffix) = match line.split_once('-') {
        Some((core, suffix)) => (core, Some(suffix)),
        None => (line, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    let core_ok = parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    let suffix_ok = suffix.is_none_or(|s| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    });
    (core_ok && suffix_ok).then(|| line.to_string())
}

/// `CFBundleShortVersionString` from an XML `Info.plist`. A binary plist gives `None`.
pub fn plist_short_version(xml: &str) -> Option<String> {
    if xml.starts_with("bplist00") {
        return None;
    }
    const KEY: &str = "<key>CFBundleShortVersionString</key>";
    let after = &xml[xml.find(KEY)? + KEY.len()..];
    let value = after.trim_start().strip_prefix("<string>")?;
    let value = value[..value.find("</string>")?].trim();
    (!value.is_empty()).then(|| value.to_string())
}

/// `YYYY-MM-DDTHH:MM:SSZ` for seconds since the Unix epoch (days-to-civil, Howard Hinnant).
pub fn utc_timestamp(secs_since_epoch: u64) -> String {
    let days = secs_since_epoch / 86_400;
    let rem = secs_since_epoch % 86_400;
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn civil_from_days(days: u64) -> (u64, u64, u64) {
    // Shifted so the era starts on 0000-03-01; `days` is never before 1970, so no negatives.
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + u64::from(m <= 2);
    (y, m, d)
}

/// The pids in `ps -axww -o pid=,comm=` output whose `comm` is exactly one of `exes`.
pub fn gateway_pids(ps_stdout: &str, exes: &[PathBuf]) -> Vec<(u32, PathBuf)> {
    ps_stdout
        .lines()
        .filter_map(|line| {
            let (pid, comm) = line.trim_start().split_once(' ')?;
            let pid: u32 = pid.parse().ok()?;
            let comm = comm.trim_start().trim_end_matches(['\r', '\n']);
            let exe = exes.iter().find(|e| e.as_os_str() == comm)?;
            Some((pid, exe.clone()))
        })
        .collect()
}

/// `install.sh`'s three PATH lines with `local_bin` expanded (no trailing newline).
pub fn path_block(local_bin: &Path) -> String {
    format!(
        "{PATH_BEGIN}\nexport PATH=\"{}:$PATH\"\n{PATH_END}",
        local_bin.display()
    )
}

/// Whether `text` has [`PATH_BEGIN`] as a whole line.
pub fn has_marker(text: &str) -> bool {
    text.lines().any(|l| l.trim_end_matches('\r') == PATH_BEGIN)
}

/// The rc files that receive the PATH block (R-PATH, review I5). `existing` names the
/// [`RC_CANDIDATES`] present in HOME. When `$SHELL` is unset (or empty) or ends in `/zsh`,
/// `.zshrc` is always first (the caller creates it if missing). An empty result becomes
/// [`RC_FALLBACK`]. The caller skips any target that already holds the marker.
pub fn rc_targets(existing: &[&str], shell: Option<&str>) -> Vec<&'static str> {
    let zsh = shell.is_none_or(|s| s.is_empty() || s.ends_with("/zsh"));
    let mut out: Vec<&'static str> = Vec::new();
    if zsh {
        out.push(RC_CANDIDATES[0]);
    }
    for name in RC_CANDIDATES {
        if existing.contains(&name) && !out.contains(&name) {
            out.push(name);
        }
    }
    if out.is_empty() {
        out.push(RC_FALLBACK);
    }
    out
}

#[cfg(test)]
#[path = "cli_link_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "cli_link_plan_tests.rs"]
mod plan_tests;
