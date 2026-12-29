use std::sync::Mutex;

use serde::Deserialize;
use tauri::image::Image;
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Listener, Manager};

use crate::supervisor::{Phase, StateSnapshot};
use crate::window_life::{
    approvals_label, connector_label, icon_choice, status_line, tooltip, tray_refresh, IconKind,
    TrayCounts, TrayIconState,
};

const TRAY_ID: &str = "nimbus-tray";

#[derive(Deserialize)]
struct TrayStateChange {
    icon: TrayIconState,
    #[serde(flatten)]
    counts: TrayCounts,
}

#[derive(Deserialize, Debug, Clone)]
pub struct ConnectorMenuEntry {
    /// The gateway's id: a click sends it back, and the dashboard highlights by it.
    pub name: String,
    /// What the submenu shows.
    pub label: String,
    pub health: String,
}

/// The inputs of `icon_choice` and `tooltip`, under one lock so the icon and its tooltip are
/// never chosen from a phase and a renderer state read at different times.
struct IconInputs {
    status: Option<StateSnapshot>,
    renderer: TrayIconState,
    counts: TrayCounts,
}

/// Everything the tray is rebuilt from. The connectors (from the renderer), the supervisor's
/// snapshot and the renderer's icon state each change on their own; no update drops another's.
pub struct TrayMenuState {
    connectors: Mutex<Vec<ConnectorMenuEntry>>,
    inputs: Mutex<IconInputs>,
    /// The version a desktop update check found (Phase 9 slice 4a), shown as a menu item.
    available_update: Mutex<Option<String>>,
    /// How many outside agents' proposals wait (from the renderer), shown in the menu.
    approvals_waiting: Mutex<u32>,
}

impl TrayMenuState {
    fn new() -> Self {
        Self {
            connectors: Mutex::new(Vec::new()),
            inputs: Mutex::new(IconInputs {
                status: None,
                renderer: TrayIconState::Normal,
                counts: TrayCounts::default(),
            }),
            available_update: Mutex::new(None),
            approvals_waiting: Mutex::new(0),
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

/// The Connectors submenu's last item: Settings → Connectors, which lists every connector.
const ALL_CONNECTORS_ID: &str = "all-connectors";
const ALL_CONNECTORS_ROUTE: &str = "/settings/connectors";

fn handle_menu_event(app_handle: &AppHandle, id: &str) {
    match id {
        "open-dashboard" => focus_main(app_handle),
        "approvals" => {
            focus_main(app_handle);
            let _ = app_handle.emit("tray://navigate", "/approvals");
        }
        "quick-query" => {
            let _ = crate::quick_query::spawn_or_focus(app_handle);
        }
        "settings" => {
            focus_main(app_handle);
            let _ = app_handle.emit("tray://navigate", "/settings");
        }
        ALL_CONNECTORS_ID => {
            focus_main(app_handle);
            let _ = app_handle.emit("tray://navigate", ALL_CONNECTORS_ROUTE);
        }
        "update" => {
            focus_main(app_handle);
            let _ = app_handle.emit("tray://navigate", "/settings/updates");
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
    update: Option<&str>,
    approvals: u32,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let status_item = MenuItemBuilder::with_id("status", status_line(status))
        .enabled(false)
        .build(app)?;
    let open = MenuItemBuilder::with_id("open-dashboard", "Open Dashboard").build(app)?;
    let approvals = MenuItemBuilder::with_id("approvals", approvals_label(approvals)).build(app)?;
    let quick_label = format!("Quick Query\t{}", crate::quick_query::HOTKEY);
    let quick = MenuItemBuilder::with_id("quick-query", quick_label).build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Settings").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "Quit Nimbus").build(app)?;

    let mut connectors_sub = SubmenuBuilder::new(app, "Connectors");
    for c in items {
        let id = format!("conn:{}", c.name);
        let label = connector_label(&c.label, &c.health);
        let item = MenuItemBuilder::with_id(id, label).build(app)?;
        connectors_sub = connectors_sub.item(&item);
    }
    // The renderer sends only the connectors the owner set up, at most 15 (2026-12-12 Windows
    // smoke pass: the submenu listed all ~120 known ones); the rest are a click away.
    if !items.is_empty() {
        connectors_sub = connectors_sub.separator();
    }
    let all = MenuItemBuilder::with_id(ALL_CONNECTORS_ID, "All connectors…").build(app)?;
    connectors_sub = connectors_sub.item(&all);
    let connectors_submenu = connectors_sub.build()?;

    let mut menu = MenuBuilder::new(app).item(&status_item);
    if let Some(v) = update {
        let item =
            MenuItemBuilder::with_id("update", format!("Update to Nimbus {v}…")).build(app)?;
        menu = menu.item(&item);
    }
    menu.separator()
        .item(&open)
        .item(&approvals)
        .item(&quick)
        .separator()
        .item(&connectors_submenu)
        .separator()
        .item(&settings)
        .separator()
        .item(&quit)
        .build()
}

/// Rebuilds the menu from the stored connectors and status. Like `apply_icon`, the read, the
/// build and `set_menu` run together on the main thread, so rebuilds apply one at a time and
/// the last one applied always read the latest state; the renderer's command and the
/// supervisor can no longer apply an older snapshot last. The locks are released before the
/// menu is built.
fn rebuild_menu(app: &AppHandle) -> tauri::Result<()> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Err(e) = rebuild_menu_now(&handle) {
            log::warn!("tray: menu rebuild failed: {e}");
        }
    })
}

/// The body of `rebuild_menu`; call only on the main thread.
fn rebuild_menu_now(app: &AppHandle) -> tauri::Result<()> {
    let Some(state) = app.try_state::<TrayMenuState>() else {
        return Ok(());
    };
    let items = state
        .connectors
        .lock()
        .map(|c| c.clone())
        .unwrap_or_default();
    let status = state.inputs.lock().ok().and_then(|i| i.status.clone());
    let update = state.available_update.lock().ok().and_then(|u| u.clone());
    let approvals = state.approvals_waiting.lock().map(|n| *n).unwrap_or(0);
    let menu = build_menu(app, &items, status.as_ref(), update.as_deref(), approvals)?;
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_menu(Some(menu))?;
    }
    Ok(())
}

/// Shows the icon `icon_choice` picks and the `tooltip` for the stored phase and renderer state. It runs on the
/// main thread, where the tray calls run inline, so the lock is held from the read through
/// `set_icon` without waiting on another thread, and applies run one at a time: the last one
/// applied always reads the latest pair.
fn apply_icon(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let (Some(state), Some(tray)) = (
            handle.try_state::<TrayMenuState>(),
            handle.tray_by_id(TRAY_ID),
        ) else {
            return;
        };
        let Ok(inputs) = state.inputs.lock() else {
            return;
        };
        // `Starting` before the supervisor's first snapshot.
        let phase = inputs.status.as_ref().map_or(Phase::Starting, |s| s.phase);
        let (kind, as_template) = icon_choice(phase, inputs.renderer, cfg!(target_os = "macos"));
        if let Ok(image) = Image::from_bytes(icon_bytes(kind)) {
            let _ = if as_template {
                tray.set_icon_templated(Some(image))
            } else {
                tray.set_icon(Some(image))
            };
        }
        let _ = tray.set_tooltip(Some(tooltip(phase, inputs.counts)));
    });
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

