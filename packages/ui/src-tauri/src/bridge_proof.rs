//! The bridge's connection state and its hold on secret-carrying methods (IPC secrets S2,
//! design `2026-12-02-ipc-secret-channel-design.md` §5.2).
//!
//! Every connection gets a generation. A secret method is forwarded only after that connection
//! has proven the gateway (`ipc_proof::prove`), and only on the connection that was proven: the
//! renderer's call takes one snapshot of the connection and never moves to a newer one. One proof
//! runs at a time (`proof_lock`), so two secret calls share one handshake.

use crate::ipc_proof::{is_secret_method, prove, ProofFailure, RequestError};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, Mutex, Notify};

/// The read loop's marker for a call whose connection went away.
pub(crate) const OFFLINE: &str = "ERR_GATEWAY_OFFLINE";
/// Each of the proof's two requests gets this long, like the CLI's `PROOF_TIMEOUT_MS`.
pub(crate) const PROOF_STEP_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, Value>>>>>;

/// One live connection to the gateway.
#[derive(Clone)]
pub(crate) struct Conn {
    pub(crate) generation: u64,
    pub(crate) tx: mpsc::Sender<Vec<u8>>,
    /// Where this connection's gateway keeps its proof key (`None`: no data dir → key missing).
    pub(crate) key_path: Option<PathBuf>,
    /// Fired to drop this connection after a proof failure that leaves it unusable.
    pub(crate) drop_conn: Arc<Notify>,
}

#[derive(Clone)]
pub struct BridgeState {
    pub(crate) conn: Arc<Mutex<Option<Conn>>>,
    pub(crate) pending: PendingMap,
    pub(crate) next_id: Arc<Mutex<u64>>,
    pub(crate) generations: Arc<AtomicU64>,
    pub(crate) proven_generation: Arc<Mutex<Option<u64>>>,
    pub(crate) proof_lock: Arc<Mutex<()>>,
    /// The state `gateway://connection-state` last announced, for a window that listens late.
    pub(crate) announced: Arc<std::sync::Mutex<&'static str>>,
}

impl BridgeState {
    pub fn new() -> Self {
        Self {
            conn: Arc::new(Mutex::new(None)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: Arc::new(Mutex::new(0)),
            generations: Arc::new(AtomicU64::new(0)),
            proven_generation: Arc::new(Mutex::new(None)),
            proof_lock: Arc::new(Mutex::new(())),
            announced: Arc::new(std::sync::Mutex::new("connecting")),
        }
    }

    /// Makes `tx` the live connection under a new generation, unproven.
    pub(crate) async fn install_conn(
        &self,
        tx: mpsc::Sender<Vec<u8>>,
        key_path: Option<PathBuf>,
        drop_conn: Arc<Notify>,
    ) -> u64 {
        let generation = self.generations.fetch_add(1, Ordering::SeqCst) + 1;
        *self.proven_generation.lock().await = None;
        *self.conn.lock().await = Some(Conn {
            generation,
            tx,
            key_path,
            drop_conn,
        });
        generation
    }

    /// The connection is gone: no live connection, and every waiting call fails offline.
    pub(crate) async fn clear_conn(&self) {
        *self.conn.lock().await = None;
        *self.proven_generation.lock().await = None;
        fail_pending(&self.pending).await;
    }

    /// Records `s` as the connection state; `announce` sends it.
    pub(crate) fn set_announced(&self, s: &'static str) {
        *self.announced.lock().unwrap_or_else(|e| e.into_inner()) = s;
    }

    /// The state `gateway://connection-state` last announced (`connecting` before the first).
    pub(crate) fn connection_state(&self) -> &'static str {
        *self.announced.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) async fn current_generation(&self) -> Option<u64> {
        self.conn.lock().await.as_ref().map(|c| c.generation)
    }
}

/// Fails every waiting call with the offline marker, as the read loop does when it ends.
pub(crate) async fn fail_pending(pending: &PendingMap) {
    for (_id, tx) in pending.lock().await.drain() {
        let _ = tx.send(Err(Value::String(OFFLINE.into())));
    }
}

/// How one request ended short of a result.
#[derive(Debug, PartialEq)]
pub(crate) enum SendFailure {
    /// The error value the read loop delivered (a JSON-RPC error, or the offline marker).
    Reply(Value),
    Timeout,
    Closed,
}

/// Sends one JSON-RPC request on `tx` and waits for its reply (`timeout: None` waits for ever,
/// for `NO_TIMEOUT_METHODS`).
pub(crate) async fn send_request<L, LFut>(
    tx: &mpsc::Sender<Vec<u8>>,
    pending: &PendingMap,
    next_id: &Mutex<u64>,
    method: &str,
    params: Value,
    timeout: Option<Duration>,
    still_live: L,
) -> Result<Value, SendFailure>
where
    L: FnOnce() -> LFut,
    LFut: std::future::Future<Output = bool>,
{
    let id = {
        let mut n = next_id.lock().await;
        *n = n.wrapping_add(1);
        format!("r{}", *n)
    };
    let mut line =
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string();
    line.push('\n');
    let (resp_tx, resp_rx) = oneshot::channel();
    pending.lock().await.insert(id.clone(), resp_tx);
    if tx.send(line.into_bytes()).await.is_err() || !still_live().await {
        pending.lock().await.remove(&id);
        return Err(SendFailure::Closed);
    }
    let reply = match timeout {
        None => resp_rx.await,
        Some(t) => match tokio::time::timeout(t, resp_rx).await {
            Ok(r) => r,
            Err(_elapsed) => {
                pending.lock().await.remove(&id);
                return Err(SendFailure::Timeout);
            }
        },
    };
    match reply {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(SendFailure::Reply(e)),
        Err(_dropped) => Err(SendFailure::Closed),
    }
}

