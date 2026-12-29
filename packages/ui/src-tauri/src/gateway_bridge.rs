use crate::bridge_proof::{self, fail_pending, PendingMap};
use crate::gateway_endpoint::{current_euid, current_os, dial, log_refusal_once, resolve_endpoint};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio::time::sleep;

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct PendingHitl {
    pub request_id: String,
    pub prompt: String,
    pub details: Option<Value>,
    pub received_at_ms: u64,
    /// The HITL action type (`data.delete`, `extension.migrate`, ...) as the gateway names it.
    /// Absent from an older gateway, hence `default`.
    #[serde(default)]
    pub action_type: Option<String>,
    /// The text the owner must type to approve a Wave 4 connector write (Phase 9.7 D0a). Absent
    /// for every other request and from an older gateway, hence `default`.
    #[serde(default)]
    pub confirm_text: Option<String>,
}

/// Build the record for a `consent.request` notification, or `None` when it lacks the two fields
/// every version has sent. `actionType` is optional and must be a string.
pub(crate) fn pending_hitl_from_params(params: &Value, received_at_ms: u64) -> Option<PendingHitl> {
    let request_id = params.get("requestId")?.as_str()?.to_string();
    let prompt = params.get("prompt")?.as_str()?.to_string();
    Some(PendingHitl {
        request_id,
        prompt,
        details: params.get("details").cloned(),
        received_at_ms,
        action_type: params
            .get("actionType")
            .and_then(|v| v.as_str())
            .map(String::from),
        confirm_text: params
            .get("confirmText")
            .and_then(|v| v.as_str())
            .filter(|t| !t.is_empty())
            .map(String::from),
    })
}

pub use crate::hitl_inbox::HitlInbox;

pub const ALLOWED_METHODS: &[&str] = &[
    "admin.status",
    "agents.catchup",
    "agents.changelog",
    "agents.conflicts",
    "agents.decisions",
    "agents.expert",
    "agents.ghost",
    "agents.glossary",
    "agents.huddle",
    "agents.impact",
    "agents.janitor",
    "agents.negotiate",
    "agents.oncall",
    "agents.ownership",
    "agents.standup",
    "agents.why",
    "agents.whyPeek",
    "approvals.decline",
    "approvals.get",
    "approvals.list",
    "audit.export",
    "audit.getSummary",
    "audit.list",
    "audit.verify",
    "briefing.get",
    "briefing.latest",
    "briefing.list",
    "briefing.status",
    "captures.get",
    "captures.list",
    "catalog.list",
    "chatops.status",
    "connector.auth",
    "connector.listStatus",
    "connector.setConfig",
    "consent.respond",
    "data.delete",
    "data.export",
    "data.getDeletePreflight",
    "data.getExportPreflight",
    "db.getMeta",
    "db.setMeta",
    "decisions.status",
    "diag.getVersion",
    "diag.snapshot",
    "egress.head",
    "egress.list",
    "egress.proveWindow",
    "egress.verify",
    "engine.askStream",
    "engine.cancelStream",
    "engine.getSessionTranscript",
    "extension.checkForUpdates",
    "extension.disable",
    "extension.enable",
    "extension.list",
    "extension.remove",
    "extension.update",
    "federation.approvalRespond",
    "federation.consentRespond",
    "federation.discover",
    "federation.namespace.grant",
    "federation.namespace.publish",
    "federation.namespace.revoke",
    "federation.peers",
    "federation.quorumRespond",
    "fleet.briefs",
    "fleet.show",
    "hitl.listDelegations",
    "hitl.pendingQueue",
    "iac.driftLatest",
    "identity.listBindings",
    "identity.login",
    "identity.logout",
    "identity.status",
    "incident.findings",
    "incident.get",
    "incident.list",
    "incident.proposals",
    "incident.timeline",
    "index.metrics",
    "llm.cancelPull",
    "llm.getRouterStatus",
    "llm.getStatus",
    "llm.listModels",
    "llm.loadModel",
    "llm.pullModel",
    "llm.setDefault",
    "llm.unloadModel",
    "migration.accept",
    "migration.list",
    "oncall.handoff",
    "oncall.now",
    "oncall.pushedGet",
    "oncall.pushedList",
    "pack.install",
    "pack.list",
    "policy.show",
    "profile.create",
    "profile.delete",
    "profile.list",
    "profile.switch",
    "registry.info",
    "registry.list",
    "registry.search",
    "scim.listUsers",
    "scim.status",
    "share.get",
    "share.inbox",
    "share.list",
    "share.pubkey",
    "share.verify",
    "standing.dismissSuggestion",
    "standing.fires",
    "standing.list",
    "standing.pause",
    "standing.revoke",
    "standing.show",
    "standing.suggestions",
    "team.auditMerged",
    "teamvault.list",
    "telemetry.getStatus",
    "telemetry.setEnabled",
    "tribal.list",
    "tribal.status",
    "watcher.create",
    "watcher.delete",
    "watcher.list",
    "watcher.listCandidateRelations",
    "watcher.listHistory",
    "watcher.pause",
    "watcher.resume",
    "watcher.validateCondition",
    "workflow.delete",
    "workflow.list",
    "workflow.listRuns",
    "workflow.run",
    "workflow.save",
    "workflow.scheduleList",
];

