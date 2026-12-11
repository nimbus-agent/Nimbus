use super::*;
use crate::ipc_proof::{
    compute_proof, parse_hex32, proof_matches, PROOF_LABEL_CLIENT, PROOF_LABEL_SERVER,
};
use std::sync::Mutex as StdMutex;

const KEY: [u8; 32] = [7u8; 32];
const OTHER_KEY: [u8; 32] = [9u8; 32];

#[derive(Clone, Copy, PartialEq)]
enum Gw {
    Honest,
    WrongKey,
    RotateKeyOnProve,
    RefuseClient,
    Silent,
    Outdated,
    Unavailable,
    /// Bumps the bridge to a new connection right before answering `session.proveClient`.
    ReconnectBeforeProven,
}

struct Fake {
    seen: Arc<StdMutex<Vec<String>>>,
}

impl Fake {
    fn methods(&self) -> Vec<String> {
        self.seen.lock().expect("seen").clone()
    }
}

fn key_file(key: &[u8; 32]) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nimbus-bridge-proof-{}-{}",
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

/// Installs a new connection on `state` and runs a fake gateway behind it.
async fn connect(state: &BridgeState, gw: Gw, key_path: Option<PathBuf>) -> (Fake, Arc<Notify>) {
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(16);
    let drop_conn = Arc::new(Notify::new());
    state
        .install_conn(tx, key_path.clone(), drop_conn.clone())
        .await;
    let seen = Arc::new(StdMutex::new(Vec::new()));
    let fake = Fake { seen: seen.clone() };
    let pending = state.pending.clone();
    let st = state.clone();
    tokio::spawn(async move {
        let sn = [3u8; 32];
        let mut cn: Option<[u8; 32]> = None;
        while let Some(frame) = rx.recv().await {
            let msg: Value = serde_json::from_slice(&frame).expect("frame json");
            let method = msg["method"].as_str().unwrap_or_default().to_string();
            let id = msg["id"].as_str().unwrap_or_default().to_string();
            seen.lock().expect("seen").push(method.clone());
            let reply: Option<Result<Value, Value>> = match (method.as_str(), gw) {
                (_, Gw::Silent) => None,
                ("session.prove", Gw::Outdated) => {
                    Some(Err(json!({"code": -32601, "message": "Method not found"})))
                }
                ("session.prove", Gw::Unavailable) => Some(Err(
                    json!({"code": -32000, "message": "ERR_PROOF_UNAVAILABLE"}),
                )),
                ("session.prove", _) => {
                    let c = parse_hex32(&msg["params"]["clientNonce"]).expect("nonce");
                    cn = Some(c);
                    let k = if gw == Gw::WrongKey || gw == Gw::RotateKeyOnProve {
                        OTHER_KEY
                    } else {
                        KEY
                    };
                    if gw == Gw::RotateKeyOnProve {
                        if let Some(p) = &key_path {
                            std::fs::write(p, hex::encode(OTHER_KEY)).expect("rotate");
                        }
                    }
                    Some(Ok(json!({
                        "serverNonce": hex::encode(sn),
                        "serverProof": hex::encode(compute_proof(&k, PROOF_LABEL_SERVER, &c, &sn)),
                    })))
                }
                ("session.proveClient", Gw::RefuseClient) => {
                    Some(Err(json!({"code": -32000, "message": "ERR_PROOF_REFUSED"})))
                }
                ("session.proveClient", _) => {
                    if gw == Gw::ReconnectBeforeProven {
                        let (tx2, _rx2) = mpsc::channel::<Vec<u8>>(16);
                        st.install_conn(tx2, None, Arc::new(Notify::new())).await;
                    }
                    let got = parse_hex32(&msg["params"]["clientProof"]).expect("proof");
                    let ok =
                        cn.is_some_and(|c| proof_matches(&KEY, PROOF_LABEL_CLIENT, &c, &sn, &got));
                    Some(if ok {
                        Ok(json!({"proven": true}))
                    } else {
                        Err(json!({"code": -32000, "message": "ERR_PROOF_REFUSED"}))
                    })
                }
                ("gateway.fail", _) => Some(Err(json!({"code": -32000, "message": "boom"}))),
                (m, _) => Some(Ok(json!({ "echo": m }))),
            };
            if let Some(r) = reply {
                if let Some(tx) = pending.lock().await.remove(&id) {
                    let _ = tx.send(r);
                }
            }
        }
    });
    (fake, drop_conn)
}

fn dropped(n: &Notify) -> bool {
    // `notify_one` with no waiter stores a permit, which the next `notified()` takes at once.
    futures_now(n.notified())
}

fn futures_now<F: std::future::Future>(f: F) -> bool {
    let waker = std::task::Waker::noop();
    let mut cx = std::task::Context::from_waker(waker);
    let mut f = std::pin::pin!(f);
    f.as_mut().poll(&mut cx).is_ready()
}

