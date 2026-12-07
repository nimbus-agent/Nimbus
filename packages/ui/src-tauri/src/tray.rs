use std::sync::Mutex;

use serde::Deserialize;
use tauri::image::Image;
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::tray::{TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Listener, Manager};

use crate::supervisor::{Phase, StateSnapshot};
use crate::window_life::{icon_choice, status_line, IconKind, TrayIconState};

const TRAY_ID: &str = "nimbus-tray";

#[derive(Deserialize)]
struct TrayStateChange {
    icon: TrayIconState,
    #[serde(default)]
    badge: u32,
}

#[derive(Deserialize, Debug, Clone)]
pub struct ConnectorMenuEntry {
    pub name: String,
    pub health: String,
}

/// Everything the tray is rebuilt from. The connectors (from the renderer), the supervisor's
/// snapshot and the renderer's icon state each change on their own; no update drops another's.
pub struct TrayMenuState {
    connectors: Mutex<Vec<ConnectorMenuEntry>>,
    status: Mutex<Option<StateSnapshot>>,
    renderer_icon: Mutex<TrayIconState>,
}

impl TrayMenuState {
    fn new() -> Self {
        Self {
            connectors: Mutex::new(Vec::new()),
            status: Mutex::new(None),
            renderer_icon: Mutex::new(TrayIconState::Normal),
        }
    }
}

fn icon_bytes(kind: IconKind) -> &'static [u8] {
    match kind {
        IconKind::Normal => include_bytes!("../icons/tray-normal.png"),
        IconKind::Amber => include_bytes!("../icons/tray-amber.png"),
        IconKind::Red => include_bytes!("../icons/tray-red.png"),
        IconKind::Template => include_bytes!("../icons/tray-template.png"),
    }
}

fn health_glyph(h: &str) -> &'static str {
    match h {
        "healthy" => "●",
        "degraded" | "rate_limited" => "◐",
        "error" | "unauthenticated" => "○",
        _ => "·",
    }
}

fn handle_menu_event(app_handle: &AppHandle, id: &str) {
    match id {
        "open-dashboard" => focus_main(app_handle),
        "quick-query" => {
            let _ = crate::quick_query::spawn_or_focus(app_handle);
        }
        "settings" => {
            focus_main(app_handle);
            let _ = app_handle.emit("tray://navigate", "/settings");
        }
        "quit" => {
            let app = app_handle.clone();
            tauri::async_runtime::spawn(async move { crate::supervisor_run::quit(&app).await });
        }
        _ if id.starts_with("conn:") => {
            let name = id.trim_start_matches("conn:").to_string();
            focus_main(app_handle);
            let _ = app_handle.emit("tray://open-connector", serde_json::json!({ "name": name }));
        }
        _ => {}
    }
}

fn build_menu(
    app: &AppHandle,
    items: &[ConnectorMenuEntry],
    status: Option<&StateSnapshot>,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let status_item = MenuItemBuilder::with_id("status", status_line(status))
        .enabled(false)
        .build(app)?;
    let open = MenuItemBuilder::with_id("open-dashboard", "Open Dashboard").build(app)?;
    let quick = MenuItemBuilder::with_id("quick-query", "Quick Query\tCtrl+Shift+N").build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Settings").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "Quit Nimbus").build(app)?;

    let mut connectors_sub = SubmenuBuilder::new(app, "Connectors");
    for c in items {
        let id = format!("conn:{}", c.name);
        let label = format!("{} {} — {}", health_glyph(&c.health), c.name, c.health);
        let item = MenuItemBuilder::with_id(id, label).build(app)?;
        connectors_sub = connectors_sub.item(&item);
    }
    let connectors_submenu = connectors_sub.build()?;

    MenuBuilder::new(app)
        .item(&status_item)
        .separator()
        .item(&open)
        .item(&quick)
        .separator()
        .item(&connectors_submenu)
        .separator()
        .item(&settings)
        .separator()
        .item(&quit)
        .build()
}

/// Rebuilds the menu from the stored connectors and status. The locks are released before
/// the menu is built.
fn rebuild_menu(app: &AppHandle) -> tauri::Result<()> {
    let Some(state) = app.try_state::<TrayMenuState>() else {
        return Ok(());
    };
    let items = state
        .connectors
        .lock()
        .map(|c| c.clone())
        .unwrap_or_default();
    let status = state.status.lock().ok().and_then(|s| s.clone());
    let menu = build_menu(app, &items, status.as_ref())?;
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_menu(Some(menu))?;
    }
    Ok(())
}

