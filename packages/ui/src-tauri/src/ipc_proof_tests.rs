use super::*;
use std::cell::RefCell;
use std::future::{ready, Ready};
use std::path::PathBuf;
use std::rc::Rc;

fn seq(start: u8) -> [u8; 32] {
    let mut a = [0u8; 32];
    for (i, b) in a.iter_mut().enumerate() {
        *b = start + u8::try_from(i).expect("small index");
    }
    a
}

// S1's vectors (computed independently in Python): key = bytes 0..31, client nonce = 32..63,
// server nonce = 64..95. `scripts/ci/ipc-proof-parity.test.ts` holds these strings equal to the
// gateway's.
const VECTOR_SERVER_PROOF: &str =
    "48f387e1034272dbbb6114055bd8b62515c11605760bb982a117c52bf9458eb8";
const VECTOR_CLIENT_PROOF: &str =
    "8411e0574e5107a07a3d61bd88a19d320b21ed1be58a6a10309dfadfcaa72a09";

fn temp_key_file(tag: &str, key: &[u8; 32]) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nimbus-proof-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let p = dir.join("ipc-proof-test.key");
    std::fs::write(&p, hex::encode(key)).expect("write key");
    p
}

type Reply = Result<Value, RequestError>;

/// A scripted gateway: records each method it is asked, answers from `answer`.
struct Script {
    calls: Rc<RefCell<Vec<(String, Value)>>>,
}

impl Script {
    fn new() -> Self {
        Self {
            calls: Rc::new(RefCell::new(Vec::new())),
        }
    }
    fn methods(&self) -> Vec<String> {
        self.calls.borrow().iter().map(|(m, _)| m.clone()).collect()
    }
    fn request(
        &self,
        mut answer: impl FnMut(&str, &Value) -> Reply,
    ) -> impl FnMut(&'static str, Value) -> Ready<Reply> {
        let calls = self.calls.clone();
        move |m, p| {
            let r = answer(m, &p);
            calls.borrow_mut().push((m.to_string(), p));
            ready(r)
        }
    }
}

/// An honest gateway holding `key`.
fn honest(key: [u8; 32]) -> impl FnMut(&str, &Value) -> Reply {
    let sn = seq(64);
    let mut cn_seen: Option<[u8; 32]> = None;
    move |m, p| match m {
        "session.prove" => {
            let cn = p.get("clientNonce").and_then(parse_hex32).expect("nonce");
            cn_seen = Some(cn);
            Ok(json!({
                "serverNonce": hex::encode(sn),
                "serverProof": hex::encode(compute_proof(&key, PROOF_LABEL_SERVER, &cn, &sn)),
            }))
        }
        "session.proveClient" => {
            let cn = cn_seen.expect("prove first");
            let got = p.get("clientProof").and_then(parse_hex32).expect("proof");
            if proof_matches(&key, PROOF_LABEL_CLIENT, &cn, &sn, &got) {
                Ok(json!({ "proven": true }))
            } else {
                Err(RequestError::Rpc {
                    code: -32000,
                    message: "ERR_PROOF_REFUSED".into(),
                })
            }
        }
        _ => Ok(Value::Null),
    }
}

fn rpc(code: i64, message: &str) -> Reply {
    Err(RequestError::Rpc {
        code,
        message: message.to_string(),
    })
}

// ── crypto ──────────────────────────────────────────────────────────────────────────────────

#[test]
fn both_proofs_match_the_s1_vectors() {
    let (key, cn, sn) = (seq(0), seq(32), seq(64));
    assert_eq!(
        hex::encode(compute_proof(&key, PROOF_LABEL_SERVER, &cn, &sn)),
        VECTOR_SERVER_PROOF
    );
    assert_eq!(
        hex::encode(compute_proof(&key, PROOF_LABEL_CLIENT, &cn, &sn)),
        VECTOR_CLIENT_PROOF
    );
}

#[test]
fn proof_matches_rejects_a_flipped_bit_and_a_short_value() {
    let (key, cn, sn) = (seq(0), seq(32), seq(64));
    let good = compute_proof(&key, PROOF_LABEL_SERVER, &cn, &sn);
    assert!(proof_matches(&key, PROOF_LABEL_SERVER, &cn, &sn, &good));
    let mut flipped = good;
    flipped[31] ^= 1;
    assert!(!proof_matches(&key, PROOF_LABEL_SERVER, &cn, &sn, &flipped));
    assert!(!proof_matches(
        &key,
        PROOF_LABEL_SERVER,
        &cn,
        &sn,
        &good[..31]
    ));
    // The other label never verifies.
    assert!(!proof_matches(&key, PROOF_LABEL_CLIENT, &cn, &sn, &good));
}

