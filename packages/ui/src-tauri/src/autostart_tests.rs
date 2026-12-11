use super::*;

#[test]
fn first_launch_marks_before_anything_else() {
    assert_eq!(first_run_plan(false, None), FirstRunPlan::Mark);
}

#[test]
fn first_launch_enables_once_the_marker_is_written() {
    assert_eq!(
        first_run_plan(false, Some(true)),
        FirstRunPlan::MarkThenEnable
    );
}

#[test]
fn first_launch_whose_marker_write_failed_enables_nothing() {
    assert_eq!(first_run_plan(false, Some(false)), FirstRunPlan::Nothing);
}

#[test]
fn later_launches_do_nothing_whatever_the_write() {
    for write_ok in [None, Some(true), Some(false)] {
        assert_eq!(first_run_plan(true, write_ok), FirstRunPlan::Nothing);
    }
}
