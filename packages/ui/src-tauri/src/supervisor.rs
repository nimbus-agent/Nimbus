//! The desktop supervisor's restart and version policy: a pure state machine with no Tauri or
//! tokio types. `supervisor_run.rs` feeds it events and carries out the actions it returns.
//!
//! The generation rule: `gen` names the current attempt and every action carries it. It moves on
//! Boot, OwnerStart, Quit, each new restart cycle and each replacement. An event that carries any
//! other `gen` is stale and changes nothing, so a superseded backoff, start, timeout or version
//! reply is harmless.

use std::cmp::Ordering;
use std::time::Duration;

use serde::Serialize;

pub use crate::supervisor_helpers::{
    compare_versions, failure_log_line, log_path_from_output, should_run_start, still_current,
    CONNECT_TIMEOUT_DETAIL, CRASH_LOOP_DETAIL, NEWER_GATEWAY_STOPPED_DETAIL,
    RESTART_STOP_FAILED_DETAIL,
};

/// The delay before the 1st and the 2nd restart after a failed start.
pub const BACKOFF: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(5)];
/// The failed start that makes the state `failed`.
pub const MAX_FAILED_STARTS: u32 = 3;
/// A successful `nimbus start` not followed by `connected` within this counts as a failure.
/// It must stay larger than the bridge's longest reconnect delay (10 s, the backoff in
/// `gateway_bridge.rs` `connect_and_run`), or a healthy start could time out before the bridge
/// next dials.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// How long a gateway must stay connected before its earlier failures are forgotten.
pub const STABLE_AFTER: Duration = Duration::from_secs(60);

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    Starting,
    Checking,
    Running,
    Failed,
    NewerGateway,
    Stopping,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Boot,
    Connected,
    Disconnected,
    StartFinished {
        gen: u64,
        ok: bool,
        log_path: Option<String>,
        detail: Option<String>,
    },
    ConnectTimeout {
        gen: u64,
    },
    VersionChecked {
        gen: u64,
        result: Result<String, String>,
    },
    /// `ok`: `nimbus stop` reported success, so the gateway it stopped is gone.
    StopFinished {
        gen: u64,
        ok: bool,
    },
    /// The gateway stayed up for `STABLE_AFTER` since `ArmStable { gen }`.
    Stable {
        gen: u64,
    },
    OwnerStart,
    Quit,
    /// Phase 9 slice 4a: stop the gateway before the updater installs. Like Quit (nothing starts
    /// again, a newer gateway is left alone), but the app does not exit when the stop finishes:
    /// the runner reports `Stopped` and the updater goes on.
    UpdateStop,
    /// Slice 4c-3: an `UpdateStop` before a rollback moves the index. A gateway still being
    /// identified (`Checking`) may be a newer one, so it is not stopped (`ran_stop: false`).
    RollbackStop,
    /// Slice 5b (B1 S4-F8): stop and start the app's own gateway (`GatewayHealth::Own`) so it
    /// reads a switched profile, through the replacement path.
    Restart,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    RunStart {
        gen: u64,
        after: Duration,
    },
    RunStop {
        gen: u64,
    },
    CheckVersion {
        gen: u64,
    },
    ArmConnectTimeout {
        gen: u64,
        after: Duration,
    },
    ArmStable {
        gen: u64,
        after: Duration,
    },
    Exit,
    /// The update's stop finished (`ran_stop`), or there was nothing of this app's to stop (a
    /// newer gateway): a rollback moves the index only after a stop that ran (slice 4c-2b).
    Stopped {
        ran_stop: bool,
    },
    None,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StateSnapshot {
    pub phase: Phase,
    pub log_path: Option<String>,
    pub gateway_version: Option<String>,
    pub app_version: String,
    pub detail: Option<String>,
    /// Failed starts and crashes since Boot, the last `Stable` or Start Gateway (slice 4c-3).
    pub failed_starts: u32,
    /// The current attempt stayed up for `STABLE_AFTER` (slice 4c-3).
    pub stable: bool,
}