#[test]
fn parse_hex32_takes_exactly_64_lowercase_hex() {
    let ok = "ab".repeat(32);
    assert!(parse_hex32(&json!(ok)).is_some());
    assert!(parse_hex32(&json!("AB".repeat(32))).is_none());
    assert!(parse_hex32(&json!(&ok[..63])).is_none());
    assert!(parse_hex32(&json!(format!("{ok}0"))).is_none());
    assert!(parse_hex32(&json!(7)).is_none());
    assert!(parse_hex32(&Value::Null).is_none());
}

#[test]
fn a_key_file_with_a_trailing_newline_is_unreadable() {
    let p = temp_key_file("nl", &seq(0));
    assert_eq!(read_key_file(&p), Some(seq(0)));
    std::fs::write(&p, format!("{}\n", hex::encode(seq(0)))).expect("write");
    assert_eq!(read_key_file(&p), None);
}

#[test]
fn the_secret_methods_are_the_gateways_thirteen_sorted_and_never_the_handshake() {
    assert_eq!(SECRET_IPC_METHODS.len(), 13);
    let mut sorted = SECRET_IPC_METHODS.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(sorted, SECRET_IPC_METHODS.to_vec());
    assert!(SECRET_IPC_METHODS
        .iter()
        .all(|m| !m.starts_with("session.")));
    assert!(is_secret_method("connector.auth"));
    assert!(!is_secret_method("gateway.ping"));
}

// ── prove ───────────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn an_honest_gateway_is_proven_in_two_requests() {
    let key = seq(0);
    let p = temp_key_file("ok", &key);
    let s = Script::new();
    assert_eq!(prove(Some(&p), s.request(honest(key))).await, Ok(()));
    assert_eq!(s.methods(), vec!["session.prove", "session.proveClient"]);
    // The client proof sent is the one the S1 rule gives for the nonce sent.
    let calls = s.calls.borrow();
    let cn = calls[0]
        .1
        .get("clientNonce")
        .and_then(parse_hex32)
        .expect("nonce");
    let sent = calls[1]
        .1
        .get("clientProof")
        .and_then(parse_hex32)
        .expect("proof");
    assert_eq!(sent, compute_proof(&key, PROOF_LABEL_CLIENT, &cn, &seq(64)));
}

#[tokio::test]
async fn no_key_file_means_nothing_is_sent() {
    let s = Script::new();
    let missing = std::env::temp_dir().join("nimbus-proof-definitely-missing.key");
    assert_eq!(
        prove(Some(&missing), s.request(honest(seq(0)))).await,
        Err(ProofFailure::KeyMissing)
    );
    assert_eq!(
        prove(None, s.request(honest(seq(0)))).await,
        Err(ProofFailure::KeyMissing)
    );
    assert!(s.methods().is_empty());
}

#[tokio::test]
async fn a_gateway_that_predates_the_proof_is_outdated() {
    let p = temp_key_file("old", &seq(0));
    let s = Script::new();
    let r = prove(Some(&p), s.request(|_, _| rpc(-32601, "Method not found"))).await;
    assert_eq!(r, Err(ProofFailure::Outdated));
}

#[tokio::test]
async fn a_gateway_without_its_key_is_unavailable() {
    let p = temp_key_file("unav", &seq(0));
    let s = Script::new();
    let r = prove(
        Some(&p),
        s.request(|_, _| rpc(-32000, "ERR_PROOF_UNAVAILABLE")),
    )
    .await;
    assert_eq!(r, Err(ProofFailure::Unavailable));
}

#[tokio::test]
async fn a_process_with_another_key_is_an_impostor_and_gets_no_client_proof() {
    let p = temp_key_file("imp", &seq(0));
    let s = Script::new();
    let r = prove(Some(&p), s.request(honest(seq(100)))).await;
    assert_eq!(r, Err(ProofFailure::Impostor));
    assert_eq!(s.methods(), vec!["session.prove"]);
}

#[tokio::test]
async fn a_malformed_prove_reply_is_an_impostor() {
    let good = "ab".repeat(32);
    let bad_replies = [
        json!({ "serverNonce": 7, "serverProof": good }),
        json!({ "serverNonce": good, "serverProof": &good[..63] }),
        json!({ "serverNonce": good.to_uppercase(), "serverProof": good }),
        json!({ "serverNonce": good, "serverProof": good.to_uppercase() }),
        json!({}),
        json!("x"),
    ];
    for reply in bad_replies {
        let p = temp_key_file("mal", &seq(0));
        let s = Script::new();
        let body = reply.clone();
        let r = prove(Some(&p), s.request(move |_, _| Ok(body.clone()))).await;
        assert_eq!(r, Err(ProofFailure::Impostor), "reply {reply}");
    }
}

