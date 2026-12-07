//! Runs the supervisor policy (`supervisor.rs`) inside the app: one loop over one channel of
//! events, which never awaits a CLI command inline. Delays are abortable spawned sleeps, CLI
//! commands are serialised through one mutex, and every snapshot change is emitted as
//! `supervisor://state`.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Listener, Manager, State};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::task::AbortHandle;

use crate::bridge_proof::{self, BridgeState};
use crate::gateway_endpoint::current_os;
use crate::sidecar::{bundled_paths, check_present, cli_command, BundledPaths, CliVerb};
use crate::supervisor::{
    log_path_from_output, still_current, Action, Event, Policy, StateSnapshot,
};

pub const STATE_EVENT: &str = "supervisor://state";
const START_TIMEOUT: Duration = Duration::from_secs(90);
const STOP_TIMEOUT: Duration = Duration::from_secs(15);
const VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const QUIT_DEADLINE: Duration = Duration::from_secs(120);

/// Managed state: the way into the runner, and the latest snapshot for `supervisor_state`.
pub struct SupervisorHandle {
    tx: UnboundedSender<Event>,
    latest: Arc<Mutex<StateSnapshot>>,
}

impl SupervisorHandle {
    fn send(&self, e: Event) -> Result<(), String> {
        self.tx
            .send(e)
            .map_err(|_| "the supervisor is not running".to_string())
    }
}

/// Everything a spawned action needs, cloned per task.
#[derive(Clone)]
struct Ctx {
    app: AppHandle,
    tx: UnboundedSender<Event>,
    /// The policy's current `gen`, updated after every `Policy::on`.
    gen: Arc<AtomicU64>,
    /// Held for the whole run of each CLI command, so a stop never races a start.
    cli_lock: Arc<tokio::sync::Mutex<()>>,
}

/// Starts the supervisor: manages its handle, listens to the bridge's connection state and
/// sends `Boot`. Call before the bridge task starts so no `connected` is missed.
pub fn spawn(app: &AppHandle) {
    let policy = Policy::new(&app.package_info().version.to_string());
    let (tx, rx) = unbounded_channel();
    let latest = Arc::new(Mutex::new(policy.snapshot()));
    app.manage(SupervisorHandle {
        tx: tx.clone(),
        latest: latest.clone(),
    });

    let listen_tx = tx.clone();
    app.listen("gateway://connection-state", move |event| {
        if let Some(e) = connection_event(event.payload()) {
            let _ = listen_tx.send(e);
        }
    });

    let _ = tx.send(Event::Boot);
    let ctx = Ctx {
        app: app.clone(),
        tx,
        gen: Arc::new(AtomicU64::new(policy.gen())),
        cli_lock: Arc::new(tokio::sync::Mutex::new(())),
    };
    tauri::async_runtime::spawn(run_loop(ctx, rx, policy, latest));
}

#[tauri::command]
pub fn supervisor_start(state: State<'_, SupervisorHandle>) -> Result<(), String> {
    state.send(Event::OwnerStart)
}

#[tauri::command]
pub fn supervisor_state(state: State<'_, SupervisorHandle>) -> Result<StateSnapshot, String> {
    state
        .latest
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "supervisor state unavailable".to_string())
}

/// Stops the gateway, then exits. If the supervisor has not exited within 120 s, exits anyway.
// Wired to the tray's Quit and to OS-initiated exits in Phase 9 slice 2 task 3.
#[allow(dead_code)]
pub async fn quit(app: &AppHandle) {
    if let Some(h) = app.try_state::<SupervisorHandle>() {
        if h.send(Event::Quit).is_ok() {
            tokio::time::sleep(QUIT_DEADLINE).await;
        }
    }
    app.exit(0);
}

/// The bridge emits `gateway://connection-state` with a JSON string payload (`"\"connected\""`).
fn connection_event(payload: &str) -> Option<Event> {
    match serde_json::from_str::<String>(payload).ok()?.as_str() {
        "connected" => Some(Event::Connected),
        "disconnected" => Some(Event::Disconnected),
        _ => None,
    }
}

fn action_gen(a: &Action) -> Option<u64> {
    match a {
        Action::RunStart { gen, .. }
        | Action::RunStop { gen }
        | Action::CheckVersion { gen }
        | Action::ArmConnectTimeout { gen, .. } => Some(*gen),
        Action::Exit | Action::None => None,
    }
}