pub fn is_method_allowed(method: &str) -> bool {
    ALLOWED_METHODS.contains(&method)
}

/// The first frame the bridge writes on every gateway connection: `session.declareKind` with
/// `ui`. The gateway records a connection's kind once (first declaration wins) and keys it by its
/// own connection id, so every later frame on this connection — every renderer `rpc_call` — is
/// attributed to the desktop. The renderer cannot send this itself: `session.declareKind` is not on
/// `ALLOWED_METHODS`. I46 reads it for one audit field (`fromRenderer` on a `migration.accept`
/// record); no gateway decision depends on it. Its reply carries an id no `rpc_call` waits on, so
/// the read loop drops it.
pub fn declare_kind_frame() -> Vec<u8> {
    let mut line = json!({
        "jsonrpc": "2.0",
        "id": "bridge-declare-kind",
        "method": "session.declareKind",
        "params": { "kind": "ui" },
    })
    .to_string();
    line.push('\n');
    line.into_bytes()
}

/// Creates a connection's write channel and hands its sender to `share`, which makes it usable by
/// `rpc_call`. The kind declaration is queued BEFORE `share` runs, so it is the first frame on the
/// connection, ahead of any renderer call (I46's `fromRenderer` audit field). The order is
/// load-bearing and pinned by `declare_frame_is_queued_before_the_writer_is_shared`.
async fn open_connection_writer<F, Fut>(share: F) -> mpsc::Receiver<Vec<u8>>
where
    F: FnOnce(mpsc::Sender<Vec<u8>>) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let (tx, rx) = mpsc::channel::<Vec<u8>>(16);
    let _ = tx.send(declare_kind_frame()).await;
    share(tx).await;
    rx
}

const DEFAULT_RPC_TIMEOUT: Duration = Duration::from_secs(30);

/// Allowlisted methods whose Gateway handler awaits the whole operation, so the
/// 30s default above would abort work that is progressing normally.
///
/// `workflow.run` belongs here for two reasons, not one: the handler resolves only when the run
/// ends, AND a step can trip a HITL gate whose approval the user supplies mid-call — so the
/// bound would double as the user's think time. `migration.accept` (I46), `pack.install` (I47)
/// and `data.delete` are here for the second reason alone: each resolves only once the owner
/// answers the prompt it raises (a timed-out delete still ran: 2026-12-12 smoke pass).
/// `connector.auth` waits for the owner's sign-in in the browser; the gateway ends that wait after
/// five minutes itself.
pub const NO_TIMEOUT_METHODS: &[&str] = &[
    "connector.auth",
    "data.delete",
    "data.export",
    "identity.login",
    "llm.pullModel",
    "migration.accept",
    "pack.install",
    "workflow.run",
];

pub fn is_no_timeout_method(method: &str) -> bool {
    NO_TIMEOUT_METHODS.contains(&method)
}

pub const GLOBAL_BROADCAST_METHODS: &[&str] = &["profile.switched"];

pub fn is_global_broadcast_method(method: &str) -> bool {
    GLOBAL_BROADCAST_METHODS.contains(&method)
}

pub use crate::bridge_proof::BridgeState;

