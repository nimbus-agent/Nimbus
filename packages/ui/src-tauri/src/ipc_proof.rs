//! The S1 proof, in Rust, for the desktop bridge (IPC secrets S2, design
//! `2026-12-02-ipc-secret-channel-design.md` §5.2–5.3).
//!
//! Byte for byte the gateway's (`packages/gateway/src/ipc/proof/ipc-proof-crypto.ts`) and the
//! CLI's (`packages/cli/src/lib/ipc-proof/`): HMAC-SHA256 over
//! `UTF-8(label) ‖ 0x00 ‖ clientNonce(32) ‖ serverNonce(32)`, nonces and proofs as 64 lowercase
//! hex characters. `scripts/ci/ipc-proof-parity.test.ts` holds the method list, the labels and the
//! test vectors here equal to the gateway's.
//!
//! Nothing here logs or returns key bytes, nonces, proofs or paths: every failure is a fixed
//! string.

use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use std::future::Future;
use std::path::Path;

/// IPC methods that carry a secret in their params or their result: the gateway's
/// `SECRET_IPC_METHODS`, alphabetized. The bridge proves the gateway before forwarding one.
pub const SECRET_IPC_METHODS: &[&str] = &[
    "clip.pair",
    "connector.auth",
    "data.export",
    "data.import",
    "extension.credentialSet",
    "federation.pair",
    "lan.openPairingWindow",
    "scim.setToken",
    "teamvault.put",
    "toolgen.create",
    "toolgen.credentialSet",
    "vault.get",
    "vault.set",
];

pub fn is_secret_method(m: &str) -> bool {
    SECRET_IPC_METHODS.contains(&m)
}

pub const PROOF_LABEL_SERVER: &str = "nimbus-ipc-v1/server";
pub const PROOF_LABEL_CLIENT: &str = "nimbus-ipc-v1/client";

type HmacSha256 = Hmac<Sha256>;

fn mac_over(key: &[u8; 32], label: &str, cn: &[u8; 32], sn: &[u8; 32]) -> HmacSha256 {
    // An HMAC key of any length is valid, so `new_from_slice` cannot fail for 32 bytes.
    let mut mac = match HmacSha256::new_from_slice(key) {
        Ok(m) => m,
        Err(_) => unreachable!("HMAC accepts a key of any length"),
    };
    mac.update(label.as_bytes());
    mac.update(&[0u8]);
    mac.update(cn);
    mac.update(sn);
    mac
}

pub fn compute_proof(key: &[u8; 32], label: &str, cn: &[u8; 32], sn: &[u8; 32]) -> [u8; 32] {
    mac_over(key, label, cn, sn).finalize().into_bytes().into()
}

/// Constant-time comparison (I10): `verify_slice` never short-circuits on the first difference.
pub fn proof_matches(
    key: &[u8; 32],
    label: &str,
    cn: &[u8; 32],
    sn: &[u8; 32],
    got: &[u8],
) -> bool {
    mac_over(key, label, cn, sn).verify_slice(got).is_ok()
}

fn parse_hex32_str(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64
        || !s
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let mut out = [0u8; 32];
    hex::decode_to_slice(s, &mut out).ok()?;
    Some(out)
}

/// Exactly 64 lowercase hex characters, as a JSON string.
pub fn parse_hex32(v: &Value) -> Option<[u8; 32]> {
    v.as_str().and_then(parse_hex32_str)
}

/// The key file holds exactly 64 lowercase hex characters and nothing else.
pub fn read_key_file(path: &Path) -> Option<[u8; 32]> {
    let text = std::fs::read_to_string(path).ok()?;
    parse_hex32_str(&text)
}

/// Why a proof failed. Each kind has its own fix for the person reading the message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProofFailure {
    KeyMissing,
    Impostor,
    Restarted,
    Refused,
    Unavailable,
    Outdated,
    NoAnswer,
    ConnectionLost,
}