async fn run_loop(
    ctx: Ctx,
    mut rx: UnboundedReceiver<Event>,
    mut policy: Policy,
    latest: Arc<Mutex<StateSnapshot>>,
) {
    let mut delays: Vec<AbortHandle> = Vec::new();
    let mut delays_gen = policy.gen();
    while let Some(event) = rx.recv().await {
        let action = policy.on(event);
        ctx.gen.store(policy.gen(), Ordering::SeqCst);
        publish(&ctx.app, &latest, policy.snapshot());
        if let Some(g) = action_gen(&action) {
            if g != delays_gen {
                // A newer attempt: every pending delay belongs to a superseded one.
                for d in delays.drain(..) {
                    d.abort();
                }
                delays_gen = g;
            }
        }
        delays.retain(|d| !d.is_finished());
        dispatch(&ctx, action, &mut delays);
    }
}

fn publish(app: &AppHandle, latest: &Mutex<StateSnapshot>, snap: StateSnapshot) {
    let Ok(mut current) = latest.lock() else {
        return;
    };
    if *current == snap {
        return;
    }
    *current = snap.clone();
    drop(current);
    let _ = app.emit(STATE_EVENT, snap);
}

/// A delay the runner can abort: the returned future resolves to `false` if it was aborted.
fn delay(
    after: Duration,
    delays: &mut Vec<AbortHandle>,
) -> impl std::future::Future<Output = bool> {
    let sleeper = tokio::spawn(tokio::time::sleep(after));
    delays.push(sleeper.abort_handle());
    async move { sleeper.await.is_ok() }
}

fn dispatch(ctx: &Ctx, action: Action, delays: &mut Vec<AbortHandle>) {
    match action {
        Action::RunStart { gen, after } => {
            let waited = delay(after, delays);
            let ctx = ctx.clone();
            tokio::spawn(async move {
                if waited.await {
                    run_start(ctx, gen).await;
                }
            });
        }
        Action::ArmConnectTimeout { gen, after } => {
            let waited = delay(after, delays);
            let tx = ctx.tx.clone();
            tokio::spawn(async move {
                if waited.await {
                    let _ = tx.send(Event::ConnectTimeout { gen });
                }
            });
        }
        Action::RunStop { gen } => {
            tokio::spawn(run_stop(ctx.clone(), gen));
        }
        Action::CheckVersion { gen } => {
            tokio::spawn(check_version(ctx.clone(), gen));
        }
        Action::Exit => ctx.app.exit(0),
        Action::None => {}
    }
}

fn resolve_paths(app: &AppHandle) -> Result<BundledPaths, String> {
    let exe = std::env::current_exe().map_err(|e| format!("cannot locate the app: {e}"))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "the app has no parent folder".to_string())?;
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("cannot locate the app's resources: {e}"))?;
    Ok(bundled_paths(exe_dir, &resource_dir, current_os()))
}

/// The outcome of one CLI run: its exit status and combined output, or why it did not finish.
struct CliRun {
    ok: bool,
    output: String,
    detail: Option<String>,
}

async fn drain<R: AsyncRead + Unpin>(r: Option<R>) -> String {
    let mut buf = Vec::new();
    if let Some(mut r) = r {
        let _ = r.read_to_end(&mut buf).await;
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// Runs the bundled CLI; the caller holds the CLI lock. A run past `limit` is killed and waited
/// for. Killing the CLI never kills the gateway it spawned (detached on Windows, `unref`'d and
/// writing to its own log elsewhere; `start_kill` signals only the CLI's pid).
async fn run_cli(app: &AppHandle, verb: CliVerb, limit: Duration) -> CliRun {
    let failed = |detail: String| CliRun {
        ok: false,
        output: String::new(),
        detail: Some(detail),
    };
    let paths = match resolve_paths(app).and_then(|p| check_present(&p).map(|()| p)) {
        Ok(p) => p,
        Err(e) => return failed(e),
    };
    let mut child = match cli_command(&paths, verb).spawn() {
        Ok(c) => c,
        Err(e) => return failed(format!("cannot run {}: {e}", paths.cli.display())),
    };
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    let finished = tokio::time::timeout(limit, async {
        let (out, err) = tokio::join!(drain(stdout), drain(stderr));
        (child.wait().await, format!("{out}\n{err}"))
    })
    .await;
    match finished {
        Ok((Ok(status), output)) => {
            let detail = (!status.success()).then(|| failure_detail(&output, &status.to_string()));
            CliRun {
                ok: status.success(),
                output,
                detail,
            }
        }
        Ok((Err(e), output)) => CliRun {
            ok: false,
            output,
            detail: Some(format!("waiting for the CLI failed: {e}")),
        },
        Err(_) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            failed(format!(
                "the CLI did not finish within {} s",
                limit.as_secs()
            ))
        }
    }
}

/// The last non-empty output line, else the exit status.
fn failure_detail(output: &str, status: &str) -> String {
    output
        .lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty())
        .map_or_else(|| format!("the CLI exited with {status}"), str::to_string)
}

