//! Phase 9 slice 5c-2: the paint markers behind perf surfaces S3 (dashboard first paint) and S5
//! (HITL popup paint).
//!
//! Inert unless the app was started with `NIMBUS_BENCH=1`. Then the dashboard's first painted
//! frame prints `[desktop] first-paint`; with `--bench-hitl-popup` as well, the shell then opens
//! the HITL popup over one synthetic request and prints `[desktop] hitl-popup-paint <ms>` once the
//! popup has painted it, `<ms>` counted from the popup's creation. The synthetic request lives
//! only here: `get_pending_hitl` adds it to the list it returns, it never enters the inbox, never
//! reaches the gateway, and no window is told about it by event (an answer to it would carry an id
//! the gateway does not know).

use serde_json::json;
use std::sync::Mutex;
use std::time::Instant;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::gateway_bridge::PendingHitl;

/// The synthetic request's id, which the popup page reports back on.
pub const BENCH_REQUEST_ID: &str = "bench-hitl-popup";
pub const FIRST_PAINT_MARK: &str = "[desktop] first-paint";
pub const POPUP_PAINT_MARK: &str = "[desktop] hitl-popup-paint";
const POPUP_FLAG: &str = "--bench-hitl-popup";
const MAIN_LABEL: &str = "main";

/// What a reported paint means, if it counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mark {
    /// The dashboard painted: print the marker, then open the popup when asked to.
    Dashboard { open_popup: bool },
    /// The popup painted the synthetic request.
    Popup,
}

#[derive(Default)]
struct Progress {
    dashboard_done: bool,
    popup_opened_at: Option<Instant>,
    popup_done: bool,
}

/// The bench switches, read once at startup, and what has been printed.
#[derive(Default)]
pub struct BenchMarks {
    enabled: bool,
    popup: bool,
    progress: Mutex<Progress>,
}

/// `(enabled, popup)` from `NIMBUS_BENCH` and the launch arguments.
pub fn parse_bench_flags(bench_env: Option<&str>, args: &[String]) -> (bool, bool) {
    let enabled = bench_env == Some("1");
    (enabled, enabled && args.iter().any(|a| a == POPUP_FLAG))
}

impl BenchMarks {
    pub fn from_process() -> Self {
        let args: Vec<String> = std::env::args().collect();
        let (enabled, popup) =
            parse_bench_flags(std::env::var("NIMBUS_BENCH").ok().as_deref(), &args);
        Self {
            enabled,
            popup,
            progress: Mutex::new(Progress::default()),
        }
    }

    /// Whether `get_pending_hitl` should add the synthetic request: only once the popup was opened
    /// for it, and until its paint was measured.
    pub fn serves_synthetic(&self) -> bool {
        self.progress
            .lock()
            .map(|p| p.popup_opened_at.is_some() && !p.popup_done)
            .unwrap_or(false)
    }
}

/// Whether a paint of `kind` from the window `label` counts. The label is the calling window's
/// own, never a value the page sends; each kind counts once; the popup's only after the shell
/// opened it for the synthetic request.
pub fn accept(
    kind: &str,
    label: &str,
    enabled: bool,
    popup: bool,
    dashboard_done: bool,
    popup_opened: bool,
    popup_done: bool,
) -> Option<Mark> {
    if !enabled {
        return None;
    }
    match kind {
        "dashboard" if label == MAIN_LABEL && !dashboard_done => {
            Some(Mark::Dashboard { open_popup: popup })
        }
        "hitl-popup" if label == crate::hitl_popup::LABEL && popup_opened && !popup_done => {
            Some(Mark::Popup)
        }
        _ => None,
    }
}

/// The S5 marker line for an elapsed time.
pub fn popup_mark_line(elapsed_ms: f64) -> String {
    format!("{POPUP_PAINT_MARK} {elapsed_ms:.1}")
}

