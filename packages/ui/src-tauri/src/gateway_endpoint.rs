//! Where the gateway is: its socket path, its runtime directory, and from those the proof key file
//! (IPC secrets S2, design `2026-12-02-ipc-secret-channel-design.md` §5.2).
//!
//! Every function here is pure over an injected environment, so each OS's derivation is tested on
//! every OS. The socket path must be the exact string the gateway hashed into the key-file name
//! (`packages/gateway/src/ipc/proof/ipc-proof-crypto.ts` `proofKeyFileName`), so the bridge reads
//! the path the gateway recorded in `<runtimeDir>/gateway.json` before it falls back to deriving it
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
    /// `None` when no runtime directory can be derived: the proof then fails as "key missing".
    pub key_path: Option<PathBuf>,
    /// The profile and data folder the running gateway recorded. `None` from a gateway that
    /// records neither, and when no state file is readable.
    pub profile: Option<String>,
    pub data_dir: Option<PathBuf>,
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

/// The gateway's runtime directory (`platform/paths.ts` `runtimeDir`): the folder every client
/// finds the gateway in, whatever profile it runs.
pub fn runtime_dir(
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

/// The socket's folder when it is a private-socket folder — named exactly `nimbus-<euid>` — else
/// `None`; never on Windows. Deciding by the NAME, not by recomputing the temp folder, keeps the
/// check on the folder the gateway recorded even when this process sees a different `TMPDIR`. A
/// relative path is resolved against the working directory, as the dial resolves it; `.` and `..`
/// are normalised. On macOS the name compares case-insensitively.
pub fn private_socket_dir_for(socket_path: &str, os: Os, euid: u32) -> Option<String> {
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
    let name = dir.rsplit('/').next().unwrap_or("");
    let want = format!("nimbus-{euid}");
    let hit = if os == Os::Mac {
        name.to_lowercase() == want
    } else {
        name == want
    };
    hit.then_some(dir)
}

/// The folder a dial to `raw` (absolute) actually reaches: the parent resolved through the OS (so a
/// link followed by `..` lands where the kernel lands), joined with the folder's own name so a
/// final symbolic link is still seen. A folder segment of `.` or `..` resolves whole. Falls back to
/// `lexical` when nothing resolves, and off Unix (the paths are POSIX ones).
fn traversed_socket_folder(raw: &str, lexical: &str) -> String {
    if !cfg!(unix) {
        return lexical.to_string();
    }
    let raw_dir = match raw.rfind('/') {
        Some(0) | None => "/",
        Some(i) => &raw[..i],
    };
    let name = raw_dir.rsplit('/').next().unwrap_or("");
    let resolved = if matches!(name, "" | "." | "..") {
        std::fs::canonicalize(raw_dir).map(|p| p.to_string_lossy().into_owned())
    } else {
        let parent = match raw_dir.rfind('/') {
            Some(0) | None => "/",
            Some(i) => &raw_dir[..i],
        };
        std::fs::canonicalize(parent).map(|p| posix_join(&p.to_string_lossy(), name))
    };
    resolved.unwrap_or_else(|_| lexical.to_string())
}

/// The folder to check before dialling `socket_path`, or `None`: the folder the dial actually
/// reaches, when either it or the folder the path text names is a private-socket folder.
pub fn socket_folder_to_check(socket_path: &str, os: Os, euid: u32) -> Option<String> {
    if os == Os::Windows {
        return None;
    }
    let raw = if socket_path.starts_with('/') {
        socket_path.to_string()
    } else {
        format!(
            "{}/{socket_path}",
            std::env::current_dir().ok()?.to_string_lossy()
        )
    };
    let named = |dir: &str| private_socket_dir_for(&format!("{dir}/s"), os, euid).is_some();
    let lexical = private_socket_dir_for(&raw, os, euid);
    let lexical_dir = lexical.clone().unwrap_or_else(|| {
        let n = posix_normalize(&raw);
        n.rfind('/')
            .map_or("/".to_string(), |i| n[..i.max(1)].to_string())
    });
    let physical = traversed_socket_folder(&raw, &lexical_dir);
    // The folder the kernel finally reaches, a link AT the folder followed (`/tmp/alias` pointing
    // at `/tmp/nimbus-1000`): only its name counts, so such a link is refused as a symbolic link.
    let reached = raw.rfind('/').and_then(|i| {
        cfg!(unix)
            .then(|| std::fs::canonicalize(&raw[..i.max(1)]).ok())
            .flatten()
    });
    let reached_named = reached.is_some_and(|d| named(&d.to_string_lossy()));
    (lexical.is_some() || named(&physical) || reached_named).then_some(physical)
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

/// The refusal to dial `socket_path`, when it sits in a private-socket folder that exists but is
/// not private. A missing folder is not refused: the dial then fails like any gateway that is not
/// running.
pub fn socket_folder_refusal(socket_path: &str, os: Os, euid: u32) -> Option<String> {
    folder_refusal(socket_path, os, euid, false)
}

/// The same check once a dial has SUCCEEDED: the socket's folder must then exist and be ours, so a
/// missing one refuses too (another user created a folder between the first check and the dial,
/// then moved it away; another user cannot make a folder ours).
pub fn socket_folder_refusal_after_dial(socket_path: &str, os: Os, euid: u32) -> Option<String> {
    folder_refusal(socket_path, os, euid, true)
}

fn folder_refusal(socket_path: &str, os: Os, euid: u32, after_dial: bool) -> Option<String> {
    let dir = socket_folder_to_check(socket_path, os, euid)?;
    #[cfg(unix)]
    {
        let reason = check_private_socket_dir(Path::new(&dir), euid)?;
        if reason == "missing" && !after_dial {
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
        let _ = (dir, after_dial);
        None
    }
}

/// What a running gateway recorded in `<runtimeDir>/gateway.json`. Each value is `None` unless it
/// is a non-empty string; other keys are ignored.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StateFile {
    pub socket_path: Option<String>,
    pub profile: Option<String>,
    pub data_dir: Option<PathBuf>,
}

/// The state file in `runtime_dir`; empty when it is missing or is not JSON.
pub fn state_file(runtime_dir: &Path) -> StateFile {
    let Some(v) = std::fs::read_to_string(runtime_dir.join("gateway.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
    else {
        return StateFile::default();
    };
    let text = |key: &str| {
        v.get(key)
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    StateFile {
        socket_path: text("socketPath"),
        profile: text("profile"),
        data_dir: text("dataDir").map(PathBuf::from),
    }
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
/// else the default derivation; and the proof key file in the runtime directory.
pub fn resolve_endpoint(
    os: Os,
    env: &dyn Fn(&str) -> Option<String>,
    home: Option<&str>,
    euid: u32,
) -> Endpoint {
    let dir = runtime_dir(os, env, home);
    let state = dir.as_deref().map(state_file).unwrap_or_default();
    let socket_path = socket_override_for(os, env)
        .or(state.socket_path)
        .unwrap_or_else(|| default_socket_path(os, env, euid));
    let key_path = dir.map(|d| d.join(proof_key_file_name(&socket_path, os)));
    Endpoint {
        socket_path,
        key_path,
        profile: state.profile,
        data_dir: state.data_dir,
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

/// The S5 refusal, as the inner error of an `io::Error`, so it is told apart from a genuine
/// permission error the dial itself returns.
#[derive(Debug)]
pub struct SocketFolderRefusal(pub String);

impl std::fmt::Display for SocketFolderRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SocketFolderRefusal {}

/// Dials the gateway, refusing first when the socket sits in an unsafe private-socket folder (S5);
/// the refusal is a `PermissionDenied` error whose inner error is a [`SocketFolderRefusal`].
pub async fn dial(socket_path: &str) -> std::io::Result<interprocess::local_socket::tokio::Stream> {
    use interprocess::local_socket::tokio::{prelude::*, Stream};
    let (os, euid) = (current_os(), current_euid());
    if let Some(msg) = socket_folder_refusal(socket_path, os, euid) {
        return Err(refusal_error(msg));
    }
    let stream = Stream::connect(connect_name(socket_path)?).await?;
    // Again once connected, before anything is sent: a folder another user created between the
    // check and the dial is caught here (the stream is dropped, closing the connection).
    if let Some(msg) = socket_folder_refusal_after_dial(socket_path, os, euid) {
        return Err(refusal_error(msg));
    }
    Ok(stream)
}

/// The `io::Error` a refused dial returns.
pub fn refusal_error(msg: String) -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        SocketFolderRefusal(msg),
    )
}

/// Logs a refused dial once per distinct message, not on every reconnect tick; any other error is
/// the normal reconnect loop. True when logged. The caller clears `last` on a successful connect,
/// so the same refusal is logged again if the folder goes bad a second time.
pub fn log_refusal_once(err: &std::io::Error, last: &mut Option<String>) -> bool {
    let Some(refusal) = err
        .get_ref()
        .and_then(|e| e.downcast_ref::<SocketFolderRefusal>())
    else {
        return false;
    };
    let msg = refusal.0.clone();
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
