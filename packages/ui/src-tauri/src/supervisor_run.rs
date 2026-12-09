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

    let ctx = Ctx {
        app: app.clone(),
        tx,
        gen: Arc::new(AtomicU64::new(policy.gen())),
        cli_lock: Arc::new(tokio::sync::Mutex::new(())),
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
/// bundled `nimbus stop` synchronously, for at most `EXIT_STOP_LIMIT`, then kills it. Blocks
/// the calling (main) thread; there is no runtime left to await on. The quit flag is set first,
/// so no start that has yet to take the CLI lock begins; a start whose CLI is already running
/// can still leave its gateway up (a stated bound).
pub fn stop_on_exit_blocking(app: &AppHandle) {
    lock_life(&LIFE).quitting = true;
    let paths = match resolve_paths(app).and_then(|p| check_present(&p).map(|()| p)) {
        Ok(p) => p,
        Err(e) => {
            log::warn!("supervisor: no stop on exit: {e}");
            return;
        }
    };
    match run_bounded_blocking(cli_std_command(&paths, CliVerb::Stop), EXIT_STOP_LIMIT) {
        Ok(true) => {}
        Ok(false) => log::warn!("supervisor: nimbus stop on exit failed"),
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
    crate::tray::set_status(app, &snap);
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
    match resolve_paths(app).and_then(|p| check_present(&p).map(|()| p)) {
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
    fn only_the_first_quit_proceeds() {
        let life = Mutex::new(Life::default());
        assert!(first_quit_in(&life));
        assert!(!first_quit_in(&life));
        assert!(!first_quit_in(&life));
    }

    /// M4: a quit and `boot` never both win. Once a quit has started, boot changes nothing and
    /// sends nothing; a boot that won is seen by the quit that follows.
    #[test]
    fn boot_after_quit_sends_nothing() {
        let life = Mutex::new(Life::default());
        assert!(first_quit_in(&life));
        let mut sent = false;
        assert!(!boot_in(&life, || sent = true));
        assert!(!sent);
        assert!(!lock_life(&life).booted);
    }

    #[test]
    fn quit_after_boot_sees_the_boot() {
        let life = Mutex::new(Life::default());
        let mut sent = false;
        assert!(boot_in(&life, || sent = true));
        assert!(sent);
        assert!(first_quit_in(&life));
        assert!(quit_sends_stop(lock_life(&life).booted));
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
        assert_eq!(action_gen(&Action::ArmStable { gen: 5, after: d }), Some(5));
        assert_eq!(action_gen(&Action::Exit), None);
        assert_eq!(action_gen(&Action::None), None);
    }
}
