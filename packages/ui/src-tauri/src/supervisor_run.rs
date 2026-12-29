//! Runs the supervisor policy (`supervisor.rs`) inside the app: one loop over one channel of
//! events, which never awaits a CLI command inline. Delays are abortable spawned sleeps, CLI
//! commands are serialised through one mutex, and every snapshot change is emitted as
//! `supervisor://state`.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Listener, Manager, State};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::task::AbortHandle;

use crate::bridge_proof::{self, BridgeState};
use crate::gateway_endpoint::current_os;
use crate::sidecar::{
    bundled_paths, check_present, cli_command, cli_std_command, BundledPaths, CliVerb,
};
use crate::supervisor::{
    log_path_from_output, should_run_start, still_current, Action, Event, Phase, Policy,
    StateSnapshot,
};
use crate::supervisor_cli::{run_bounded_blocking, run_child, CliRun};
use crate::window_life::quit_sends_stop;

#[path = "supervisor_update.rs"]
mod update;
pub use update::{
    gateway_health, restart_own_gateway, stop_for_rollback, stop_for_update, GatewayHealth,
    UpdateStopError,
};

pub const STATE_EVENT: &str = "supervisor://state";
const START_TIMEOUT: Duration = Duration::from_secs(90);
const STOP_TIMEOUT: Duration = Duration::from_secs(15);
const VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const QUIT_DEADLINE: Duration = Duration::from_secs(120);
/// The bound on the synchronous `nimbus stop` when the app terminates without Quit.
const EXIT_STOP_LIMIT: Duration = Duration::from_secs(5);

/// Managed state: the way into the runner, and the latest snapshot for `supervisor_state`.
pub struct SupervisorHandle {
    tx: UnboundedSender<Event>,
    latest: Arc<Mutex<StateSnapshot>>,
    update: Arc<UpdateStopSignal>,
}

/// How an update's stop (`Event::UpdateStop`) reports back to `update::stop_for_update`: the
/// runner records why `nimbus stop` failed, if it did, then notifies on `Action::Stopped`.
#[derive(Default)]
struct UpdateStopSignal {
    done: tokio::sync::Notify,
    /// Why the gateway may still run (`CliRun::stop_failure`).
    failure: Mutex<Option<String>>,
    /// False when the policy stopped nothing (a newer gateway): set before `done` is notified.
    ran_stop: std::sync::atomic::AtomicBool,
}

impl UpdateStopSignal {
    fn set_failure(&self, why: Option<String>) {
        *self.failure.lock().unwrap_or_else(PoisonError::into_inner) = why;
    }

