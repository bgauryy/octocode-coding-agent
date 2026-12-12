use super::*;

#[test]
fn an_isolated_wheel_notch_moves_three_lines_and_a_fixed_setting_wins() {
    let mut wheel = WheelAccelerator::new(WheelLines::Auto, false);
    assert_eq!(wheel.next(1, 1_000.0), 3);
    assert_eq!(
        wheel.next(1, 1_500.0),
        3,
        "a slow second notch is isolated too"
    );
    let mut fixed = WheelAccelerator::new(WheelLines::Fixed(7), false);
    assert_eq!(fixed.next(-1, 0.0), 7);
    assert_eq!(
        WheelLines::from_setting(&serde_json::json!(4)),
        WheelLines::Fixed(4)
    );
    assert_eq!(
        WheelLines::from_setting(&serde_json::json!("auto")),
        WheelLines::Auto
    );
}

#[test]
fn faster_notches_move_more_and_the_frame_caps_at_24_lines() {
    let mut wheel = WheelAccelerator::new(WheelLines::Auto, false);
    assert_eq!(wheel.next(1, 1_000.0), 3);
    // 25 ms apart: four times a notch, at most 12.
    assert_eq!(wheel.next(1, 1_025.0), 12);
    let mut total = 0;
    for index in 0..10 {
        total += wheel.next(1, 2_000.0 + f64::from(index) * 20.0);
    }
    assert!(total > 0);
    let mut flood = WheelAccelerator::new(WheelLines::Auto, false);
    let moved: i64 = (0..40).map(|_| flood.next(1, 5_000.0)).sum();
    assert!(
        moved <= MAX_FRAME_LINES,
        "one frame moves at most 24: {moved}"
    );
    assert!(flood.has_pending());
    let (direction, later) = flood.take_pending(5_000.0 + 20.0);
    assert_eq!(direction, 1);
    assert!(later > 0 && later <= MAX_FRAME_LINES);
}

#[test]
fn a_direction_change_drops_held_back_lines() {
    let mut wheel = WheelAccelerator::new(WheelLines::Auto, false);
    for _ in 0..40 {
        wheel.next(1, 5_000.0);
    }
    assert!(wheel.has_pending());
    wheel.next(-1, 5_300.0);
    assert!(!wheel.has_pending() || wheel.pending_direction == -1);
}
