use super::*;

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

fn snap(phase: Phase, gateway_version: Option<&str>) -> StateSnapshot {
    StateSnapshot {
        phase,
        log_path: None,
        gateway_version: gateway_version.map(str::to_string),
        app_version: "12.3.0".to_string(),
        detail: None,
        failed_starts: 0,
        stable: false,
    }
}

#[test]
fn hidden_flag_detected() {
    assert!(is_hidden_launch(args(&["Nimbus.exe", "--hidden"])));
    assert!(!is_hidden_launch(args(&["Nimbus.exe"])));
    assert!(!is_hidden_launch(Vec::<String>::new()));
}

#[test]
fn hidden_flag_exact_match_only() {
    assert!(!is_hidden_launch(args(&["Nimbus.exe", "--hidden=1"])));
    assert!(!is_hidden_launch(args(&["Nimbus.exe", "--HIDDEN"])));
    assert!(!is_hidden_launch(args(&["Nimbus.exe", "-hidden"])));
}

#[test]
fn second_instance_hidden_does_not_show() {
    assert!(!should_show_on_second_instance(&args(&[
        "Nimbus.exe",
        "--hidden"
    ])));
}

#[test]
fn second_instance_plain_shows() {
    assert!(should_show_on_second_instance(&args(&["Nimbus.exe"])));
    assert!(should_show_on_second_instance(&args(&[
        "Nimbus.exe",
        "--hidden=1"
    ])));
}

#[test]
fn status_label_running_with_and_without_version() {
    assert_eq!(
        status_label(&snap(Phase::Running, Some("12.3.0"))),
        "Gateway running (v12.3.0)"
    );
    assert_eq!(status_label(&snap(Phase::Running, None)), "Gateway running");
}

#[test]
fn status_label_starting_and_checking() {
    assert_eq!(
        status_label(&snap(Phase::Starting, None)),
        "Gateway starting…"
    );
    assert_eq!(
        status_label(&snap(Phase::Checking, Some("12.3.0"))),
        "Gateway starting…"
    );
}

#[test]
fn status_label_failed() {
    assert_eq!(
        status_label(&snap(Phase::Failed, None)),
        "Gateway stopped — open Nimbus for details"
    );
}

#[test]
fn status_label_newer_gateway() {
    assert_eq!(
        status_label(&snap(Phase::NewerGateway, Some("13.0.0"))),
        "Newer gateway running (v13.0.0)"
    );
    assert_eq!(
        status_label(&snap(Phase::NewerGateway, None)),
        "Newer gateway running"
    );
}

#[test]
fn status_label_stopping() {
    assert_eq!(status_label(&snap(Phase::Stopping, None)), "Stopping…");
}

#[test]
fn status_line_before_the_first_snapshot_reads_starting() {
    assert_eq!(status_line(None), "Gateway starting…");
    assert_eq!(status_line(Some(&snap(Phase::Stopping, None))), "Stopping…");
}

#[test]
fn tray_refresh_rebuilds_the_menu_only_when_the_label_changes() {
    let running = snap(Phase::Running, Some("12.3.0"));
    let mut with_detail = running.clone();
    with_detail.detail = Some("something".to_string());
    with_detail.log_path = Some("/tmp/gateway.log".to_string());
    assert_eq!(
        tray_refresh(Some(&running), &with_detail),
        TrayRefresh {
            menu: false,
            icon: false
        }
    );
    assert_eq!(
        tray_refresh(Some(&running), &snap(Phase::Running, Some("12.4.0"))),
        TrayRefresh {
            menu: true,
            icon: false
        }
    );
}

#[test]
fn tray_refresh_reapplies_the_icon_when_the_phase_changes() {
    // Starting and Checking share a label but not a phase.
    assert_eq!(
        tray_refresh(
            Some(&snap(Phase::Starting, None)),
            &snap(Phase::Checking, None)
        ),
        TrayRefresh {
            menu: false,
            icon: true
        }
    );
    assert_eq!(
        tray_refresh(
            Some(&snap(Phase::Running, None)),
            &snap(Phase::Failed, None)
        ),
        TrayRefresh {
            menu: true,
            icon: true
        }
    );
}

#[test]
fn tray_refresh_first_snapshot() {
    // The initial menu already reads "Gateway starting…".
    assert_eq!(
        tray_refresh(None, &snap(Phase::Starting, None)),
        TrayRefresh {
            menu: false,
            icon: true
        }
    );
    assert!(tray_refresh(None, &snap(Phase::Running, None)).menu);
}

#[test]
fn only_main_hides_on_close() {
    assert!(close_hides("main"));
    assert!(!close_hides("quick-query"));
    assert!(!close_hides("hitl-popup"));
    assert!(!close_hides("Main"));
}

#[test]
fn intercept_exit_only_for_os_initiated_exits() {
    assert!(intercept_exit(None));
    assert!(!intercept_exit(Some(0)));
    assert!(!intercept_exit(Some(i32::MAX)));
}

#[test]
fn stop_on_exit_only_without_quit_and_never_for_a_newer_gateway() {
    for phase in [
        None,
        Some(Phase::Starting),
        Some(Phase::Checking),
        Some(Phase::Running),
        Some(Phase::Failed),
    ] {
        assert!(stop_on_exit(false, true, phase), "{phase:?}");
        assert!(!stop_on_exit(true, true, phase), "{phase:?}");
    }
    assert!(!stop_on_exit(false, true, Some(Phase::NewerGateway)));
    assert!(!stop_on_exit(true, true, Some(Phase::NewerGateway)));
    assert!(!stop_on_exit(true, true, Some(Phase::Stopping)));
}