/// [`send_request`] on a snapshot's connection, failing `Closed` (and releasing its reply slot)
/// if that connection was cleared before the slot was registered: the drain that would have
/// released it has already run, so the call would otherwise wait for a reply that never comes.
pub(crate) async fn send_on(
    state: &BridgeState,
    snap: &Conn,
    method: &str,
    params: Value,
    timeout: Option<Duration>,
) -> Result<Value, SendFailure> {
    let still_live = || async { state.current_generation().await == Some(snap.generation) };
    send_request(
        &snap.tx,
        &state.pending,
        &state.next_id,
        method,
        params,
        timeout,
        still_live,
    )
    .await
}

/// Runs a connection until its read loop ends or a failed proof asks for it to be dropped.
/// Without the second arm the read loop would stay parked on a live socket after an impostor.
pub(crate) async fn until_dropped<F: std::future::Future<Output = ()>>(
    read_loop: F,
    drop_conn: &Notify,
) {
    tokio::select! {
        () = read_loop => {}
        () = drop_conn.notified() => {}
    }
}

/// The proof's view of a failed request.
fn as_request_error(f: SendFailure) -> RequestError {
    match f {
        SendFailure::Timeout => RequestError::Timeout,
        SendFailure::Closed => RequestError::Closed,
        SendFailure::Reply(Value::String(s)) if s == OFFLINE => RequestError::Closed,
        SendFailure::Reply(e) => RequestError::Rpc {
            code: e.get("code").and_then(Value::as_i64).unwrap_or(0),
            message: e
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        },
    }
}

/// Proves the snapshot's connection unless it already is. Fails offline if the connection moved
/// on while this call waited; never proves on a connection that is not the live one.
pub(crate) async fn ensure_proven(state: &BridgeState, snap: &Conn) -> Result<(), String> {
    let _one_at_a_time = state.proof_lock.lock().await;
    if state.current_generation().await != Some(snap.generation) {
        return Err(OFFLINE.into());
    }
    if *state.proven_generation.lock().await == Some(snap.generation) {
        return Ok(());
    }
    let result = prove(snap.key_path.as_deref(), |method, params| async move {
        send_on(state, snap, method, params, Some(PROOF_STEP_TIMEOUT))
            .await
            .map_err(as_request_error)
    })
    .await;
    match result {
        Ok(()) => {
            // The connection moved on during the proof: the proven one is gone, so the secret
            // is sent nowhere; the renderer retries on the new connection, which proves afresh.
            if state.current_generation().await != Some(snap.generation) {
                return Err(OFFLINE.into());
            }
            *state.proven_generation.lock().await = Some(snap.generation);
            Ok(())
        }
        Err(failure) => {
            if failure.drops_connection() {
                snap.drop_conn.notify_one();
            }
            Err(failure_text(failure))
        }
    }
}

fn failure_text(f: ProofFailure) -> String {
    f.message().to_string()
}

/// The renderer's call, after the allowlist (I7): hold a secret method until this connection is
/// proven, then send it on that same connection. Errors read exactly as they did before S2.
pub(crate) async fn call(
    state: &BridgeState,
    method: &str,
    params: Value,
    timeout: Option<Duration>,
) -> Result<Value, String> {
    let snap = state
        .conn
        .lock()
        .await
        .clone()
        .ok_or_else(|| OFFLINE.to_string())?;
    if is_secret_method(method) {
        ensure_proven(state, &snap).await?;
    }
    match send_on(state, &snap, method, params, timeout).await {
        Ok(v) => Ok(v),
        Err(SendFailure::Reply(e)) => Err(e.to_string()),
        Err(SendFailure::Timeout) => Err("ERR_TIMEOUT".into()),
        Err(SendFailure::Closed) => Err(OFFLINE.into()),
    }
}

/// The bridge's connection state now. `gateway://connection-state` fires only on a change, so a
/// window that starts listening after the last change (the app relaunched against a gateway that
/// was already running, or a reload) asks once instead of waiting for an event that never comes.
#[tauri::command]
pub async fn gateway_connection_state(
    state: tauri::State<'_, BridgeState>,
) -> Result<&'static str, String> {
    Ok(state.connection_state())
}

/// Records `s` and announces it to every window, in that order, so a window that asks after the
/// event never hears an older state than the event carried.
pub(crate) fn announce(app: &tauri::AppHandle, state: &BridgeState, s: &'static str) {
    use tauri::Emitter;
    state.set_announced(s);
    let _ = app.emit("gateway://connection-state", s);
}

#[cfg(test)]
#[path = "bridge_proof_tests.rs"]
mod tests;
