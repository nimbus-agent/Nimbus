//! Where the gateway is: its socket path, its data directory, and from those the proof key file
//! (IPC secrets S2, design `2026-12-02-ipc-secret-channel-design.md` §5.2).
//!
//! Every function here is pure over an injected environment, so each OS's derivation is tested on
//! every OS. The socket path must be the exact string the gateway hashed into the key-file name
//! (`packages/gateway/src/ipc/proof/ipc-proof-crypto.ts` `proofKeyFileName`), so the bridge reads
//! the path the gateway recorded in `<dataDir>/gateway.json` before it falls back to deriving it
//! the way `packages/gateway/src/platform/paths.ts` does.
//!
//! An exported-but-empty variable counts as unset throughout (§5.5). Demo mode (`NIMBUS_DEMO`,
//! I41) is deliberately not handled: the desktop app has no demo mode and never runs a
//! demo-rooted gateway.

use interprocess::local_socket::Name;
#[cfg(not(target_os = "windows"))]
use interprocess::local_socket::{GenericFilePath, ToFsName};
#[cfg(target_os = "windows")]
use interprocess::local_socket::{GenericNamespaced, ToNsName};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const PIPE_PREFIX: &str = r"\\.\pipe\";
const SOCKET_FILE: &str = "nimbus-gateway.sock";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Os {
    Windows,
    Mac,
    Linux,
}

pub fn current_os() -> Os {
    if cfg!(target_os = "windows") {
        Os::Windows
    } else if cfg!(target_os = "macos") {
        Os::Mac
    } else {
        Os::Linux
    }
}

/// The gateway's endpoint as this bridge resolves it for one connection attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub socket_path: String,
    /// `None` when no data directory can be derived: the proof then fails as "key missing".
    pub key_path: Option<PathBuf>,
}

/// A variable's value, with an empty value treated as unset.
fn var(env: &dyn Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    env(name).filter(|v| !v.is_empty())
}

fn starts_with_pipe_prefix(s: &str) -> bool {
    s.len() >= PIPE_PREFIX.len()
        && s.is_char_boundary(PIPE_PREFIX.len())
        && s[..PIPE_PREFIX.len()].eq_ignore_ascii_case(PIPE_PREFIX)
}

/// `NIMBUS_GATEWAY_SOCKET`, else the bridge's older `NIMBUS_SOCKET`. On Windows a bare pipe name
/// (the old `NIMBUS_SOCKET=nimbus-gateway` form) becomes the full `\\.\pipe\<name>` path.
pub fn socket_override_for(os: Os, env: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    let v = var(env, "NIMBUS_GATEWAY_SOCKET").or_else(|| var(env, "NIMBUS_SOCKET"))?;
    if os == Os::Windows && !starts_with_pipe_prefix(&v) {
        return Some(format!("{PIPE_PREFIX}{v}"));
    }
    Some(v)
}

/// Node's `path.posix.normalize` for the shapes a directory variable takes: `//` collapses, `.`
/// drops, `..` pops, a trailing `/` goes, and the root stays `/`.
fn posix_normalize(p: &str) -> String {
    let absolute = p.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|l| *l != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            s => parts.push(s),
        }
    }
    let body = parts.join("/");
    match (absolute, body.is_empty()) {
        (true, _) => format!("/{body}"),
        (false, true) => ".".to_string(),
        (false, false) => body,
    }
}

/// Node's `path.posix.join(dir, name)`.
fn posix_join(dir: &str, name: &str) -> String {
    posix_normalize(&format!("{dir}/{name}"))
}

/// The gateway's data directory (`platform/paths.ts`).
pub fn data_dir(
    os: Os,
    env: &dyn Fn(&str) -> Option<String>,
    home: Option<&str>,
) -> Option<PathBuf> {
    let home = home.filter(|h| !h.is_empty());
    match os {
        Os::Windows => {
            let local = var(env, "LOCALAPPDATA")?;
            let local = local.trim_end_matches(['\\', '/']);
            Some(PathBuf::from(format!(r"{local}\Nimbus\data")))
        }
        Os::Mac => Some(PathBuf::from(posix_join(
            home?,
            "Library/Application Support/Nimbus",
        ))),
        Os::Linux => {
            let root = match var(env, "XDG_DATA_HOME") {
                Some(r) => r,
                None => posix_join(home?, ".local/share"),
            };
            Some(PathBuf::from(posix_join(&root, "nimbus")))
        }
    }
}

