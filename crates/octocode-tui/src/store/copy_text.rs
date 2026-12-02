//! The texts of copy and mouse notices: how much was copied, how to select with the terminal instead, and what
//! turning mouse capture on or off means. Pure text; the reducer puts them in notices.

use crate::keymap::{KeyPlatform, format_key_text};

/// `n` with thousands separators (`toLocaleString("en-US")`).
fn grouped(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (index, ch) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// How much text there is, as a copy confirmation says it: `3 lines · 1,204 chars`, or `12 chars` for one line.
pub fn copied_amount(text: &str) -> String {
    let characters = text.chars().count();
    let chars = format!(
        "{} {}",
        grouped(characters),
        if characters == 1 { "char" } else { "chars" }
    );
    let lines = text.matches('\n').count() + 1;
    if lines > 1 {
        format!("{} lines · {chars}", grouped(lines))
    } else {
        chars
    }
}

/// The modifier that makes the terminal select while the screen holds the mouse. Most terminals take Shift; on
/// macOS iTerm2 and VS Code take Option and Terminal.app takes Fn. `term_program` is unknown to this client (the
/// host owns detection), so macOS falls back to Shift there.
pub fn native_selection_modifier(
    platform: Option<&str>,
    term_program: Option<&str>,
) -> &'static str {
    if platform != Some("darwin") {
        return "shift";
    }
    match term_program {
        Some("iTerm.app" | "vscode") => "option",
        Some("Apple_Terminal") => "fn",
        _ => "shift",
    }
}

/// The mouse toggle as hints write it (`formatKeyText`: lowercase, `option` for `alt` on macOS); `None` when unbound.
fn toggle_key_text(toggle_key: Option<&str>, platform: Option<&str>) -> Option<String> {
    toggle_key
        .filter(|key| !key.is_empty())
        .map(|key| format_key_text(key, KeyPlatform::from_host(platform)))
}

/// The hint the first copy of a screen carries: how to select with the terminal instead. `toggle_key` is the first
/// key bound to the mouse toggle, as a key id.
pub fn terminal_selection_hint(
    toggle_key: Option<&str>,
    platform: Option<&str>,
    term_program: Option<&str>,
) -> String {
    let toggle_key = toggle_key_text(toggle_key, platform);
    let toggle_key = toggle_key.as_deref();
    if platform == Some("darwin") && term_program == Some("vscode") {
        return format!(
            "{} or option+drag (needs macOptionClickForcesSelection): select with your terminal",
            toggle_key.unwrap_or("Mouse toggle")
        );
    }
    let key = toggle_key
        .map(|key| format!("{key} or "))
        .unwrap_or_default();
    format!(
        "{key}{}+drag: select with your terminal",
        native_selection_modifier(platform, term_program)
    )
}

/// The notice after the mouse was taken from the terminal or handed back to it.
pub fn mouse_capture_message(
    captured: bool,
    toggle_key: Option<&str>,
    platform: Option<&str>,
    term_program: Option<&str>,
) -> String {
    if captured {
        let modifier = native_selection_modifier(platform, term_program);
        let needs = if platform == Some("darwin") && term_program == Some("vscode") {
            " (needs macOptionClickForcesSelection)"
        } else {
            ""
        };
        return format!(
            "Mouse on: the wheel scrolls here, dragging selects and copies · {modifier}+drag{needs} selects with your terminal"
        );
    }
    let key = toggle_key_text(toggle_key, platform)
        .map(|key| format!(" · {key} turns it back on"))
        .unwrap_or_default();
    format!("Mouse off: select, copy and scroll with your terminal{key}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describes_the_copied_amount_with_separators() {
        assert_eq!(copied_amount("a"), "1 char");
        assert_eq!(copied_amount("hello"), "5 chars");
        assert_eq!(copied_amount("a\nb\nc"), "3 lines · 5 chars");
        assert_eq!(copied_amount(&"x".repeat(1_204)), "1,204 chars");
        assert_eq!(copied_amount(&"日".repeat(3)), "3 chars");
        assert_eq!(grouped(1_234_567), "1,234,567");
    }

    #[test]
    fn the_modifier_and_hints_follow_the_platform() {
        assert_eq!(native_selection_modifier(Some("linux"), None), "shift");
        assert_eq!(
            native_selection_modifier(Some("darwin"), Some("iTerm.app")),
            "option"
        );
        assert_eq!(
            native_selection_modifier(Some("darwin"), Some("Apple_Terminal")),
            "fn"
        );
        assert_eq!(native_selection_modifier(Some("darwin"), None), "shift");
        assert_eq!(
            terminal_selection_hint(Some("alt+m"), Some("linux"), None),
            "alt+m or shift+drag: select with your terminal"
        );
        assert_eq!(
            terminal_selection_hint(None, Some("darwin"), Some("vscode")),
            "Mouse toggle or option+drag (needs macOptionClickForcesSelection): select with your terminal"
        );
        assert_eq!(
            mouse_capture_message(true, Some("alt+m"), Some("linux"), None),
            "Mouse on: the wheel scrolls here, dragging selects and copies · shift+drag selects with your terminal"
        );
        assert_eq!(
            mouse_capture_message(false, Some("alt+m"), None, None),
            "Mouse off: select, copy and scroll with your terminal · alt+m turns it back on"
        );
        assert_eq!(
            mouse_capture_message(false, None, None, None),
            "Mouse off: select, copy and scroll with your terminal"
        );
        // The toggle prints as hints print keys: `option` for `alt` on macOS.
        assert_eq!(
            terminal_selection_hint(Some("alt+m"), Some("darwin"), None),
            "option+m or shift+drag: select with your terminal"
        );
        assert_eq!(
            mouse_capture_message(false, Some("alt+m"), Some("darwin"), None),
            "Mouse off: select, copy and scroll with your terminal · option+m turns it back on"
        );
    }
}