/// R-PREBOOT: before `boot` the supervisor owns no gateway, so an exit (a refusal's or a move
/// dialog's Quit) never runs `nimbus stop` against the headless one it left alone.
#[test]
fn no_stop_on_exit_before_boot() {
    for phase in [
        None,
        Some(Phase::Starting),
        Some(Phase::Checking),
        Some(Phase::Running),
        Some(Phase::Failed),
        Some(Phase::NewerGateway),
        Some(Phase::Stopping),
    ] {
        assert!(!stop_on_exit(false, false, phase), "{phase:?}");
        assert!(!stop_on_exit(true, false, phase), "{phase:?}");
    }
}

#[test]
fn stop_on_exit_after_boot_except_for_a_newer_gateway() {
    assert!(stop_on_exit(false, true, Some(Phase::Starting)));
    assert!(!stop_on_exit(false, true, Some(Phase::NewerGateway)));
}

#[test]
fn quit_sends_stop_only_after_boot() {
    assert!(!quit_sends_stop(false));
    assert!(quit_sends_stop(true));
}

#[test]
fn icon_choice_failed_is_red_without_template_on_every_os() {
    for renderer in [
        TrayIconState::Normal,
        TrayIconState::Amber,
        TrayIconState::Red,
    ] {
        for is_macos in [true, false] {
            assert_eq!(
                icon_choice(Phase::Failed, renderer, is_macos),
                (IconKind::Red, false)
            );
        }
    }
}

#[test]
fn icon_choice_running_follows_the_renderer() {
    for is_macos in [true, false] {
        assert_eq!(
            icon_choice(Phase::Running, TrayIconState::Amber, is_macos),
            (IconKind::Amber, false)
        );
        assert_eq!(
            icon_choice(Phase::Running, TrayIconState::Red, is_macos),
            (IconKind::Red, false)
        );
    }
    assert_eq!(
        icon_choice(Phase::Running, TrayIconState::Normal, false),
        (IconKind::Normal, false)
    );
}

#[test]
fn icon_choice_macos_normal_is_the_template() {
    for phase in [
        Phase::Starting,
        Phase::Checking,
        Phase::Running,
        Phase::NewerGateway,
        Phase::Stopping,
    ] {
        assert_eq!(
            icon_choice(phase, TrayIconState::Normal, true),
            (IconKind::Template, true)
        );
    }
}

fn counts(red: u32, amber: u32, pending: u32) -> TrayCounts {
    TrayCounts {
        red,
        amber,
        pending,
    }
}

#[test]
fn tooltip_is_plain_when_nothing_needs_the_owner() {
    assert_eq!(tooltip(Phase::Running, TrayCounts::default()), "Nimbus");
    assert_eq!(tooltip(Phase::Starting, TrayCounts::default()), "Nimbus");
}

#[test]
fn tooltip_names_a_stopped_gateway_even_when_connectors_are_already_red() {
    assert_eq!(
        tooltip(Phase::Failed, counts(3, 1, 2)),
        "Nimbus — gateway stopped"
    );
}

#[test]
fn tooltip_counts_connectors_and_approvals_with_plurals() {
    assert_eq!(
        tooltip(Phase::Running, counts(3, 0, 0)),
        "Nimbus — 3 connectors need attention"
    );
    assert_eq!(
        tooltip(Phase::Running, counts(1, 1, 1)),
        "Nimbus — 1 connector needs attention · 1 connector degraded · 1 approval pending"
    );
    assert_eq!(
        tooltip(Phase::Running, counts(0, 2, 4)),
        "Nimbus — 2 connectors degraded · 4 approvals pending"
    );
}

#[test]
fn tray_counts_parse_the_renderer_payload_and_default_missing_fields() {
    let full: TrayCounts = serde_json::from_str(r#"{"icon":"red","badge":2,"red":3,"amber":1}"#)
        .expect("a full payload parses");
    assert_eq!(full, counts(3, 1, 2));
    let old: TrayCounts =
        serde_json::from_str(r#"{"icon":"normal","badge":0}"#).expect("an older payload parses");
    assert_eq!(old, TrayCounts::default());
}

#[test]
fn approvals_label_counts_only_when_something_waits() {
    assert_eq!(approvals_label(0), "Approvals");
    assert_eq!(approvals_label(1), "Approvals (1)");
    assert_eq!(approvals_label(12), "Approvals (12)");
}

#[test]
fn connector_label_shows_the_name_and_the_health_in_words() {
    assert_eq!(
        connector_label("Google Drive", "healthy"),
        "● Google Drive — healthy"
    );
    assert_eq!(
        connector_label("GitHub", "rate_limited"),
        "◐ GitHub — rate limited"
    );
    assert_eq!(connector_label("Slack", "degraded"), "◐ Slack — degraded");
    assert_eq!(
        connector_label("Jira", "unauthenticated"),
        "○ Jira — unauthenticated"
    );
    assert_eq!(connector_label("Gmail", "error"), "○ Gmail — error");
    assert_eq!(connector_label("Readwise", "paused"), "· Readwise — paused");
}

#[test]
fn connector_label_keeps_an_ampersand_in_a_name() {
    assert_eq!(
        connector_label("Notes & Tasks", "healthy"),
        "● Notes && Tasks — healthy"
    );
}
