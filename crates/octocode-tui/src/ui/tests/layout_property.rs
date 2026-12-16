//! Layout holds at every size a terminal can have: for every width 1..=200 and height 1..=60 the demo session draws
//! without panicking, no row is wider than the screen and the cursor, when shown, is on the screen.

use unicode_width::UnicodeWidthStr;

use super::*;

#[test]
fn every_size_draws_without_panic_overflow_or_a_cursor_off_screen() {
    for width in 1..=200u16 {
        for height in 1..=60u16 {
            let mut harness = Harness::new(demo_store(), width, height);
            harness.draw();
            let screen = harness.screen();
            for (row, text) in screen.lines().enumerate() {
                assert!(
                    UnicodeWidthStr::width(text) <= usize::from(width),
                    "{width}x{height} row {row} is wider than the screen: {text:?}"
                );
            }
            assert!(
                screen.lines().count() <= usize::from(height),
                "{width}x{height} draws more rows than it has"
            );
            if let Some(cursor) = harness.view.cursor {
                assert!(
                    cursor.position.x < width && cursor.position.y < height,
                    "{width}x{height} cursor at {:?} is off the screen",
                    cursor.position
                );
            }
        }
    }
}

#[test]
fn the_cursor_check_is_not_vacuous() {
    let mut harness = Harness::new(demo_store(), 80, 24);
    harness.draw();
    let cursor = harness.view.cursor.expect("the demo editor shows a cursor");
    assert!(cursor.position.y >= 12, "the editor sits in the lower half");
}
