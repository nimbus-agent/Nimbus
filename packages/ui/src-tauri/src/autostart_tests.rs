use super::*;

#[test]
fn first_run_enables_when_no_marker() {
    assert_eq!(first_run_action(false), FirstRun::EnableAndMark);
}

#[test]
fn first_run_nothing_when_marker() {
    assert_eq!(first_run_action(true), FirstRun::Nothing);
}

#[test]
fn enables_only_after_the_marker_is_written() {
    assert!(should_enable_after_mark(true));
    assert!(!should_enable_after_mark(false));
}
