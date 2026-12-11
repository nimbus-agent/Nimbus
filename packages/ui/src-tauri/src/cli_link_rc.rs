//! The PATH block and the rc-file rule (R-PATH). Defined once here; Task 5's test holds
//! `install.sh` and the `.pkg` postinstall to the same text and rule. Re-exported by `cli_link`.

use std::path::Path;

/// The PATH block's first line, byte for byte the one `install.sh` and the `.pkg` write.
pub const PATH_BEGIN: &str = "# >>> nimbus PATH >>>";
/// The PATH block's last line.
pub const PATH_END: &str = "# <<< nimbus PATH <<<";
/// The rc files that receive the PATH block when they exist, in this order.
pub const RC_CANDIDATES: [&str; 3] = [".zshrc", ".bash_profile", ".bashrc"];
/// The rc file used when no candidate applies.
pub const RC_FALLBACK: &str = ".profile";

/// `install.sh`'s three PATH lines with `local_bin` expanded (no trailing newline).
pub fn path_block(local_bin: &Path) -> String {
    format!(
        "{PATH_BEGIN}\nexport PATH=\"{}:$PATH\"\n{PATH_END}",
        local_bin.display()
    )
}

/// Whether `text` has [`PATH_BEGIN`] as a whole line: the line equals it exactly, with at most
/// one trailing `\r` (a CRLF file). No leading or other trailing whitespace is allowed. This is
/// THE marker rule: every writer (this app, `install.sh`, the `.pkg` postinstall) skips an rc
/// file for which it holds, and the shell writers must match it (`grep -qx` on the line with
/// one optional CR).
pub fn has_marker(text: &str) -> bool {
    text.split('\n')
        .any(|l| l.strip_suffix('\r').unwrap_or(l) == PATH_BEGIN)
}

/// The rc files that receive the PATH block (review I5). `existing` names the
/// [`RC_CANDIDATES`] present in HOME. When `$SHELL` is unset (or empty) or ends in `/zsh`,
/// `.zshrc` is always first (the writer creates it if missing). An empty result becomes
/// [`RC_FALLBACK`]. Each target is then written only if it lacks the marker ([`has_marker`]).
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