const SECRET: &str = "vault.get";
const TIMEOUT: Option<Duration> = Some(Duration::from_secs(30));

#[tokio::test]
async fn a_secret_call_proves_first_then_sends_on_the_same_connection() {
    let state = BridgeState::new();
    let (fake, _) = connect(&state, Gw::Honest, Some(key_file(&KEY))).await;
    let r = call(&state, SECRET, json!({"key": "a"}), TIMEOUT).await;
    assert_eq!(r, Ok(json!({"echo": SECRET})));
    assert_eq!(
        fake.methods(),
        vec!["session.prove", "session.proveClient", SECRET]
    );
}

#[tokio::test]
async fn two_concurrent_secret_calls_share_one_handshake() {
    let state = BridgeState::new();
    let (fake, _) = connect(&state, Gw::Honest, Some(key_file(&KEY))).await;
    let (a, b) = tokio::join!(
        call(&state, SECRET, json!({"key": "a"}), TIMEOUT),
        call(&state, "connector.auth", json!({}), TIMEOUT)
    );
    assert!(a.is_ok() && b.is_ok());
    let proves = fake
        .methods()
        .iter()
        .filter(|m| *m == "session.prove")
        .count();
    assert_eq!(proves, 1);
}

#[tokio::test]
async fn a_plain_call_sends_no_proof() {
    let state = BridgeState::new();
    let (fake, _) = connect(&state, Gw::Honest, Some(key_file(&KEY))).await;
    assert!(call(&state, "gateway.ping", Value::Null, TIMEOUT)
        .await
        .is_ok());
    assert_eq!(fake.methods(), vec!["gateway.ping"]);
}

#[tokio::test]
async fn a_new_connection_proves_again() {
    let state = BridgeState::new();
    let key = key_file(&KEY);
    let (first, _) = connect(&state, Gw::Honest, Some(key.clone())).await;
    assert!(call(&state, SECRET, json!({}), TIMEOUT).await.is_ok());
    let (second, _) = connect(&state, Gw::Honest, Some(key)).await;
    assert!(call(&state, SECRET, json!({}), TIMEOUT).await.is_ok());
    assert_eq!(
        first.methods(),
        vec!["session.prove", "session.proveClient", SECRET]
    );
    assert_eq!(
        second.methods(),
        vec!["session.prove", "session.proveClient", SECRET]
    );
}

#[tokio::test]
async fn a_proof_that_ends_after_a_reconnect_sends_nothing_and_proves_nothing() {
    let state = BridgeState::new();
    let (old, _) = connect(&state, Gw::ReconnectBeforeProven, Some(key_file(&KEY))).await;
    let r = call(&state, SECRET, json!({}), TIMEOUT).await;
    // The connection moved on mid-proof: the call fails offline, and the secret goes nowhere.
    assert_eq!(r, Err(OFFLINE.to_string()));
    assert_eq!(old.methods(), vec!["session.prove", "session.proveClient"]);
    let current = state.conn.lock().await.as_ref().map(|c| c.generation);
    assert_eq!(current, Some(2));
    assert_ne!(*state.proven_generation.lock().await, Some(2));
}

#[tokio::test]
async fn a_reconnect_while_waiting_for_the_proof_lock_fails_offline_without_proving() {
    let state = BridgeState::new();
    let (old, _) = connect(&state, Gw::Honest, Some(key_file(&KEY))).await;
    let held = state.proof_lock.lock().await;
    let st = state.clone();
    let waiting = tokio::spawn(async move { call(&st, SECRET, json!({}), TIMEOUT).await });
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    let (new, _) = connect(&state, Gw::Honest, Some(key_file(&KEY))).await;
    drop(held);
    let r = waiting.await.expect("join");
    assert_eq!(r, Err(OFFLINE.to_string()));
    assert!(old.methods().is_empty());
    assert!(new.methods().is_empty());
}

#[tokio::test]
async fn no_key_file_means_no_frame_at_all() {
    let state = BridgeState::new();
    let (fake, drop_conn) = connect(&state, Gw::Honest, None).await;
    let r = call(&state, SECRET, json!({}), TIMEOUT).await;
    assert_eq!(r, Err(ProofFailure::KeyMissing.message().to_string()));
    assert!(fake.methods().is_empty());
    assert!(!dropped(&drop_conn));
}