/// Node's `os.tmpdir()` on POSIX: `TMPDIR || TMP || TEMP || "/tmp"`.
pub fn node_tmpdir(env: &dyn Fn(&str) -> Option<String>) -> String {
    var(env, "TMPDIR")
        .or_else(|| var(env, "TMP"))
        .or_else(|| var(env, "TEMP"))
        .unwrap_or_else(|| "/tmp".to_string())
}

/// This process's effective uid (0 on Windows, which never uses it).
pub fn current_euid() -> u32 {
    #[cfg(unix)]
    {
        rustix::process::geteuid().as_raw()
    }
    #[cfg(not(unix))]
    {
        0
    }
}

/// IPC secrets S5: the private fallback folder, whatever `XDG_RUNTIME_DIR` / `TMPDIR` say —
/// `<tmp>/nimbus-<euid>` on Linux, `/tmp/nimbus-<euid>` on macOS (`platform/socket-dir.ts`).
pub fn fallback_dir_path(os: Os, euid: u32, tmp: &str) -> String {
    match os {
        Os::Mac => format!("/tmp/nimbus-{euid}"),
        _ => posix_join(tmp, &format!("nimbus-{euid}")),
    }
}

/// The folder the gateway's socket lives in by default (POSIX): `XDG_RUNTIME_DIR` (Linux) or
/// `TMPDIR` (macOS) when non-empty, else the private fallback folder.
pub fn default_socket_dir(os: Os, env: &dyn Fn(&str) -> Option<String>, euid: u32) -> String {
    let chosen = if os == Os::Mac {
        var(env, "TMPDIR")
    } else {
        var(env, "XDG_RUNTIME_DIR")
    };
    chosen.unwrap_or_else(|| fallback_dir_path(os, euid, &node_tmpdir(env)))
}

/// The socket path the gateway binds when nothing overrides it (`platform/paths.ts`).
pub fn default_socket_path(os: Os, env: &dyn Fn(&str) -> Option<String>, euid: u32) -> String {
    match os {
        Os::Windows => format!("{PIPE_PREFIX}nimbus-gateway"),
        _ => posix_join(&default_socket_dir(os, env, euid), SOCKET_FILE),
    }
}

/// The fallback folder when `socket_path` sits directly in it, else `None`; never on Windows. A
/// relative path is resolved against the working directory, as the dial resolves it; `.` and `..`
/// are normalised. On macOS `/private/tmp` is `/tmp` and the comparison ignores case.
pub fn private_socket_dir_for(socket_path: &str, os: Os, euid: u32, tmp: &str) -> Option<String> {
    if os == Os::Windows {
        return None;
    }
    let absolute = if socket_path.starts_with('/') {
        socket_path.to_string()
    } else {
        let cwd = std::env::current_dir().ok()?;
        format!("{}/{socket_path}", cwd.to_string_lossy())
    };
    let normalized = posix_normalize(&absolute);
    let dir = match normalized.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(i) => normalized[..i].to_string(),
    };
    let fallback = fallback_dir_path(os, euid, tmp);
    let hit = if os == Os::Mac {
        let (d, f) = (dir.to_lowercase(), fallback.to_lowercase());
        d == f || d == format!("/private{f}")
    } else {
        dir == fallback
    };
    hit.then_some(dir)
}

/// `None` when `dir` is a private folder owned by `euid`, else why not. Checked in a fixed order
/// (every copy agrees): a symbolic link, not a directory, owner, mode; `missing` when absent.
#[cfg(unix)]
pub fn check_private_socket_dir(dir: &Path, euid: u32) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let meta = match std::fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some("missing".to_string()),
        Err(e) => return Some(format!("unreadable: {}", e.kind())),
    };
    if meta.file_type().is_symlink() {
        return Some("a symbolic link".to_string());
    }
    if !meta.is_dir() {
        return Some("not a directory".to_string());
    }
    if meta.uid() != euid {
        return Some(format!("owned by uid {}", meta.uid()));
    }
    let mode = meta.mode() & 0o777;
    (mode != 0o700).then(|| format!("mode {mode:03o}"))
}

