mod app_log;
mod appimage_cli;
mod appimage_link;
mod appimage_link_exec;
mod approve_proposal;
mod autostart;
mod bench_marks;
mod bridge_notifications;
mod bridge_proof;
mod cli_link;
mod cli_link_exec;
mod data_import;
mod desktop_rollback;
mod desktop_rollback_db;
mod desktop_rollback_run;
mod desktop_rollback_suggest;
mod desktop_update;
mod desktop_update_run;
mod dialog_text;
mod first_launch;
mod gateway_bridge;
mod gateway_endpoint;
mod hitl_inbox;
mod hitl_popup;
mod ipc_proof;
mod profile_switch;
mod quick_query;
mod sidecar;
mod supervisor;
mod supervisor_cli;
mod supervisor_helpers;
mod supervisor_run;
mod tray;
mod update_request;
mod update_request_run;
mod window_life;

use first_launch::FirstLaunch;
use gateway_bridge::{connect_and_run, BridgeState, HitlInbox};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use update_request::UPDATE_REQUESTED_FLAG;
use window_life::{
    close_hides, intercept_exit, is_hidden_launch, should_show_on_second_instance, stop_on_exit,
};

pub use appimage_cli::run_cli_if_requested;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // First, so a second launch hands over to the running app before anything else starts.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if should_show_on_second_instance(&argv) {
                tray::focus_main(app);
            }
            if argv.iter().any(|a| a == UPDATE_REQUESTED_FLAG) {
                update_request_run::on_second_launch(app);
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        // Phase 9 slice 4a. Reached only through `desktop_update_run`'s commands: no `updater:*`
        // permission is granted to the renderer.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(BridgeState::new())
        .manage(HitlInbox::new())
        .manage(approve_proposal::ApproveTurn::default())
        .manage(data_import::ImportPick::default())
        .manage(profile_switch::ProfileSwitch::default())
        .manage(quick_query::HotkeyFailure::default())
        .manage(bench_marks::BenchMarks::from_process())
        .manage(desktop_update_run::DesktopUpdate::default())
        .manage(desktop_rollback_run::DesktopRollback::default())
        .invoke_handler(tauri::generate_handler![
            bench_marks::bench_paint,
            gateway_bridge::rpc_call,
            bridge_proof::gateway_connection_state,
            supervisor_run::supervisor_start,
            supervisor_run::supervisor_state,
            approve_proposal::approve_proposal,
            hitl_inbox::get_pending_hitl,
            gateway_bridge::hitl_resolved,
            tray::set_connectors_menu,
            quick_query::hotkey_failure,
            hitl_popup::open_hitl_popup,
            hitl_popup::close_hitl_popup,
            desktop_update_run::desktop_update_status,
            desktop_update_run::desktop_update_check,
            desktop_update_run::desktop_update_install,
            desktop_rollback_run::desktop_rollback_prepare,
            desktop_rollback_run::desktop_rollback_confirm,
            desktop_rollback_run::desktop_rollback_cancel,
            autostart::autostart_get,
            autostart::autostart_set,
            data_import::data_import_pick,
            data_import::data_import_run,
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if close_hides(window.label()) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            app.handle()
                .plugin(app_log::plugin(cfg!(debug_assertions)))?;
            tray::init_tray(app.handle())?;

            use tauri_plugin_global_shortcut::{
                Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState,
            };
            let handle_for_shortcut = app.handle().clone();
            let modifier = if cfg!(target_os = "macos") {
                Modifiers::SUPER | Modifiers::SHIFT
            } else {
                Modifiers::CONTROL | Modifiers::SHIFT
            };
            let shortcut = Shortcut::new(Some(modifier), Code::KeyN);
            if let Err(err) =
                app.global_shortcut()
                    .on_shortcut(shortcut, move |_app, _sh, event| {
                        if event.state == ShortcutState::Pressed {
                            let _ = crate::quick_query::spawn_or_focus(&handle_for_shortcut);
                        }
                    })
            {
                log::warn!("quick-query hotkey registration failed: {err}");
                app.state::<quick_query::HotkeyFailure>()
                    .record(err.to_string());
            }

            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // `main` starts hidden (tauri.conf.json); only a login launch leaves it that way.
            let hidden = is_hidden_launch(std::env::args());

            // Before the bridge task, so the supervisor hears its first `connected`. It boots
            // only once the first-launch step has finished (R-ORDER).
            supervisor_run::spawn(app.handle());

            let handle = app.handle().clone();
            let state = handle.state::<BridgeState>();
            let bridge_for_task = state.inner().clone();
            tauri::async_runtime::spawn(async move {
                // Phase 9 slice 3d: stop a headless gateway and take over `~/.local/bin` (macOS
                // release builds) before anything can start, reuse or connect to a gateway.
                let login_item = match first_launch::run(&handle).await {
                    FirstLaunch::Quit => {
                        update_request_run::refuse_at_first_launch_quit(&handle);
                        handle.exit(0);
                        return;
                    }
                    FirstLaunch::Proceed { login_item } => login_item,
                };
                // After the step, so the dashboard never opens behind its dialog (review I10),
                // and after the activation policy, so macOS shows it as an Accessory app.
                if !hidden {
                    tray::focus_main(&handle);
                }
                // Someone who only ran `nimbus update` has not asked for a login item; their next
                // normal start does the first-run step.
                if login_item && !std::env::args().any(|a| a == UPDATE_REQUESTED_FLAG) {
                    autostart::first_run(&handle);
                }
                // Phase 9 slice 4c-2b: finish or undo a rollback before any gateway starts, so the
                // gateway never opens an index that is about to move.
                desktop_rollback_run::recover_at_startup(&handle);
                supervisor_run::boot(&handle);
                update_request_run::at_startup(&handle);
                desktop_update_run::spawn_background_check(&handle);
                connect_and_run(handle, bridge_for_task).await;
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(on_run_event);
}

fn on_run_event(app: &AppHandle, event: RunEvent) {
    match event {
        // Sent without a code only when the last window was destroyed (`main` hides instead):
        // stop the gateway first. `quit` ends in `app.exit(0)`, which arrives with a code and is
        // let through.
        RunEvent::ExitRequested { code, api, .. } if intercept_exit(code) => {
            api.prevent_exit();
            let app = app.clone();
            tauri::async_runtime::spawn(async move { supervisor_run::quit(&app).await });
        }
        // An OS quit never sends ExitRequested: macOS Cmd+Q or logout (`applicationWillTerminate`)
        // and a Windows session end (tao's `WM_ENDSESSION`, which then calls
        // `std::process::exit`) arrive here directly. Stop the gateway, bounded, unless Quit
        // already did, it is a newer gateway, or the supervisor has not booted (R-PREBOOT: the
        // first-launch step's Quit leaves a headless gateway alone). A Linux logout that kills
        // the app with a signal never reaches this.
        RunEvent::Exit
            if stop_on_exit(
                supervisor_run::quit_started(),
                supervisor_run::booted(),
                supervisor_run::current_phase(app),
            ) =>
        {
            supervisor_run::stop_on_exit_blocking(app);
        }
        // A macOS relaunch from Finder or Spotlight arrives here, not at single-instance.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => tray::focus_main(app),
        _ => {}
    }
}