/// The synthetic request the popup paints: a representative prompt and structured details.
pub fn synthetic_request(now_ms: u64) -> PendingHitl {
    PendingHitl {
        request_id: BENCH_REQUEST_ID.to_string(),
        prompt: "Benchmark: approve a sample action".to_string(),
        details: Some(json!({
            "service": "github",
            "action": "issue.comment",
            "target": "nimbus-agent/bench#1",
            "body": "A sample comment the popup renders for the paint benchmark.",
        })),
        received_at_ms: now_ms,
        action_type: Some("bench.sample".to_string()),
        confirm_text: None,
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// The synthetic request, when `get_pending_hitl` should serve it: to the popup window only.
pub fn synthetic_for(app: &AppHandle, window_label: &str) -> Option<PendingHitl> {
    if window_label != crate::hitl_popup::LABEL {
        return None;
    }
    let marks = app.try_state::<BenchMarks>()?;
    marks
        .serves_synthetic()
        .then(|| synthetic_request(now_ms()))
}

/// A page reports that it painted. Inert unless the app runs under `NIMBUS_BENCH=1`.
/// Async, so it runs off the main thread: building the popup window from a sync command
/// deadlocks WebView2 on Windows (as `hitl_popup::open_hitl_popup` is async for the same reason).
#[tauri::command]
pub async fn bench_paint(
    app: AppHandle,
    window: WebviewWindow,
    marks: State<'_, BenchMarks>,
    kind: String,
) -> Result<(), String> {
    let (mark, elapsed) = {
        let Ok(mut p) = marks.progress.lock() else {
            return Ok(());
        };
        let mark = accept(
            &kind,
            window.label(),
            marks.enabled,
            marks.popup,
            p.dashboard_done,
            p.popup_opened_at.is_some(),
            p.popup_done,
        );
        let mut elapsed = 0.0;
        match mark {
            Some(Mark::Dashboard { open_popup }) => {
                p.dashboard_done = true;
                if open_popup {
                    p.popup_opened_at = Some(Instant::now());
                }
            }
            Some(Mark::Popup) => {
                p.popup_done = true;
                elapsed = p
                    .popup_opened_at
                    .map(|t| t.elapsed().as_secs_f64() * 1000.0)
                    .unwrap_or(0.0);
            }
            None => {}
        }
        (mark, elapsed)
    };
    // Printed and acted on with the lock released.
    match mark {
        Some(Mark::Dashboard { open_popup }) => {
            println!("{FIRST_PAINT_MARK}");
            if open_popup {
                if let Err(e) = crate::hitl_popup::open_or_focus(&app) {
                    eprintln!("[desktop] bench: could not open the HITL popup: {e}");
                    // Stop serving the synthetic request: no popup will measure it.
                    if let Ok(mut p) = marks.progress.lock() {
                        p.popup_opened_at = None;
                    }
                }
            }
        }
        Some(Mark::Popup) => println!("{}", popup_mark_line(elapsed)),
        None => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn only_nimbus_bench_1_enables_and_the_popup_needs_both() {
        assert_eq!(
            parse_bench_flags(None, &args(&["app", POPUP_FLAG])),
            (false, false)
        );
        assert_eq!(
            parse_bench_flags(Some("true"), &args(&["app"])),
            (false, false)
        );
        assert_eq!(parse_bench_flags(Some("1"), &args(&["app"])), (true, false));
        assert_eq!(
            parse_bench_flags(Some("1"), &args(&["app", POPUP_FLAG])),
            (true, true)
        );
    }

    #[test]
    fn nothing_counts_when_not_benchmarking() {
        assert_eq!(
            accept("dashboard", "main", false, true, false, false, false),
            None
        );
        assert_eq!(
            accept("hitl-popup", "hitl-popup", false, true, false, true, false),
            None
        );
    }

    #[test]
    fn the_dashboard_counts_once_and_only_from_the_main_window() {
        assert_eq!(
            accept("dashboard", "main", true, false, false, false, false),
            Some(Mark::Dashboard { open_popup: false })
        );
        assert_eq!(
            accept("dashboard", "main", true, true, false, false, false),
            Some(Mark::Dashboard { open_popup: true })
        );
        assert_eq!(
            accept("dashboard", "quick-query", true, true, false, false, false),
            None
        );
        assert_eq!(
            accept("dashboard", "main", true, true, true, false, false),
            None
        );
    }

    #[test]
    fn the_popup_counts_once_only_after_the_shell_opened_it() {
        assert_eq!(
            accept("hitl-popup", "hitl-popup", true, true, true, false, false),
            None
        );
        assert_eq!(
            accept("hitl-popup", "hitl-popup", true, true, true, true, false),
            Some(Mark::Popup)
        );
        assert_eq!(
            accept("hitl-popup", "main", true, true, true, true, false),
            None
        );
        assert_eq!(
            accept("hitl-popup", "hitl-popup", true, true, true, true, true),
            None
        );
        assert_eq!(
            accept("other", "main", true, true, false, false, false),
            None
        );
    }

    #[test]
    fn the_synthetic_request_is_served_only_between_opening_and_measuring() {
        let m = BenchMarks::default();
        assert!(!m.serves_synthetic());
        m.progress.lock().expect("lock").popup_opened_at = Some(Instant::now());
        assert!(m.serves_synthetic());
        m.progress.lock().expect("lock").popup_done = true;
        assert!(!m.serves_synthetic());
    }

    #[test]
    fn marker_lines_and_the_synthetic_request() {
        assert_eq!(popup_mark_line(123.456), "[desktop] hitl-popup-paint 123.5");
        let r = synthetic_request(7);
        assert_eq!(r.request_id, BENCH_REQUEST_ID);
        assert_eq!(r.received_at_ms, 7);
        assert!(r.details.is_some());
    }
}
