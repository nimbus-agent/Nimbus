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

/// The socket path the gateway binds when nothing overrides it (`platform/paths.ts`).
pub fn default_socket_path(os: Os, env: &dyn Fn(&str) -> Option<String>) -> String {
    match os {
        Os::Windows => format!("{PIPE_PREFIX}nimbus-gateway"),
        Os::Mac => {
            let tmp = var(env, "TMPDIR").unwrap_or_else(|| "/tmp".to_string());
            posix_join(&tmp, SOCKET_FILE)
        }
        Os::Linux => {
            // `XDG_RUNTIME_DIR ?? os.tmpdir()`, and Node's `os.tmpdir()` is
            // `TMPDIR || TMP || TEMP || "/tmp"` on POSIX.
            let dir = var(env, "XDG_RUNTIME_DIR")
                .or_else(|| var(env, "TMPDIR"))
                .or_else(|| var(env, "TMP"))
                .or_else(|| var(env, "TEMP"))
                .unwrap_or_else(|| "/tmp".to_string());
            posix_join(&dir, SOCKET_FILE)
        }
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
) -> Endpoint {
    let dir = data_dir(os, env, home);
    let socket_path = socket_override_for(os, env)
        .or_else(|| dir.as_deref().and_then(state_file_socket))
        .unwrap_or_else(|| default_socket_path(os, env));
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

#[cfg(test)]
#[path = "gateway_endpoint_tests.rs"]
mod tests;
