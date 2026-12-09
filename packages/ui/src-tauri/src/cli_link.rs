//! Phase 9 slice 3d: how the macOS desktop app takes over `<HOME>/.local/bin` on first launch.
//!
//! The decisions here are pure: where the app runs from (R-LOCATION), what each
//! `~/.local/bin` entry is (R-IDENTIFY), and the resulting [`LinkPlan`]. The parsers
//! (`cli_link_parse.rs`) and the PATH rule (`cli_link_rc.rs`) are re-exported from here. The
//! two I/O helpers, [`probe_link_target`] and [`followed_is_file`], are the only way the
//! first-launch step observes an entry, so the link resolution is written once.

use std::cmp::Ordering;
use std::path::{Component, Path, PathBuf};

use crate::supervisor::compare_versions;

#[path = "cli_link_parse.rs"]
mod parse;
pub use parse::*;

#[path = "cli_link_rc.rs"]
mod rc;
pub use rc::*;

/// The `.pkg` receipt id of the headless install.
pub const PKG_RECEIPT_ID: &str = "dev.nimbus.headless";
/// The desktop app's `CFBundleIdentifier` (`tauri.conf.json` `identifier`). A link is ours only
/// into a bundle with this identifier (M4).
pub const APP_BUNDLE_ID: &str = "dev.nimbus.desktop";
/// The two `~/.local/bin` entries, gateway first (R-CLEANUP: links are written in this order).
pub const LINK_NAMES: [&str; 2] = ["nimbus-gateway", "nimbus"];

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

/// The other link name: `nimbus` ↔ `nimbus-gateway`.
pub fn sibling_name(name: &str) -> Option<&'static str> {
    match name {
        "nimbus" => Some(LINK_NAMES[0]),
        "nimbus-gateway" => Some(LINK_NAMES[1]),
        _ => None,
    }
}

/// Whether `path`, FOLLOWED (as the OS would on exec), is a regular file:
/// `std::fs::metadata(path).is_file()`. False when missing or dangling.
pub fn followed_is_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file())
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
    /// [`followed_is_file`] of the entry.
    pub is_file: bool,
    /// At most the first 512 bytes of a regular file.
    pub head: Vec<u8>,
    /// [`followed_is_file`] of the [`sibling_name`] entry: the other name, FOLLOWED, is a
    /// regular file. A sibling that is already our link to an existing bundle file counts (I2:
    /// a crash between the two renames).
    pub sibling_is_file: bool,
}

/// What an entry is (R-IDENTIFY).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EntryKind {
    Absent,
    /// A symlink into `<bundle>/Contents/MacOS/<name>` of a bundle with [`APP_BUNDLE_ID`] (or a
    /// dangling one, whose bundle cannot be read); `version` is that bundle's
    /// `CFBundleShortVersionString`.
    Link {
        bundle: PathBuf,
        dangling: bool,
        version: Option<String>,
    },
    PkgWrapper,
    ScriptBinary,
    Foreign,
}