/// Stores the supervisor's snapshot. The menu is rebuilt only when the status line's text
/// changes (a rebuild can close an open menu), and the icon is re-applied when the phase
/// changes, so leaving `Failed` restores the renderer's icon at once.
pub fn set_status(app: &AppHandle, snapshot: &StateSnapshot) {
    let Some(state) = app.try_state::<TrayMenuState>() else {
        return;
    };
    let refresh = {
        let Ok(mut inputs) = state.inputs.lock() else {
            return;
        };
        let refresh = tray_refresh(inputs.status.as_ref(), snapshot);
        inputs.status = Some(snapshot.clone());
        refresh
    };
    if refresh.menu {
        if let Err(e) = rebuild_menu(app) {
            log::warn!("tray: menu rebuild failed: {e}");
        }
    }
    if refresh.icon {
        apply_icon(app);
    }
}

/// Shows (or, with `None`, removes) the tray's update item. Rebuilt only on a change, since a
/// rebuild can close an open menu.
pub fn set_available_update(app: &AppHandle, version: Option<String>) {
    let Some(state) = app.try_state::<TrayMenuState>() else {
        return;
    };
    let changed = match state.available_update.lock() {
        Ok(mut u) if *u != version => {
            *u = version;
            true
        }
        _ => false,
    };
    if changed {
        if let Err(e) = rebuild_menu(app) {
            log::warn!("tray: menu rebuild failed: {e}");
        }
    }
}

/// Shows how many proposals wait. Rebuilt only on a change, since a rebuild can close an open menu.
fn set_approvals_waiting(app: &AppHandle, waiting: u32) {
    let Some(state) = app.try_state::<TrayMenuState>() else {
        return;
    };
    let changed = match state.approvals_waiting.lock() {
        Ok(mut n) if *n != waiting => {
            *n = waiting;
            true
        }
        _ => false,
    };
    if changed {
        if let Err(e) = rebuild_menu(app) {
            log::warn!("tray: menu rebuild failed: {e}");
        }
    }
}

pub fn init_tray(app: &AppHandle) -> tauri::Result<()> {
    app.manage(TrayMenuState::new());
    let menu = build_menu(app, &[], None, None, 0)?;
    let (kind, as_template) = icon_choice(
        Phase::Starting,
        TrayIconState::Normal,
        cfg!(target_os = "macos"),
    );

    let icon = Image::from_bytes(icon_bytes(kind))?;
    let builder = TrayIconBuilder::with_id(TRAY_ID).menu(&menu);
    let builder = if as_template {
        builder.icon_templated(icon)
    } else {
        builder.icon(icon)
    };
    // Windows: a left click opens the dashboard; the menu stays on the right click.
    #[cfg(windows)]
    let builder = builder.show_menu_on_left_click(false);
    builder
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
            if let Ok(mut inputs) = state.inputs.lock() {
                inputs.renderer = change.icon;
                inputs.counts = change.counts;
            }
        }
        apply_icon(&app_for_listener);
    });

    let app_for_approvals = app.clone();
    app.listen("tray://approvals-waiting", move |event| {
        if let Ok(waiting) = serde_json::from_str::<u32>(event.payload()) {
            set_approvals_waiting(&app_for_approvals, waiting);
        }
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