    fn failure(&self) -> Option<String> {
        self.failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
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
    update: Arc<UpdateStopSignal>,
}

/// Boot and quit in one state under one lock (M4), so a tray quit and [`boot`] never both win:
/// once `quitting` is set `booted` never changes, and a `Boot` sent under the lock is always in
/// the channel before the `Quit` that follows it.
#[derive(Default)]
struct Life {
    /// Set only by [`boot`]: from then on the supervisor owns the gateway (R-PREBOOT).
    booted: bool,
    /// Set by the first `quit` (or an OS exit); a later quit returns at once and the first
    /// call's 120 s fallback stays the only one.
    quitting: bool,
}

static LIFE: Mutex<Life> = Mutex::new(Life {
    booted: false,
    quitting: false,
});

fn lock_life(life: &Mutex<Life>) -> MutexGuard<'_, Life> {
    life.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Marks `life` booted and runs `send` under the same lock, unless a quit has started.
fn boot_in(life: &Mutex<Life>, send: impl FnOnce()) -> bool {
    let mut l = lock_life(life);
    if l.quitting {
        return false;
    }
    l.booted = true;
    send();
    true
}

/// True only for the first quit on `life`.
fn first_quit_in(life: &Mutex<Life>) -> bool {
    !std::mem::replace(&mut lock_life(life).quitting, true)
}

/// Starts the supervisor: manages its handle and listens to the bridge's connection state. Call
/// before the bridge task starts so no `connected` is missed. It does not boot: [`boot`] does,
/// once the first-launch step has finished (R-ORDER).
pub fn spawn(app: &AppHandle) {
    let policy = Policy::new(&app.package_info().version.to_string());
    let (tx, rx) = unbounded_channel();
    let latest = Arc::new(Mutex::new(policy.snapshot()));
    let update = Arc::new(UpdateStopSignal::default());
    app.manage(SupervisorHandle {
        tx: tx.clone(),
        latest: latest.clone(),
        update: update.clone(),
    });

    let listen_tx = tx.clone();
    app.listen("gateway://connection-state", move |event| {
        if let Some(e) = connection_event(event.payload()) {
            let _ = listen_tx.send(e);
        }
    });

    let ctx = Ctx {
        app: app.clone(),
        tx,
        gen: Arc::new(AtomicU64::new(policy.gen())),
        cli_lock: Arc::new(tokio::sync::Mutex::new(())),
        update,
    };
    tauri::async_runtime::spawn(run_loop(ctx, rx, policy, latest));
}

/// Hands the gateway to the supervisor: marks it booted and sends `Boot`. Without a spawned
/// supervisor, or once a quit has started, it changes nothing and sends nothing, so an exit
/// never stops a gateway the app does not own.
pub fn boot(app: &AppHandle) {
    let Some(h) = app.try_state::<SupervisorHandle>() else {
        log::warn!("supervisor: boot before spawn; the gateway is not started");
        return;
    };
    let booted_now = boot_in(&LIFE, || {
        if let Err(e) = h.send(Event::Boot) {
            log::warn!("supervisor: boot: {e}");
        }
    });
    if !booted_now {
        log::warn!("supervisor: quit before boot; the gateway is not started");
    }
}

/// True once [`boot`] has run.
pub fn booted() -> bool {
    lock_life(&LIFE).booted
}

#[tauri::command]
pub fn supervisor_start(state: State<'_, SupervisorHandle>) -> Result<(), String> {
    if !booted() {
        return Err("Nimbus is still setting up".into());
    }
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
/// The tray's Quit Nimbus and an exit requested without a code (`lib.rs`,
/// `RunEvent::ExitRequested`: the last window was destroyed) call it. Before `boot` it exits at
/// once and stops nothing (R-PREBOOT).
pub async fn quit(app: &AppHandle) {
    if !first_quit_in(&LIFE) {
        return;
    }
    // `quitting` is set, so `booted` can no longer change (M4).
    if !quit_sends_stop(booted()) {
        app.exit(0);
        return;
    }
    if let Some(h) = app.try_state::<SupervisorHandle>() {
        if h.send(Event::Quit).is_ok() {
            tokio::time::sleep(QUIT_DEADLINE).await;
        }
    }
    app.exit(0);
}

/// True once Quit Nimbus (or an intercepted exit) has started the supervisor's own stop.
pub fn quit_started() -> bool {
    lock_life(&LIFE).quitting
}

/// The supervisor's latest phase; `None` before it was spawned.
pub fn current_phase(app: &AppHandle) -> Option<Phase> {
    let h = app.try_state::<SupervisorHandle>()?;
    let phase = h.latest.lock().ok()?.phase;
    Some(phase)
}

/// The app is terminating without Quit (macOS `applicationWillTerminate`, for one): runs the
/// bundled `nimbus stop` synchronously, for at most `EXIT_STOP_LIMIT`, then kills it: a gateway
/// that agreed to stop by then ends without it. Blocks the calling (main) thread; there is no
/// runtime left to await on. The quit flag is set first,
/// so no start that has yet to take the CLI lock begins; a start whose CLI is already running
/// can still leave its gateway up (a stated bound).
pub fn stop_on_exit_blocking(app: &AppHandle) {
    lock_life(&LIFE).quitting = true;
    let paths = match resolve_paths(app).and_then(|p| check_present(&p, CliVerb::Stop).map(|()| p))
    {
        Ok(p) => p,
        Err(e) => {
            log::warn!("supervisor: no stop on exit: {e}");
            return;
        }
    };
    match run_bounded_blocking(cli_std_command(&paths, CliVerb::Stop), EXIT_STOP_LIMIT) {
        Ok(status) if status.success() => {}
        Ok(status) => log::warn!("supervisor: nimbus stop on exit failed ({status})"),
        Err(e) => log::warn!("supervisor: nimbus stop on exit: {e}"),
    }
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
        | Action::ArmConnectTimeout { gen, .. }
        | Action::ArmStable { gen, .. } => Some(*gen),
        Action::Exit | Action::Stopped { .. } | Action::None => None,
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
    crate::tray::set_status(app, &snap);
    crate::desktop_rollback_suggest::on_state(app, &snap);
    crate::profile_switch::on_supervisor_state(app, &snap);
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
        Action::ArmStable { gen, after } => {
            let waited = delay(after, delays);
            let tx = ctx.tx.clone();
            tokio::spawn(async move {
                if waited.await {
                    let _ = tx.send(Event::Stable { gen });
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
        // `notify_one` keeps a permit when no one waits yet, so the report is never lost.
        Action::Stopped { ran_stop } => {
            ctx.update.ran_stop.store(ran_stop, Ordering::SeqCst);
            ctx.update.done.notify_one();
        }
        Action::None => {}
    }
}

/// The bundled CLI and gateway beside the running app (also the first-launch step's `nimbus stop`).
pub(crate) fn resolve_paths(app: &AppHandle) -> Result<BundledPaths, String> {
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

/// Runs the bundled CLI; the caller holds the CLI lock.
async fn run_cli(app: &AppHandle, verb: CliVerb, limit: Duration) -> CliRun {
    match resolve_paths(app).and_then(|p| check_present(&p, verb).map(|()| p)) {
        Ok(paths) => run_child(cli_command(&paths, verb), limit).await,
        Err(e) => CliRun::failed(e),
    }
}

async fn run_start(ctx: Ctx, gen: u64) {
    let guard = ctx.cli_lock.lock().await;
    // A Quit, the OS ending the app (`stop_on_exit_blocking`) or a newer attempt superseded this
    // start while it waited for the lock.
    if !should_run_start(ctx.gen.load(Ordering::SeqCst), gen, quit_started()) {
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
    // A superseded replacement stop must not stop the gateway a newer start reused. Quit's
    // stop is always current: nothing moves `gen` once the phase is Stopping.
    if !still_current(ctx.gen.load(Ordering::SeqCst), gen) {
        return;
    }
    let run = run_cli(&ctx.app, CliVerb::Stop, STOP_TIMEOUT).await;
    let failure = run.stop_failure();
    if let Some(why) = &failure {
        log::warn!("supervisor: {why}: {:?}", run.detail);
    }
    // Read by an update's stop once `Stopped` arrives (sent after this event is handled). Only a
    // stop that is still current may write it, under the lock: a superseded restart's stop must
    // not overwrite the result of the update's stop that followed it (slice 5b).
    if still_current(ctx.gen.load(Ordering::SeqCst), gen) {
        ctx.update.set_failure(failure);
    }
    drop(guard);
    let _ = ctx.tx.send(Event::StopFinished { gen, ok: run.ok });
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
#[path = "supervisor_run_tests.rs"]
mod tests;