/// The supervisor's phase, or `Starting` before its first snapshot.
fn current_phase(state: &TrayMenuState) -> Phase {
    state
        .status
        .lock()
        .ok()
        .and_then(|s| s.as_ref().map(|s| s.phase))
        .unwrap_or(Phase::Starting)
}

/// Shows the icon `icon_choice` picks for the stored phase and renderer state.
fn apply_icon(app: &AppHandle, tray: &TrayIcon) {
    let Some(state) = app.try_state::<TrayMenuState>() else {
        return;
    };
    let renderer = state
        .renderer_icon
        .lock()
        .map(|r| *r)
        .unwrap_or(TrayIconState::Normal);
    let (kind, as_template) =
        icon_choice(current_phase(&state), renderer, cfg!(target_os = "macos"));
    if let Ok(image) = Image::from_bytes(icon_bytes(kind)) {
        let _ = tray.set_icon(Some(image));
        let _ = tray.set_icon_as_template(as_template);
    }
}

#[tauri::command]
pub async fn set_connectors_menu(
    app: AppHandle,
    items: Vec<ConnectorMenuEntry>,
) -> Result<(), String> {
    if let Some(state) = app.try_state::<TrayMenuState>() {
        if let Ok(mut c) = state.connectors.lock() {
            *c = items;
        }
    }
    rebuild_menu(&app).map_err(|e| e.to_string())
}

/// Stores the supervisor's snapshot, then rebuilds the menu and re-applies the icon, so
/// leaving `Failed` restores the renderer's icon at once.
pub fn set_status(app: &AppHandle, snapshot: &StateSnapshot) {
    if let Some(state) = app.try_state::<TrayMenuState>() {
        if let Ok(mut s) = state.status.lock() {
            *s = Some(snapshot.clone());
        }
    }
    if let Err(e) = rebuild_menu(app) {
        log::warn!("tray: menu rebuild failed: {e}");
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        apply_icon(app, &tray);
    }
}

pub fn init_tray(app: &AppHandle) -> tauri::Result<()> {
    app.manage(TrayMenuState::new());
    let menu = build_menu(app, &[], None)?;
    let (kind, as_template) = icon_choice(
        Phase::Starting,
        TrayIconState::Normal,
        cfg!(target_os = "macos"),
    );

    let builder = TrayIconBuilder::with_id(TRAY_ID)
        .icon(Image::from_bytes(icon_bytes(kind))?)
        .icon_as_template(as_template)
        .menu(&menu);
    // Windows: a left click opens the dashboard; the menu stays on the right click.
    #[cfg(windows)]
    let builder = builder.show_menu_on_left_click(false);
    let tray = builder
        .on_menu_event(|app_handle, event| handle_menu_event(app_handle, event.id().as_ref()))
        .on_tray_icon_event(|icon, event| {
            if opens_dashboard(&event) {
                focus_main(icon.app_handle());
            }
        })
        .build(app)?;

    let app_for_listener = app.clone();
    app.listen("tray://state-changed", move |event| {
        let Ok(change) = serde_json::from_str::<TrayStateChange>(event.payload()) else {
            return;
        };
        if let Some(state) = app_for_listener.try_state::<TrayMenuState>() {
            if let Ok(mut r) = state.renderer_icon.lock() {
                *r = change.icon;
            }
        }
        apply_icon(&app_for_listener, &tray);
        let tooltip = if change.badge > 0 {
            format!("Nimbus ({} pending)", change.badge)
        } else {
            "Nimbus".to_string()
        };
        let _ = tray.set_tooltip(Some(tooltip));
    });

    Ok(())
}

/// Windows only: a released left click opens the dashboard. macOS and Linux keep the menu.
fn opens_dashboard(event: &TrayIconEvent) -> bool {
    use tauri::tray::{MouseButton, MouseButtonState};
    cfg!(windows)
        && matches!(
            event,
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
        )
}

/// Brings the dashboard forward: the tray, a second launch and macOS Reopen all use this.
pub fn focus_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}