pub async fn connect_and_run(app: AppHandle, state: BridgeState) {
    let (mut attempt, mut last_refusal): (u32, Option<String>) = (0, None);
    loop {
        bridge_proof::announce(&app, &state, "connecting");

        // Resolved per attempt: a restarted gateway may have recorded a new socket path.
        let home = std::env::var("HOME").ok();
        let env = |k: &str| std::env::var(k).ok();
        let endpoint = resolve_endpoint(current_os(), &env, home.as_deref(), current_euid());
        log::debug!(
            "gateway profile {:?}, data folder {:?}",
            endpoint.profile,
            endpoint.data_dir
        );
        // S5: refused when the socket sits in a fallback folder that is not private.
        let connect_result = dial(&endpoint.socket_path).await;

        match connect_result {
            Ok(stream) => {
                (attempt, last_refusal) = (0, None);
                let (read_half, write_half) = tokio::io::split(stream);
                // A new generation per connection: nothing proven on the last one carries over.
                let drop_conn = Arc::new(tokio::sync::Notify::new());
                let (st, key_path, dc) = (state.clone(), endpoint.key_path, drop_conn.clone());
                let rx = open_connection_writer(|tx| async move {
                    st.install_conn(tx, key_path, dc).await;
                })
                .await;
                bridge_proof::announce(&app, &state, "connected");
                let reader = BufReader::new(read_half);
                let writer_task = tokio::spawn(run_write_loop(write_half, rx));
                let read_loop = run_read_loop(reader, state.pending.clone(), app.clone());
                bridge_proof::until_dropped(read_loop, &drop_conn).await;
                writer_task.abort();
                state.clear_conn().await;
                crate::profile_switch::on_disconnected(&app);
            }
            Err(err) => {
                log_refusal_once(&err, &mut last_refusal);
            }
        }
        bridge_proof::announce(&app, &state, "disconnected");
        let backoff_ms = match attempt {
            0 => 200,
            1 => 2_000,
            _ => 10_000,
        };
        attempt = attempt.saturating_add(1);
        sleep(Duration::from_millis(backoff_ms)).await;
    }
}

async fn run_write_loop<W>(mut writer: W, mut rx: mpsc::Receiver<Vec<u8>>)
where
    W: AsyncWriteExt + Unpin,
{
    while let Some(data) = rx.recv().await {
        if writer.write_all(&data).await.is_err() {
            break;
        }
        if writer.flush().await.is_err() {
            break;
        }
    }
}

async fn run_read_loop<R>(reader: BufReader<R>, pending: PendingMap, app: AppHandle)
where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut lines = reader.lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(id) = msg.get("id").and_then(|v| v.as_str()).map(String::from) {
            let mut map = pending.lock().await;
            if let Some(tx) = map.remove(&id) {
                let payload = if let Some(err) = msg.get("error") {
                    Err(err.clone())
                } else {
                    Ok(msg.get("result").cloned().unwrap_or(Value::Null))
                };
                let _ = tx.send(payload);
            }
        } else if let Some(method) = msg.get("method").and_then(|v| v.as_str()).map(String::from) {
            crate::bridge_notifications::classify_notification(&app, &method, msg.get("params"));
            let _ = app.emit("gateway://notification", msg);
        }
    }
    fail_pending(&pending).await;
}

#[tauri::command]
pub async fn rpc_call(
    state: State<'_, BridgeState>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    if !is_method_allowed(&method) {
        return Err(format!("ERR_METHOD_NOT_ALLOWED:{method}"));
    }
    let timeout = (!is_no_timeout_method(&method)).then_some(DEFAULT_RPC_TIMEOUT);
    bridge_proof::call(&state, &method, params, timeout).await
}

#[tauri::command]
pub async fn hitl_resolved(
    app: AppHandle,
    state: State<'_, HitlInbox>,
    request_id: String,
    approved: bool,
) -> Result<(), String> {
    state.remove(&request_id);
    crate::bridge_notifications::announce_settled(&app, &request_id, approved);
    Ok(())
}

#[cfg(test)]
#[path = "gateway_bridge_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "gateway_bridge_allowlist_surface_tests.rs"]
mod allowlist_surface_tests;

#[cfg(test)]
#[path = "gateway_bridge_allowlist_owner_tests.rs"]
mod allowlist_owner_tests;