#[tokio::test]
async fn a_key_rotated_during_the_proof_is_a_restart() {
    let p = temp_key_file("rot", &seq(0));
    let rotated = p.clone();
    let mut gw = honest(seq(100));
    let s = Script::new();
    let r = prove(
        Some(&p),
        s.request(move |m, params| {
            // The gateway restarts between our read and its answer: a new key on disk.
            std::fs::write(&rotated, hex::encode(seq(100))).expect("rotate");
            gw(m, params)
        }),
    )
    .await;
    assert_eq!(r, Err(ProofFailure::Restarted));
}

#[tokio::test]
async fn a_refused_client_proof_is_refused() {
    let key = seq(0);
    let p = temp_key_file("ref", &key);
    let mut gw = honest(key);
    let s = Script::new();
    let r = prove(
        Some(&p),
        s.request(move |m, params| match m {
            "session.proveClient" => rpc(-32000, "ERR_PROOF_REFUSED"),
            _ => gw(m, params),
        }),
    )
    .await;
    assert_eq!(r, Err(ProofFailure::Refused));
}

#[tokio::test]
async fn proven_false_is_refused() {
    let key = seq(0);
    let p = temp_key_file("pf", &key);
    let mut gw = honest(key);
    let s = Script::new();
    let r = prove(
        Some(&p),
        s.request(move |m, params| match m {
            "session.proveClient" => Ok(json!({ "proven": false })),
            _ => gw(m, params),
        }),
    )
    .await;
    assert_eq!(r, Err(ProofFailure::Refused));
}

#[tokio::test]
async fn no_answer_and_a_closed_connection_are_named() {
    let p = temp_key_file("to", &seq(0));
    let s = Script::new();
    assert_eq!(
        prove(Some(&p), s.request(|_, _| Err(RequestError::Timeout))).await,
        Err(ProofFailure::NoAnswer)
    );
    assert_eq!(
        prove(Some(&p), s.request(|_, _| Err(RequestError::Closed))).await,
        Err(ProofFailure::ConnectionLost)
    );
}

// ── what the renderer sees ──────────────────────────────────────────────────────────────────

const ALL: [ProofFailure; 8] = [
    ProofFailure::KeyMissing,
    ProofFailure::Impostor,
    ProofFailure::Restarted,
    ProofFailure::Refused,
    ProofFailure::Unavailable,
    ProofFailure::Outdated,
    ProofFailure::NoAnswer,
    ProofFailure::ConnectionLost,
];

#[test]
fn no_message_carries_a_path_or_key_material() {
    for f in ALL {
        let m = f.message();
        assert!(m.starts_with("ERR_GATEWAY_PROOF: "), "{f:?}");
        assert!(
            !m.contains('/') && !m.contains('\\'),
            "{f:?} has a path separator"
        );
        assert!(!m.contains("ipc-proof-"), "{f:?} names the key file");
        let mut run = 0;
        for c in m.chars() {
            run = if c.is_ascii_hexdigit() { run + 1 } else { 0 };
            assert!(run < 16, "{f:?} has a long hex run");
        }
    }
}

#[test]
fn only_the_final_kinds_drop_the_connection() {
    let dropping: Vec<ProofFailure> = ALL
        .into_iter()
        .filter(ProofFailure::drops_connection)
        .collect();
    assert_eq!(
        dropping,
        vec![
            ProofFailure::Impostor,
            ProofFailure::Restarted,
            ProofFailure::Refused,
            ProofFailure::NoAnswer
        ]
    );
}

#[tokio::test(start_paused = true)]
async fn a_key_read_that_fails_once_is_retried_before_calling_the_key_missing() {
    // On Windows a read can collide with the gateway renaming the key into place.
    let key = seq(0);
    let attempts = std::cell::Cell::new(0);
    let reader = || {
        attempts.set(attempts.get() + 1);
        (attempts.get() > 1).then_some(key)
    };
    let s = Script::new();
    assert_eq!(
        prove_with_reader(reader, s.request(honest(key))).await,
        Ok(())
    );
    assert_eq!(attempts.get(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_key_that_never_reads_is_missing_after_the_retries() {
    let attempts = std::cell::Cell::new(0);
    let reader = || {
        attempts.set(attempts.get() + 1);
        None
    };
    let s = Script::new();
    assert_eq!(
        prove_with_reader(reader, s.request(honest(seq(0)))).await,
        Err(ProofFailure::KeyMissing)
    );
    assert_eq!(attempts.get(), KEY_READ_ATTEMPTS);
    assert!(s.methods().is_empty());
}
