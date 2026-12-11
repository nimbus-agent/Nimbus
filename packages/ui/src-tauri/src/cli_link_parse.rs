//! The parsers behind `cli_link`'s facts: versions (`pkgutil`, `nimbus --version`), an
//! `Info.plist`, `ps` output, and the log timestamp. Pure; re-exported by `cli_link`.

use std::cmp::Ordering;
use std::path::PathBuf;

use crate::supervisor::compare_versions;

/// Whether `v` is comparable by `supervisor::compare_versions` (`major.minor.patch`, suffixes
/// ignored). The app version handed to `plan_cli_link` must pass this, or no refusal and no
/// newer-app check can ever fire.
pub fn version_parses(v: &str) -> bool {
    compare_versions(v, v).is_some()
}

/// The newer of two versions by `major.minor.patch`; an unparsable value is ignored, and a tie
/// keeps `a`.
pub fn newest_version(a: Option<&str>, b: Option<&str>) -> Option<String> {
    let a = a.filter(|v| version_parses(v));
    let b = b.filter(|v| version_parses(v));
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

/// The `pid` a gateway recorded in `gateway.json` (the CLI's `readGatewayState` shape): a
/// positive integer that fits a pid, else `None`.
pub fn state_file_pid(text: &str) -> Option<u32> {
    let v: serde_json::Value = serde_json::from_str(text).ok()?;
    let pid = v.get("pid")?.as_u64()?;
    u32::try_from(pid).ok().filter(|p| *p > 0)
}

fn is_ident_chars(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

/// The last non-empty line of `nimbus --version`, when it is `N.N.N` with an optional
/// `-<[0-9A-Za-z.-]+>` pre-release and an optional `+<[0-9A-Za-z.-]+>` build suffix. The build
/// suffix is dropped from the result (`12.3.0+b7` gives `12.3.0`).
pub fn parse_cli_version(stdout: &str) -> Option<String> {
    let line = stdout.lines().map(str::trim).rfind(|l| !l.is_empty())?;
    let (version, build) = match line.split_once('+') {
        Some((version, build)) => (version, Some(build)),
        None => (line, None),
    };
    let (core, pre) = match version.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (version, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    let core_ok = parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    let ok = core_ok && pre.is_none_or(is_ident_chars) && build.is_none_or(is_ident_chars);
    ok.then(|| version.to_string())
}

/// The `<string>` value after `<key>{key}</key>` in an XML plist, allowing any whitespace
/// between them. A binary plist (`bplist00`) gives `None`; Tauri writes XML.
fn plist_string(xml: &str, key: &str) -> Option<String> {
    if xml.starts_with("bplist00") {
        return None;
    }
    let tag = format!("<key>{key}</key>");
    let after = &xml[xml.find(&tag)? + tag.len()..];
    let value = after.trim_start().strip_prefix("<string>")?;
    let value = value[..value.find("</string>")?].trim();
    (!value.is_empty()).then(|| value.to_string())
}

/// `CFBundleShortVersionString` from an XML `Info.plist`.
pub fn plist_short_version(xml: &str) -> Option<String> {
    plist_string(xml, "CFBundleShortVersionString")
}

/// `CFBundleIdentifier` from an XML `Info.plist`.
pub fn plist_bundle_identifier(xml: &str) -> Option<String> {
    plist_string(xml, "CFBundleIdentifier")
}

/// What the caller read from a link's bundle (`<bundle>/Contents/Info.plist`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BundleInfo {
    pub identifier: Option<String>,
    pub version: Option<String>,
}

impl BundleInfo {
    pub fn from_plist(xml: &str) -> Self {
        Self {
            identifier: plist_bundle_identifier(xml),
            version: plist_short_version(xml),
        }
    }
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
