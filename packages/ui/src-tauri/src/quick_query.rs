use std::sync::OnceLock;

use serde::Serialize;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};

/// The Quick Query window's title.
pub const TITLE: &str = "Nimbus — Quick Query";

/// The global hotkey that opens the window, as a person on this system reads it; `lib.rs`
/// registers it.
pub const HOTKEY: &str = if cfg!(target_os = "macos") {
    "Cmd+Shift+N"
} else {
    "Ctrl+Shift+N"
};

/// Why the hotkey could not be registered. That happens before any page has loaded, so an event
/// would reach nobody: the page asks with `hotkey_failure`.
#[derive(Default)]
pub struct HotkeyFailure(OnceLock<String>);

impl HotkeyFailure {
    pub fn record(&self, error: String) {
        let _ = self.0.set(error);
    }

    fn view(&self) -> Option<HotkeyFailureView> {
        self.0.get().map(|error| HotkeyFailureView {
            hotkey: HOTKEY,
            error: error.clone(),
        })
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct HotkeyFailureView {
    hotkey: &'static str,
    error: String,
}

#[tauri::command]
pub fn hotkey_failure(state: State<'_, HotkeyFailure>) -> Option<HotkeyFailureView> {
    state.view()
}

pub fn spawn_or_focus(app: &AppHandle) -> tauri::Result<()> {
    if let Some(existing) = app.get_webview_window("quick-query") {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }
    let window = WebviewWindowBuilder::new(
        app,
        "quick-query",
        WebviewUrl::App("index.html#/quick".into()),
    )
    // Without a title the window is "Tauri App" to Alt+Tab and screen readers (2026-12-12
    // Windows smoke pass); the HITL popup names itself the same way.
    .title(TITLE)
    .inner_size(560.0, 220.0)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .center()
    .focused(true)
    .build()?;

    let handle_for_event = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Focused(false)) {
            let hnd = handle_for_event.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                if let Some(win) = hnd.get_webview_window("quick-query") {
                    let _ = win.close();
                }
            });
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{HotkeyFailure, HOTKEY};

    #[test]
    fn a_failed_hotkey_is_kept_for_the_page_with_the_name_it_has_on_this_system() {
        let failure = HotkeyFailure::default();
        assert_eq!(failure.view(), None);
        failure.record("already registered".to_string());
        let seen = serde_json::to_value(failure.view()).expect("the view serializes");
        assert_eq!(
            seen,
            serde_json::json!({ "hotkey": HOTKEY, "error": "already registered" })
        );
        assert_eq!(
            HOTKEY.starts_with("Cmd"),
            std::env::consts::OS == "macos",
            "{HOTKEY}"
        );
    }

    #[test]
    fn the_window_names_itself_not_tauri_app() {
        assert_eq!(super::TITLE, "Nimbus — Quick Query");
    }
}