pub struct Policy {
    phase: Phase,
    gen: u64,
    failures: u32,
    /// The generation a `Stable` event confirmed; stale as soon as `gen` moves.
    stable_gen: Option<u64>,
    /// An older gateway is being stopped so the bundled one can start.
    replacing: bool,
    /// A replacement was already tried since Boot or the owner's last Start Gateway.
    replaced_once: bool,
    /// The bridge's last report: set by Connected, cleared by Disconnected.
    bridge_connected: bool,
    /// The stop in progress is an update's (`UpdateStop`), not Quit's.
    updating: bool,
    /// The replacement in progress is a restart of this app's own gateway (`Restart`).
    restarting: bool,
    log_path: Option<String>,
    detail: Option<String>,
    gateway_version: Option<String>,
    app_version: String,
}

impl Policy {
    pub fn new(app_version: &str) -> Self {
        Self {
            phase: Phase::Starting,
            gen: 0,
            failures: 0,
            stable_gen: None,
            replacing: false,
            replaced_once: false,
            bridge_connected: false,
            updating: false,
            restarting: false,
            log_path: None,
            detail: None,
            gateway_version: None,
            app_version: app_version.to_string(),
        }
    }

    /// The current generation, mirrored by the runner for its after-lock check.
    pub fn gen(&self) -> u64 {
        self.gen
    }

    pub fn snapshot(&self) -> StateSnapshot {
        StateSnapshot {
            phase: self.phase,
            log_path: self.log_path.clone(),
            gateway_version: self.gateway_version.clone(),
            app_version: self.app_version.clone(),
            detail: self.detail.clone(),
            failed_starts: self.failures,
            stable: self.stable_gen == Some(self.gen),
        }
    }

    pub fn on(&mut self, e: Event) -> Action {
        match e {
            Event::Boot => {
                self.replaced_once = false;
                self.start_now()
            }
            Event::StartFinished {
                gen,
                ok,
                log_path,
                detail,
            } => self.on_start_finished(gen, ok, log_path, detail),
            Event::ConnectTimeout { gen } => {
                if gen != self.gen || self.phase != Phase::Starting {
                    return Action::None;
                }
                self.record_failure(None, Some(CONNECT_TIMEOUT_DETAIL.to_string()))
            }
            Event::Connected => self.on_connected(),
            Event::VersionChecked { gen, result } => self.on_version(gen, result),
            Event::Disconnected => self.on_disconnected(),
            Event::StopFinished { gen, ok } => self.on_stop_finished(gen, ok),
            Event::Stable { gen } => {
                if gen == self.gen && matches!(self.phase, Phase::Running | Phase::NewerGateway) {
                    self.failures = 0;
                    self.stable_gen = Some(gen);
                }
                Action::None
            }
            Event::OwnerStart => {
                if self.phase == Phase::Stopping {
                    return Action::None;
                }
                self.failures = 0;
                (self.replacing, self.restarting) = (false, false);
                self.replaced_once = false;
                self.start_now()
            }
            Event::Quit => {
                if self.phase == Phase::Stopping {
                    return Action::None;
                }
                let owns_gateway = self.phase != Phase::NewerGateway;
                (self.replacing, self.restarting) = (false, false);
                self.gen += 1;
                self.phase = Phase::Stopping;
                if owns_gateway {
                    Action::RunStop { gen: self.gen }
                } else {
                    // A newer gateway is not this app's to stop.
                    Action::Exit
                }
            }
            Event::Restart => self.on_restart(),
            Event::UpdateStop | Event::RollbackStop => {
                if self.phase == Phase::Stopping {
                    return Action::None;
                }
                let owns_gateway = match self.phase {
                    Phase::NewerGateway => false,
                    Phase::Checking => e != Event::RollbackStop,
                    _ => true,
                };
                (self.replacing, self.restarting) = (false, false);
                self.updating = true;
                self.gen += 1;
                self.phase = Phase::Stopping;
                if owns_gateway {
                    Action::RunStop { gen: self.gen }
                } else {
                    Action::Stopped { ran_stop: false }
                }
            }
        }
    }

