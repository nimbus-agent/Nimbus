use super::*;

#[test]
fn connection_event_maps_connected_and_disconnected() {
    assert_eq!(connection_event("\"connected\""), Some(Event::Connected));
    assert_eq!(
        connection_event("\"disconnected\""),
        Some(Event::Disconnected)
    );
    assert_eq!(connection_event("\"connecting\""), None);
    assert_eq!(connection_event("connected"), None);
}

#[test]
fn version_from_reply_needs_a_string_version() {
    assert_eq!(
        version_from_reply(Ok(json!({ "version": "12.3.0" }))),
        Ok("12.3.0".to_string())
    );
    assert!(version_from_reply(Ok(json!({ "version": 12 }))).is_err());
    assert!(version_from_reply(Ok(json!({}))).is_err());
    assert_eq!(
        version_from_reply(Err("ERR_TIMEOUT".into())),
        Err("ERR_TIMEOUT".to_string())
    );
}

/// An update's stop reads what the runner recorded last, and a new one starts without a failure.
#[test]
fn the_update_signal_keeps_the_last_failure() {
    let signal = UpdateStopSignal::default();
    assert_eq!(signal.failure(), None);
    signal.set_failure(Some("an approved change is still running".into()));
    assert_eq!(
        signal.failure().as_deref(),
        Some("an approved change is still running")
    );
    signal.set_failure(None);
    assert_eq!(signal.failure(), None);
}

#[test]
fn only_the_first_quit_proceeds() {
    let life = Mutex::new(Life::default());
    assert!(first_quit_in(&life));
    assert!(!first_quit_in(&life));
    assert!(!first_quit_in(&life));
}

/// M4: a quit and `boot` never both win. Once a quit has started, boot changes nothing and
/// sends nothing; a boot that won is seen by the quit that follows.
#[test]
fn boot_after_quit_sends_nothing() {
    let life = Mutex::new(Life::default());
    assert!(first_quit_in(&life));
    let mut sent = false;
    assert!(!boot_in(&life, || sent = true));
    assert!(!sent);
    assert!(!lock_life(&life).booted);
}

#[test]
fn quit_after_boot_sees_the_boot() {
    let life = Mutex::new(Life::default());
    let mut sent = false;
    assert!(boot_in(&life, || sent = true));
    assert!(sent);
    assert!(first_quit_in(&life));
    assert!(quit_sends_stop(lock_life(&life).booted));
}

#[test]
fn action_gen_reads_every_gen_carrying_action() {
    let d = Duration::ZERO;
    assert_eq!(action_gen(&Action::RunStart { gen: 1, after: d }), Some(1));
    assert_eq!(action_gen(&Action::RunStop { gen: 2 }), Some(2));
    assert_eq!(action_gen(&Action::CheckVersion { gen: 3 }), Some(3));
    assert_eq!(
        action_gen(&Action::ArmConnectTimeout { gen: 4, after: d }),
        Some(4)
    );
    assert_eq!(action_gen(&Action::ArmStable { gen: 5, after: d }), Some(5));
    assert_eq!(action_gen(&Action::Exit), None);
    assert_eq!(action_gen(&Action::Stopped { ran_stop: true }), None);
    assert_eq!(action_gen(&Action::None), None);
}