async fn run_start(ctx: Ctx, gen: u64) {
    let guard = ctx.cli_lock.lock().await;
    // A Quit or a newer attempt superseded this start while it waited for the lock.
    if !still_current(ctx.gen.load(Ordering::SeqCst), gen) {
        return;
    }
    let run = run_cli(&ctx.app, CliVerb::Start, START_TIMEOUT).await;
    drop(guard);
    let _ = ctx.tx.send(Event::StartFinished {
        gen,
        ok: run.ok,
        log_path: log_path_from_output(&run.output),
        detail: run.detail,
    });
}

async fn run_stop(ctx: Ctx, gen: u64) {
    let guard = ctx.cli_lock.lock().await;
    let run = run_cli(&ctx.app, CliVerb::Stop, STOP_TIMEOUT).await;
    drop(guard);
    if !run.ok {
        log::warn!("supervisor: nimbus stop failed: {:?}", run.detail);
    }
    let _ = ctx.tx.send(Event::StopFinished { gen });
}

/// `diag.getVersion`'s `result.version`, or why it is missing.
fn version_from_reply(reply: Result<Value, String>) -> Result<String, String> {
    match reply?.get("version") {
        Some(Value::String(v)) => Ok(v.clone()),
        Some(_) => Err("diag.getVersion returned a non-string version".into()),
        None => Err("diag.getVersion returned no version".into()),
    }
}

async fn check_version(ctx: Ctx, gen: u64) {
    let state = ctx.app.state::<BridgeState>().inner().clone();
    let reply =
        bridge_proof::call(&state, "diag.getVersion", json!({}), Some(VERSION_TIMEOUT)).await;
    let _ = ctx.tx.send(Event::VersionChecked {
        gen,
        result: version_from_reply(reply),
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_event_maps_connected_and_disconnected() {
        assert_eq!(connection_event("\"connected\""), Some(Event::Connected));
        assert_eq!(
            connection_event("\"disconnected\""),
            Some(Event::Disconnected)
        );
        assert_eq!(connection_event("\"connecting\""), None);
        assert_eq!(connection_event("connected"), None);
    }

    #[test]
    fn version_from_reply_needs_a_string_version() {
        assert_eq!(
            version_from_reply(Ok(json!({ "version": "12.3.0" }))),
            Ok("12.3.0".to_string())
        );
        assert!(version_from_reply(Ok(json!({ "version": 12 }))).is_err());
        assert!(version_from_reply(Ok(json!({}))).is_err());
        assert_eq!(
            version_from_reply(Err("ERR_TIMEOUT".into())),
            Err("ERR_TIMEOUT".to_string())
        );
    }

    #[test]
    fn action_gen_reads_every_gen_carrying_action() {
        let d = Duration::ZERO;
        assert_eq!(action_gen(&Action::RunStart { gen: 1, after: d }), Some(1));
        assert_eq!(action_gen(&Action::RunStop { gen: 2 }), Some(2));
        assert_eq!(action_gen(&Action::CheckVersion { gen: 3 }), Some(3));
        assert_eq!(
            action_gen(&Action::ArmConnectTimeout { gen: 4, after: d }),
            Some(4)
        );
        assert_eq!(action_gen(&Action::Exit), None);
        assert_eq!(action_gen(&Action::None), None);
    }

    #[test]
    fn failure_detail_prefers_the_last_output_line() {
        assert_eq!(
            failure_detail("a\nGateway failed\n\n", "exit 1"),
            "Gateway failed"
        );
        assert_eq!(
            failure_detail("\n \n", "exit code: 1"),
            "the CLI exited with exit code: 1"
        );
    }
}