impl ProofFailure {
    /// The fixed text the renderer shows. Never a path, a key, a nonce or a proof.
    pub fn message(&self) -> &'static str {
        match self {
            ProofFailure::KeyMissing => "ERR_GATEWAY_PROOF: Could not verify the Nimbus gateway: its proof key is missing or unreadable, so the secret was not sent. If the gateway was started by an older Nimbus, restart it (nimbus stop, then nimbus start). Otherwise the gateway log says why, on a line starting \"ipc proof: unavailable\".",
            ProofFailure::Impostor => "ERR_GATEWAY_PROOF: Something other than your Nimbus gateway is answering on the gateway's socket. The secret was not sent.",
            ProofFailure::Restarted => "ERR_GATEWAY_PROOF: The Nimbus gateway restarted while connecting. The secret was not sent; try again.",
            ProofFailure::Refused => "ERR_GATEWAY_PROOF: The Nimbus gateway refused the proof. The secret was not sent.",
            ProofFailure::Unavailable => "ERR_GATEWAY_PROOF: The Nimbus gateway could not publish its proof key; its log says why, on a line starting \"ipc proof: unavailable\". The secret was not sent.",
            ProofFailure::Outdated => "ERR_GATEWAY_PROOF: The Nimbus gateway running now predates the proof, so the secret was not sent. Restart it (nimbus stop, then nimbus start).",
            ProofFailure::NoAnswer => "ERR_GATEWAY_PROOF: The process on the gateway's socket did not answer the proof in time. The secret was not sent.",
            ProofFailure::ConnectionLost => "ERR_GATEWAY_PROOF: The connection to the Nimbus gateway closed during the proof. The secret was not sent.",
        }
    }

    /// After these the gateway has marked the connection failed for good, or it is not the
    /// gateway at all: the bridge drops it and dials again.
    pub fn drops_connection(&self) -> bool {
        matches!(
            self,
            ProofFailure::Impostor
                | ProofFailure::Restarted
                | ProofFailure::Refused
                | ProofFailure::NoAnswer
        )
    }
}

/// How one request of the proof ended, as the bridge's transport reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequestError {
    /// A JSON-RPC error reply.
    Rpc { code: i64, message: String },
    /// No reply within the proof's per-step budget.
    Timeout,
    /// The connection closed before a reply.
    Closed,
}

fn failure_of(e: RequestError) -> ProofFailure {
    match e {
        RequestError::Timeout => ProofFailure::NoAnswer,
        RequestError::Closed => ProofFailure::ConnectionLost,
        RequestError::Rpc { code: -32601, .. } => ProofFailure::Outdated,
        RequestError::Rpc { message, .. } if message == "ERR_PROOF_UNAVAILABLE" => {
            ProofFailure::Unavailable
        }
        RequestError::Rpc { .. } => ProofFailure::Refused,
    }
}

fn new_nonce() -> Result<[u8; 32], ProofFailure> {
    let mut n = [0u8; 32];
    // No randomness means no proof: refuse rather than send a predictable nonce.
    getrandom::fill(&mut n).map_err(|_| ProofFailure::ConnectionLost)?;
    Ok(n)
}

/// Proves the gateway on one connection, mirroring the CLI's `ProvingIpcClient.runProof`.
///
/// `request` sends one JSON-RPC request on that connection and returns its result. The key file
/// is read fresh on every call (a gateway restart rotates it). Nothing is sent without a key.
pub async fn prove<F, Fut>(key_path: Option<&Path>, request: F) -> Result<(), ProofFailure>
where
    F: FnMut(&'static str, Value) -> Fut,
    Fut: Future<Output = Result<Value, RequestError>>,
{
    prove_with_reader(|| key_path.and_then(read_key_file), request).await
}

/// How many times the key file is read before it counts as missing: on Windows a read can
/// collide with the gateway renaming a fresh key into place (a sharing violation).
pub const KEY_READ_ATTEMPTS: u32 = 3;
const KEY_READ_RETRY: std::time::Duration = std::time::Duration::from_millis(25);

/// [`prove`] with the key reader injected.
pub async fn prove_with_reader<R, F, Fut>(read: R, mut request: F) -> Result<(), ProofFailure>
where
    R: Fn() -> Option<[u8; 32]>,
    F: FnMut(&'static str, Value) -> Fut,
    Fut: Future<Output = Result<Value, RequestError>>,
{
    let mut key = read();
    for _ in 1..KEY_READ_ATTEMPTS {
        if key.is_some() {
            break;
        }
        tokio::time::sleep(KEY_READ_RETRY).await;
        key = read();
    }
    let key = key.ok_or(ProofFailure::KeyMissing)?;
    let cn = new_nonce()?;
    let reply = request("session.prove", json!({ "clientNonce": hex::encode(cn) }))
        .await
        .map_err(failure_of)?;
    let sn = reply.get("serverNonce").and_then(parse_hex32);
    let sp = reply.get("serverProof").and_then(parse_hex32);
    let sn = match (sn, sp) {
        (Some(sn), Some(sp)) if proof_matches(&key, PROOF_LABEL_SERVER, &cn, &sn, &sp) => sn,
        _ => {
            // A rotated key file means the gateway restarted under us; the same key means
            // whatever answered does not hold it.
            return Err(match read() {
                Some(again) if again != key => ProofFailure::Restarted,
                _ => ProofFailure::Impostor,
            });
        }
    };
    let client_proof = compute_proof(&key, PROOF_LABEL_CLIENT, &cn, &sn);
    let done = request(
        "session.proveClient",
        json!({ "clientProof": hex::encode(client_proof) }),
    )
    .await
    .map_err(failure_of)?;
    if done.get("proven") == Some(&Value::Bool(true)) {
        Ok(())
    } else {
        Err(ProofFailure::Refused)
    }
}

#[cfg(test)]
#[path = "ipc_proof_tests.rs"]
mod tests;
