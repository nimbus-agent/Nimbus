#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Phase 9 slice 3e: `--cli` runs the bundled CLI before Tauri, GTK or single-instance start.
    if let Some(code) = app_lib::run_cli_if_requested() {
        std::process::exit(code);
    }
    app_lib::run();
}
