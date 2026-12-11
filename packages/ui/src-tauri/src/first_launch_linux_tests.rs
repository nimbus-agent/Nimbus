//! The Linux step's pure decisions: outcome, dialog, `$APPIMAGE`, the CLI's state file.

use super::*;
use crate::appimage_link::LinuxSteps;

fn link() -> LinuxPlan {
    LinuxPlan::Link(LinuxSteps {
        stop_headless: false,
        remove_script_files: false,
        path_targets: vec![],
    })
}

#[test]
fn only_a_refusal_quits_and_shows_a_dialog() {
    let refuse = LinuxPlan::Refuse {
        installed: "14.0.0".to_string(),
    };
    assert_eq!(linux_outcome(&refuse), FirstLaunch::Quit);
    assert_eq!(
        linux_prompt(&refuse, "13.0.0"),
        Some(Prompt {
            title: REFUSAL_TITLE.to_string(),
            body: refusal_message("14.0.0", "13.0.0"),
            buttons: Buttons::Ok,
        })
    );
    for plan in [
        LinuxPlan::NotAppImage,
        LinuxPlan::UpToDate {
            path_targets: vec![],
        },
        LinuxPlan::LeaveForeign("nimbus"),
        LinuxPlan::LeaveNewerApp {
            appimage: PathBuf::from("/opt/N.AppImage"),
            version: "14.0.0".to_string(),
        },
        link(),
    ] {
        assert_eq!(linux_outcome(&plan), PROCEED, "{plan:?}");
        assert_eq!(linux_prompt(&plan, "13.0.0"), None, "{plan:?}");
    }
}

/// Unix: `/x` is not absolute on Windows.
#[cfg(unix)]
#[test]
fn appimage_is_taken_only_when_absolute() {
    assert_eq!(
        appimage_from(Some(OsString::from("/home/u/N.AppImage"))),
        Some(PathBuf::from("/home/u/N.AppImage"))
    );
    assert_eq!(appimage_from(Some(OsString::from("N.AppImage"))), None);
    assert_eq!(appimage_from(Some(OsString::new())), None);
    assert_eq!(appimage_from(None), None);
}

#[test]
fn the_state_file_follows_xdg_data_home_as_the_cli_does() {
    let home = Path::new("/home/u");
    assert_eq!(
        state_file_for(Some(OsString::from("/data")), home),
        PathBuf::from("/data/nimbus/gateway.json")
    );
    // An exported-but-empty variable reads as unset (`envNonEmpty` in paths.ts).
    assert_eq!(
        state_file_for(Some(OsString::new()), home),
        PathBuf::from("/home/u/.local/share/nimbus/gateway.json")
    );
    assert_eq!(
        state_file_for(None, home),
        PathBuf::from("/home/u/.local/share/nimbus/gateway.json")
    );
}