#[tokio::test(start_paused = true)]
async fn the_final_failures_drop_the_connection_and_the_others_keep_it() {
    let cases = [
        (Gw::WrongKey, ProofFailure::Impostor, true),
        (Gw::RotateKeyOnProve, ProofFailure::Restarted, true),
        (Gw::RefuseClient, ProofFailure::Refused, true),
        (Gw::Silent, ProofFailure::NoAnswer, true),
        (Gw::Outdated, ProofFailure::Outdated, false),
        (Gw::Unavailable, ProofFailure::Unavailable, false),
    ];
    for (gw, failure, drops) in cases {
        let state = BridgeState::new();
        let (fake, drop_conn) = connect(&state, gw, Some(key_file(&KEY))).await;
        let r = call(&state, SECRET, json!({}), TIMEOUT).await;
        assert_eq!(r, Err(failure.message().to_string()), "{failure:?}");
        assert_eq!(dropped(&drop_conn), drops, "{failure:?}");
        assert!(
            !fake.methods().iter().any(|m| m == SECRET),
            "{failure:?}: the secret was sent"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_no_timeout_call_outlives_the_default_budget_and_a_timed_one_does_not() {
    let state = BridgeState::new();
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(16);
    state.install_conn(tx, None, Arc::new(Notify::new())).await;
    let pending = state.pending.clone();
    tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            let msg: Value = serde_json::from_slice(&frame).expect("json");
            let id = msg["id"].as_str().unwrap_or_default().to_string();
            let pending = pending.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(120)).await;
                if let Some(tx) = pending.lock().await.remove(&id) {
                    let _ = tx.send(Ok(json!("late")));
                }
            });
        }
    });
    assert_eq!(
        call(&state, "workflow.run", json!({}), None).await,
        Ok(json!("late"))
    );
    assert_eq!(
        call(&state, "gateway.ping", json!({}), TIMEOUT).await,
        Err("ERR_TIMEOUT".to_string())
    );
}

#[tokio::test]
async fn a_gateway_error_reaches_the_renderer_as_before() {
    let state = BridgeState::new();
    let _ = connect(&state, Gw::Honest, Some(key_file(&KEY))).await;
    let r = call(&state, "gateway.fail", json!({}), TIMEOUT).await;
    assert_eq!(
        r,
        Err(json!({"code": -32000, "message": "boom"}).to_string())
    );
}

#[tokio::test]
async fn no_connection_is_offline() {
    let state = BridgeState::new();
    assert_eq!(
        call(&state, SECRET, json!({}), TIMEOUT).await,
        Err(OFFLINE.to_string())
    );
}

#[tokio::test]
async fn clearing_the_connection_fails_waiting_calls_with_the_offline_marker() {
    let state = BridgeState::new();
    let (tx, _rx) = mpsc::channel::<Vec<u8>>(16);
    state.install_conn(tx, None, Arc::new(Notify::new())).await;
    let st = state.clone();
    let waiting = tokio::spawn(async move { call(&st, "gateway.ping", json!({}), None).await });
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    state.clear_conn().await;
    // Bounded: a call left waiting for ever is the bug this test exists to catch.
    let r = tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .expect("the waiting call was released")
        .expect("join");
    assert_eq!(r, Err(Value::String(OFFLINE.into()).to_string()));
    assert!(state.conn.lock().await.is_none());
}

#[tokio::test]
async fn a_call_whose_connection_was_cleared_before_it_registered_fails_offline_at_once() {
    // The window: a call snapshots the connection, the connection is cleared (pending drained),
    // and only then does the call register its reply slot.
    let state = BridgeState::new();
    let (tx, _rx) = mpsc::channel::<Vec<u8>>(16);
    state.install_conn(tx, None, Arc::new(Notify::new())).await;
    let snap = state.conn.lock().await.clone().expect("conn");
    state.clear_conn().await;
    let r = tokio::time::timeout(
        Duration::from_secs(5),
        send_on(&state, &snap, "workflow.run", json!({}), None),
    )
    .await
    .expect("the call was not left waiting");
    assert_eq!(r, Err(SendFailure::Closed));
    assert!(state.pending.lock().await.is_empty());
}

#[tokio::test]
async fn a_drop_request_ends_the_connection_while_the_read_loop_still_waits() {
    let drop_conn = Notify::new();
    drop_conn.notify_one();
    let ended = tokio::time::timeout(
        Duration::from_secs(5),
        until_dropped(std::future::pending::<()>(), &drop_conn),
    )
    .await;
    assert!(ended.is_ok(), "the read loop kept the connection open");
}

#[tokio::test]
async fn the_read_loop_ending_ends_the_connection_without_a_drop_request() {
    let drop_conn = Notify::new();
    let ended =
        tokio::time::timeout(Duration::from_secs(5), until_dropped(async {}, &drop_conn)).await;
    assert!(ended.is_ok());
}

#[tokio::test]
async fn the_connection_state_is_the_last_one_announced() {
    let state = BridgeState::new();
    assert_eq!(state.connection_state(), "connecting");
    for s in ["connected", "disconnected", "connecting", "connected"] {
        state.set_announced(s);
        assert_eq!(state.connection_state(), s);
    }
    // A clone (the connect loop's copy) shares the record with the command's.
    let other = state.clone();
    other.set_announced("disconnected");
    assert_eq!(state.connection_state(), "disconnected");
}