    /// Failures are kept: a restart is not the owner's Start Gateway, and an updated gateway that
    /// keeps failing must still reach the rollback suggestion (slice 4c-3).
    fn on_restart(&mut self) -> Action {
        let own = self.phase == Phase::Running
            && self.gateway_version.as_deref() == Some(self.app_version.as_str());
        if !own {
            return Action::None;
        }
        self.replacing = true;
        self.restarting = true;
        self.gen += 1;
        self.phase = Phase::Starting;
        self.log_path = None;
        self.detail = None;
        self.gateway_version = None;
        Action::RunStop { gen: self.gen }
    }

    /// A new attempt that starts at once (Boot, OwnerStart).
    fn start_now(&mut self) -> Action {
        self.gen += 1;
        self.phase = Phase::Starting;
        self.log_path = None;
        self.detail = None;
        Action::RunStart {
            gen: self.gen,
            after: Duration::ZERO,
        }
    }

    fn on_start_finished(
        &mut self,
        gen: u64,
        ok: bool,
        log_path: Option<String>,
        detail: Option<String>,
    ) -> Action {
        // In any phase but Starting the bridge already connected (for example to a reused
        // gateway before the start command returned): nothing to wait for.
        if gen != self.gen || self.phase != Phase::Starting {
            return Action::None;
        }
        if ok {
            if log_path.is_some() {
                self.log_path = log_path;
            }
            if self.bridge_connected {
                // The start reused the gateway the bridge is still connected to (for example
                // after a replacement stop that failed): no Connected will come.
                return self.check_version();
            }
            return Action::ArmConnectTimeout {
                gen: self.gen,
                after: CONNECT_TIMEOUT,
            };
        }
        self.record_failure(log_path, detail)
    }

    fn record_failure(&mut self, log_path: Option<String>, detail: Option<String>) -> Action {
        self.failures += 1;
        if log_path.is_some() {
            self.log_path = log_path;
        }
        let (level, line) = failure_log_line(self.failures, detail.as_deref());
        log::log!(level, "{line}");
        self.detail = detail;
        if self.failures < MAX_FAILED_STARTS {
            let idx = (self.failures - 1) as usize;
            let after = BACKOFF[idx.min(BACKOFF.len() - 1)];
            return Action::RunStart {
                gen: self.gen,
                after,
            };
        }
        self.phase = Phase::Failed;
        Action::None
    }

    /// Failures are not reset here: only a `Stable` gateway or the owner's Start Gateway does.
    fn on_connected(&mut self) -> Action {
        self.bridge_connected = true;
        if self.replacing {
            return Action::None;
        }
        match self.phase {
            Phase::Starting | Phase::Failed | Phase::Running => self.check_version(),
            Phase::Checking | Phase::NewerGateway | Phase::Stopping => Action::None,
        }
    }

    /// The version is cleared, so a check that fails (or a gateway replaced since) never shows
    /// the previous gateway's version.
    fn check_version(&mut self) -> Action {
        self.gen += 1;
        self.phase = Phase::Checking;
        self.detail = None;
        self.gateway_version = None;
        Action::CheckVersion { gen: self.gen }
    }

    /// Running or NewerGateway: the gateway is up, and the stable window starts.
    fn settle(&mut self, phase: Phase) -> Action {
        self.phase = phase;
        Action::ArmStable {
            gen: self.gen,
            after: STABLE_AFTER,
        }
    }

