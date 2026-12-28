//! Pure decisions behind the desktop app's window life and tray status. The Tauri wiring in
//! `lib.rs` and `tray.rs` stays a line or two per OS and calls these, so the logic is tested
//! on every OS even though CI compiles only Ubuntu.

use serde::Deserialize;

use crate::supervisor::{Phase, StateSnapshot};

/// The login-item launch flag (the autostart plugin passes exactly this).
const HIDDEN_FLAG: &str = "--hidden";
/// The only window whose close hides it instead of closing it.
const MAIN_LABEL: &str = "main";
const STARTING_LABEL: &str = "Gateway starting…";

/// The icon the renderer last asked for over `tray://state-changed`.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum TrayIconState {
    Normal,
    Amber,
    Red,
}

/// Which tray image to show. `Template` is macOS's monochrome menu-bar image.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum IconKind {
    Normal,
    Amber,
    Red,
    Template,
}

/// True when the app was launched from the login item (`--hidden`, matched exactly).
pub fn is_hidden_launch<I: IntoIterator<Item = String>>(args: I) -> bool {
    args.into_iter().any(|a| a == HIDDEN_FLAG)
}

/// A second launch shows the dashboard unless it is itself a login launch.
pub fn should_show_on_second_instance(args: &[String]) -> bool {
    !is_hidden_launch(args.iter().cloned())
}

/// The tray's status line for a supervisor snapshot.
pub fn status_label(s: &StateSnapshot) -> String {
    let versioned = |base: &str| match &s.gateway_version {
        Some(v) => format!("{base} (v{v})"),
        None => base.to_string(),
    };
    match s.phase {
        Phase::Running => versioned("Gateway running"),
        Phase::Starting | Phase::Checking => STARTING_LABEL.to_string(),
        Phase::Failed => "Gateway stopped — open Nimbus for details".to_string(),
        Phase::NewerGateway => versioned("Newer gateway running"),
        Phase::Stopping => "Stopping…".to_string(),
    }
}

/// The status line before the supervisor has published its first snapshot.
pub fn status_line(s: Option<&StateSnapshot>) -> String {
    s.map_or_else(|| STARTING_LABEL.to_string(), status_label)
}

/// What a new supervisor snapshot changes in the tray.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct TrayRefresh {
    /// The status line's text changed: rebuild the menu (a rebuild can close an open menu,
    /// so a change only to `detail` or `log_path` does not).
    pub menu: bool,
    /// The phase changed: re-apply the icon (`Failed` is red whatever the renderer says).
    pub icon: bool,
}

pub fn tray_refresh(old: Option<&StateSnapshot>, new: &StateSnapshot) -> TrayRefresh {
    TrayRefresh {
        menu: status_line(old) != status_label(new),
        icon: old.map(|s| s.phase) != Some(new.phase),
    }
}

/// True when closing this window should hide it (the dashboard) rather than close it.
pub fn close_hides(label: &str) -> bool {
    label == MAIN_LABEL
}

/// True for `ExitRequested` without a code, which the runtime sends only when the last window
/// was destroyed (rare here: `main` hides instead of closing); the app stops the gateway first.
/// The supervisor's own `app.exit(0)` (after Quit's stop, or Quit's 120 s fallback) arrives
/// with a code and is let through, so Quit never loops. An OS quit (macOS Cmd+Q or logout, a Windows session end)
/// never arrives here: see `stop_on_exit`.
pub fn intercept_exit(code: Option<i32>) -> bool {
    code.is_none()
}

/// On `RunEvent::Exit`: true when the app is ending without Quit Nimbus having stopped the
/// gateway (macOS `applicationWillTerminate` and a Windows session end reach `Exit` with no
/// `ExitRequested`), so a bounded `nimbus stop` runs. Never once the gateway is known to be
/// newer (`NewerGateway`): it is not this app's to stop. A newer gateway still being checked,
/// or one that stopped and left the supervisor `Failed`, is not known as newer here.
///
/// Never before `boot` either (R-PREBOOT): until the first-launch step has finished, the
/// supervisor owns no gateway, and the one running may be a newer headless gateway the step
/// refused to touch.
pub fn stop_on_exit(quit_started: bool, booted: bool, phase: Option<Phase>) -> bool {
    booted && !quit_started && phase != Some(Phase::NewerGateway)
}

/// Whether Quit Nimbus asks the supervisor to stop the gateway before exiting. Before `boot`
/// (R-PREBOOT) it exits at once: there is no gateway of the app's to stop.
pub fn quit_sends_stop(booted: bool) -> bool {
    booted
}

/// The tray image for the supervisor's phase and the renderer's last state. A failed gateway
/// is always red; otherwise the renderer decides, and macOS shows its template for `Normal`.
pub fn icon_choice(phase: Phase, renderer: TrayIconState, is_macos: bool) -> (IconKind, bool) {
    if phase == Phase::Failed {
        return (IconKind::Red, false);
    }
    match renderer {
        TrayIconState::Normal if is_macos => (IconKind::Template, true),
        TrayIconState::Normal => (IconKind::Normal, false),
        TrayIconState::Amber => (IconKind::Amber, false),
        TrayIconState::Red => (IconKind::Red, false),
    }
}

/// What the renderer last counted: connectors red (`error`/`unauthenticated`), connectors amber
/// (`degraded`/`rate_limited`) and pending approvals.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
pub struct TrayCounts {
    #[serde(default)]
    pub red: u32,
    #[serde(default)]
    pub amber: u32,
    #[serde(default, rename = "badge")]
    pub pending: u32,
}

/// The tray's way to the Approvals page, with how many proposals wait there.
pub fn approvals_label(waiting: u32) -> String {
    match waiting {
        0 => "Approvals".into(),
        n => format!("Approvals ({n})"),
    }
}

fn health_glyph(health: &str) -> &'static str {
    match health {
        "healthy" => "●",
        "degraded" | "rate_limited" => "◐",
        "error" | "unauthenticated" => "○",
        _ => "·",
    }
}

/// One line of the tray's Connectors submenu. A menu takes `&` as the mark of a shortcut key, so
/// the one in a name is doubled (an extension may be called "Notes & Tasks").
pub fn connector_label(name: &str, health: &str) -> String {
    format!(
        "{} {} — {}",
        health_glyph(health),
        name.replace('&', "&&"),
        health.replace('_', " ")
    )
}

fn plural(n: u32, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// The tray tooltip: why the icon looks as it does. A red icon has two causes, a stopped gateway
/// and a connector in error, and the tooltip names which. A stopped gateway says only that: the
/// renderer's counts are stale once it stops.
pub fn tooltip(phase: Phase, counts: TrayCounts) -> String {
    let parts: Vec<String> = if phase == Phase::Failed {
        vec!["gateway stopped".into()]
    } else {
        let mut p = Vec::new();
        if counts.red > 0 {
            p.push(plural(
                counts.red,
                "connector needs attention",
                "connectors need attention",
            ));
        }
        if counts.amber > 0 {
            p.push(plural(
                counts.amber,
                "connector degraded",
                "connectors degraded",
            ));
        }
        if counts.pending > 0 {
            p.push(plural(
                counts.pending,
                "approval pending",
                "approvals pending",
            ));
        }
        p
    };
    if parts.is_empty() {
        "Nimbus".into()
    } else {
        format!("Nimbus — {}", parts.join(" · "))
    }
}

#[cfg(test)]
#[path = "window_life_tests.rs"]
mod tests;