/// The refusal to dial `socket_path`, when it sits in the fallback folder and that folder exists
/// but is not private. A missing folder is not refused: the dial then fails like any gateway that
/// is not running.
pub fn socket_folder_refusal(socket_path: &str, os: Os, euid: u32, tmp: &str) -> Option<String> {
    let dir = private_socket_dir_for(socket_path, os, euid, tmp)?;
    #[cfg(unix)]
    {
        let reason = check_private_socket_dir(Path::new(&dir), euid)?;
        if reason == "missing" {
            return None;
        }
        Some(format!(
            "Refusing to connect to {socket_path}: {dir} is not a private folder owned by you ({reason}). \
             Another user may have created it. Set XDG_RUNTIME_DIR (Linux) or TMPDIR (macOS) to a \
             private folder, or remove {dir}, and start Nimbus again."
        ))
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        None
    }
}

/// The socket path a running gateway recorded in `<dataDir>/gateway.json`, if it is readable and
/// holds a non-empty `socketPath` string.
pub fn state_file_socket(data_dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(data_dir.join("gateway.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    v.get("socketPath")
        .and_then(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// `ipc-proof-<first 16 hex of SHA-256(socket path)>.key`, the path lower-cased on Windows —
/// byte-for-byte the gateway's `proofKeyFileName`.
pub fn proof_key_file_name(socket_path: &str, os: Os) -> String {
    let normalized = if os == Os::Windows {
        socket_path.to_lowercase()
    } else {
        socket_path.to_string()
    };
    let digest = Sha256::digest(normalized.as_bytes());
    let hex = hex::encode(digest);
    format!("ipc-proof-{}.key", &hex[..16])
}

/// Where the gateway is for this connection attempt: an override, else what the gateway recorded,
/// else the default derivation; and the proof key file beside its data.
pub fn resolve_endpoint(
    os: Os,
    env: &dyn Fn(&str) -> Option<String>,
    home: Option<&str>,
    euid: u32,
) -> Endpoint {
    let dir = data_dir(os, env, home);
    let socket_path = socket_override_for(os, env)
        .or_else(|| dir.as_deref().and_then(state_file_socket))
        .unwrap_or_else(|| default_socket_path(os, env, euid));
    let key_path = dir.map(|d| d.join(proof_key_file_name(&socket_path, os)));
    Endpoint {
        socket_path,
        key_path,
    }
}

/// The `interprocess` name to dial. Windows: the pipe name without its `\\.\pipe\` prefix, as a
/// namespaced name (which adds the prefix back). POSIX: the socket file path. An unusable name is
/// an error, never a panic.
pub fn connect_name(socket_path: &str) -> std::io::Result<Name<'_>> {
    if socket_path.contains('\0') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "socket path contains NUL",
        ));
    }
    #[cfg(target_os = "windows")]
    {
        let bare = if starts_with_pipe_prefix(socket_path) {
            &socket_path[PIPE_PREFIX.len()..]
        } else {
            socket_path
        };
        bare.to_ns_name::<GenericNamespaced>()
    }
    #[cfg(not(target_os = "windows"))]
    {
        socket_path.to_fs_name::<GenericFilePath>()
    }
}

/// Dials the gateway, refusing first when the socket sits in an unsafe fallback folder (S5) — the
/// refusal is an `io::ErrorKind::PermissionDenied` error carrying the message with the fix.
pub async fn dial(socket_path: &str) -> std::io::Result<interprocess::local_socket::tokio::Stream> {
    use interprocess::local_socket::tokio::{prelude::*, Stream};
    let env = |k: &str| std::env::var(k).ok();
    let tmp = node_tmpdir(&env);
    if let Some(msg) = socket_folder_refusal(socket_path, current_os(), current_euid(), &tmp) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            msg,
        ));
    }
    Stream::connect(connect_name(socket_path)?).await
}

/// Logs a refused dial once per distinct message, not on every reconnect tick. True when logged.
pub fn log_refusal_once(err: &std::io::Error, last: &mut Option<String>) -> bool {
    if err.kind() != std::io::ErrorKind::PermissionDenied {
        return false;
    }
    let msg = err.to_string();
    if last.as_deref() == Some(msg.as_str()) {
        return false;
    }
    log::error!("{msg}");
    *last = Some(msg);
    true
}

#[cfg(test)]
#[path = "gateway_endpoint_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "gateway_endpoint_socket_dir_tests.rs"]
mod socket_dir_tests;