    fn on_version(&mut self, gen: u64, result: Result<String, String>) -> Action {
        if gen != self.gen || self.phase != Phase::Checking {
            return Action::None;
        }
        let version = match result {
            Ok(v) => v,
            Err(reason) => {
                log::warn!("supervisor: diag.getVersion failed ({reason}); treating as running");
                return self.settle(Phase::Running);
            }
        };
        let order = compare_versions(&version, &self.app_version);
        self.gateway_version = Some(version.clone());
        match order {
            Some(Ordering::Less) if self.replaced_once => {
                // One replacement per owner cycle: stopping it again would loop forever.
                self.phase = Phase::Failed;
                self.detail = Some(format!(
                    "An older Nimbus gateway (v{version}) is still running and could not be stopped."
                ));
                Action::None
            }
            Some(Ordering::Less) => {
                (self.replacing, self.restarting) = (true, false);
                self.replaced_once = true;
                self.gen += 1;
                self.phase = Phase::Starting;
                Action::RunStop { gen: self.gen }
            }
            Some(Ordering::Greater) => self.settle(Phase::NewerGateway),
            Some(Ordering::Equal) => self.settle(Phase::Running),
            None => {
                log::warn!(
                    "supervisor: cannot compare gateway version {version:?} with app version {:?}",
                    self.app_version
                );
                self.settle(Phase::Running)
            }
        }
    }

    /// An unexpected disconnect counts as a failure, so a gateway that crashes right after
    /// connecting reaches `failed` instead of restarting forever.
    fn on_disconnected(&mut self) -> Action {
        self.bridge_connected = false;
        if self.replacing {
            return Action::None;
        }
        match self.phase {
            // The app is older than the gateway that stopped: starting its own would put an older
            // gateway in the newer one's place. The owner decides (Start Gateway).
            Phase::NewerGateway => {
                self.gen += 1;
                self.phase = Phase::Failed;
                self.detail = Some(NEWER_GATEWAY_STOPPED_DETAIL.to_string());
                Action::None
            }
            Phase::Running | Phase::Checking => {
                log::warn!("supervisor: the gateway disconnected unexpectedly");
                self.gen += 1;
                self.phase = Phase::Starting;
                self.record_failure(None, Some(CRASH_LOOP_DETAIL.to_string()))
            }
            Phase::Starting | Phase::Failed | Phase::Stopping => Action::None,
        }
    }

    fn on_stop_finished(&mut self, gen: u64, ok: bool) -> Action {
        if gen != self.gen {
            return Action::None;
        }
        // The stopped gateway is gone: a `Disconnected` the bridge has not delivered yet must not
        // be read as the next gateway crashing.
        if ok {
            self.bridge_connected = false;
        }
        if self.phase == Phase::Stopping {
            return if self.updating {
                Action::Stopped { ran_stop: true }
            } else {
                Action::Exit
            };
        }
        // A failed stop with the bridge still connected: the gateway may still run, on the old
        // profile, so identify it again and say why. Once it disconnected, start the new one.
        if self.replacing && self.restarting && !ok && self.bridge_connected {
            self.replacing = false;
            self.restarting = false;
            let action = self.check_version();
            self.detail = Some(RESTART_STOP_FAILED_DETAIL.to_string());
            return action;
        }
        if self.replacing {
            self.replacing = false;
            self.restarting = false;
            self.phase = Phase::Starting;
            return Action::RunStart {
                gen: self.gen,
                after: Duration::ZERO,
            };
        }
        Action::None
    }
}

#[cfg(test)]
#[path = "supervisor_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "supervisor_owner_tests.rs"]
mod owner_tests;

#[cfg(test)]
#[path = "supervisor_restart_tests.rs"]
mod restart_tests;

#[cfg(test)]
#[path = "supervisor_health_tests.rs"]
mod health_tests;

#[cfg(test)]
#[path = "supervisor_profile_tests.rs"]
mod profile_tests;

#[cfg(test)]
#[path = "supervisor_update_stop_tests.rs"]
mod update_stop_tests;