/// Classifies `<HOME>/.local/bin/<name>`. `bundle` is what the caller read from the link's
/// bundle's `Contents/Info.plist` (review I8, M4); it is ignored for anything but a link.
///
/// A live link is ours only when `bundle.identifier` is [`APP_BUNDLE_ID`]; another product's
/// `.app`, or a bundle whose plist cannot be read, is `Foreign`. A dangling link into
/// `*.app/Contents/MacOS/<name>` is a re-pointable `Link`: nothing is left to identify.
pub fn classify_entry(
    name: &str,
    probe: Option<&EntryProbe>,
    bundle: Option<&BundleInfo>,
) -> EntryKind {
    let Some(probe) = probe else {
        return EntryKind::Absent;
    };
    if probe.is_symlink {
        return probe
            .link
            .as_ref()
            .and_then(|l| classify_link(name, l, bundle))
            .unwrap_or(EntryKind::Foreign);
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

fn classify_link(name: &str, link: &LinkTarget, info: Option<&BundleInfo>) -> Option<EntryKind> {
    if link.path.file_name()? != name {
        return None;
    }
    let bundle = bundle_of_exe(&link.path)?;
    if link.dangling {
        return Some(EntryKind::Link {
            bundle,
            dangling: true,
            version: None,
        });
    }
    let info = info?;
    (info.identifier.as_deref() == Some(APP_BUNDLE_ID)).then(|| EntryKind::Link {
        bundle,
        dangling: false,
        version: info.version.clone(),
    })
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
    /// Must satisfy [`version_parses`], or no newer-app or refusal check can fire.
    pub app_version: String,
    pub receipt_version: Option<String>,
    pub headless_cli_version: Option<String>,
    /// `<HOME>/.local/nimbus/bin/nimbus` exists (any kind). M5: only then, or beside a
    /// `PkgWrapper`, does the receipt's version count toward a refusal.
    pub pkg_payload_present: bool,
    /// Each [`rc_targets`] entry, in order, with whether that file already [`has_marker`].
    pub rc_markers: Vec<(&'static str, bool)>,
}

/// Removal of what a headless install leaves behind (R-CLEANUP), run after the links. Only
/// files attributable to Nimbus are ever removed.
#[derive(Debug, PartialEq, Eq, Clone, Default)]
pub struct Cleanup {
    /// `~/.local/nimbus/…` and `~/.local/bin/uninstall-nimbus`: the `.pkg`'s own paths, removed
    /// beside a `PkgWrapper`, a receipt, or the payload itself.
    pub remove_pkg_payload: bool,
    /// `~/.local/bin/{vec0,libsqlite3}.dylib`, removed only while a `ScriptBinary` entry
    /// attributes them to install.sh. Bound: after a crash past both renames no `ScriptBinary`
    /// is left, so those two files stay in `~/.local/bin` for good (harmless; nothing loads them
    /// from there once the links point into the bundle).
    pub remove_script_extras: bool,
    pub forget_receipt: bool,
}

/// The side effects of a link event, in `execute`'s order: stop, PATH, links, cleanup.
#[derive(Debug, PartialEq, Eq, Clone)]
pub struct LinkSteps {
    pub stop_headless: bool,
    pub cleanup: Cleanup,
    /// The rc files that lack the marker and receive the block; empty means skip.
    pub path_targets: Vec<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkPlan {
    NotInstalled(Location),
    /// The links are this bundle's; the leftovers of an interrupted run are still cleaned (M2),
    /// and an rc target that still lacks the PATH block (an append that failed on the link
    /// launch) is written again.
    UpToDate {
        cleanup: Cleanup,
        path_targets: Vec<&'static str>,
    },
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
    let any = |kind: &EntryKind| entries.iter().any(|(_, e)| *e == kind);
    let pkg = any(&EntryKind::PkgWrapper);
    let script = any(&EntryKind::ScriptBinary);
    let receipt = f.receipt_version.is_some();
    let cleanup = Cleanup {
        remove_pkg_payload: pkg || receipt || f.pkg_payload_present,
        remove_script_extras: script,
        forget_receipt: receipt,
    };
    let path_targets: Vec<&'static str> = f
        .rc_markers
        .iter()
        .filter(|(_, marked)| !marked)
        .map(|(name, _)| *name)
        .collect();
    if entries
        .iter()
        .all(|(_, e)| live_link(e).is_some_and(|(b, _)| *b == f.current_bundle))
    {
        return LinkPlan::UpToDate {
            cleanup,
            path_targets,
        };
    }
    if let Some((bundle, version)) = newest_other_app(&entries, f) {
        return LinkPlan::LeaveNewerApp {
            bundle: bundle.clone(),
            version: version.to_string(),
        };
    }
    // M5: a receipt with nothing of the .pkg behind it is stale; it is forgotten, not obeyed.
    let receipt_counts = pkg || f.pkg_payload_present;
    let installed = newest_version(
        f.receipt_version.as_deref().filter(|_| receipt_counts),
        f.headless_cli_version.as_deref(),
    );
    if let Some(installed) = installed {
        if compare_versions(&installed, &f.app_version) == Some(Ordering::Greater) {
            return LinkPlan::Refuse { installed };
        }
    }
    LinkPlan::Link(LinkSteps {
        stop_headless: pkg || script || receipt || f.pkg_payload_present,
        cleanup,
        path_targets,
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

#[cfg(test)]
#[path = "cli_link_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "cli_link_plan_tests.rs"]
mod plan_tests;

#[cfg(test)]
#[path = "cli_link_parse_tests.rs"]
mod parse_tests;

#[cfg(test)]
#[path = "cli_link_test_util.rs"]
pub(crate) mod test_util;
