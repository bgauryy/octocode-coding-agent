//! Terminal capabilities from the environment (no queries here; the image probe is `ui::rich::image::probe`, and
//! images, hyperlinks and truecolor come from `host.meta.terminal`).
//!
//! What keyboard flags may be pushed (kitty flags 7 where
//! the terminal answers the query; press/repeat/release reports only where they are reliable: not in iTerm2, Ghostty,
//! VS Code under WSL, and in tmux only with `extended-keys` on and the csi-u format), multiplexer detection and the
//! environment kill switches. tmux is asked with a timeout (`QUERY_TIMEOUT`), so a hung server never blocks startup.
//! Desktop notifications are the host's: it picks the escape (and the tmux passthrough) and sends it as `notify`.
//! Source of truth: `packages/tui/src/multiplexer.ts`.

use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// How long one tmux query may take (`QUERY_TIMEOUT_MS`).
const QUERY_TIMEOUT: Duration = Duration::from_millis(500);

fn non_empty(value: Option<String>) -> bool {
    value.is_some_and(|value| !value.is_empty())
}

/// What the client may turn on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Caps {
    /// Push kitty keyboard flags (`OCTOCODE_TUI_KITTY=0` turns them off).
    pub kitty_keyboard: bool,
    /// Also request press/repeat/release reports.
    pub kitty_event_types: bool,
    /// Inside tmux, screen or zellij.
    pub multiplexer: bool,
    /// Inside a tmux session (`TMUX`): its passthrough wraps OSC sequences that must reach the outer terminal.
    pub tmux: bool,
    /// Any-motion mouse tracking (?1003) may be used for hover (`OCTOCODE_TUI_MOTION=0` turns it off). It is turned
    /// on only while something reacts to hover (`MouseModes::set_hover`), never at startup.
    pub any_motion: bool,
}

impl Default for Caps {
    fn default() -> Self {
        Self {
            kitty_keyboard: true,
            kitty_event_types: false,
            multiplexer: false,
            tmux: false,
            any_motion: true,
        }
    }
}

impl Caps {
    pub fn detect() -> Self {
        Self::detect_with(|name| std::env::var(name).ok(), tmux_option)
    }

    /// Detection from an environment; tmux is not queried (kitty event types stay off inside tmux).
    #[cfg(test)]
    pub fn detect_from(env: impl Fn(&str) -> Option<String>) -> Self {
        Self::detect_with(env, |_| None)
    }

    /// Detection from an environment and a tmux global option reader (`show-options -gv <name>`).
    pub fn detect_with(
        env: impl Fn(&str) -> Option<String>,
        tmux_option: impl Fn(&str) -> Option<String>,
    ) -> Self {
        let off = |name: &str| {
            env(name).is_some_and(|value| value == "0" || value.eq_ignore_ascii_case("false"))
        };
        // `detectMultiplexer`: session markers first, then the `TERM` prefix.
        let tmux = non_empty(env("TMUX"));
        let multiplexer = tmux
            || non_empty(env("STY"))
            || env("ZELLIJ").is_some()
            || env("TERM").is_some_and(|term| {
                let term = term.to_lowercase();
                term.starts_with("tmux") || term.starts_with("screen")
            });
        let program = env("TERM_PROGRAM").unwrap_or_default();
        let wsl = env("WSL_DISTRO_NAME").is_some() || env("WSL_INTEROP").is_some();
        let tmux_csi_u =
            tmux && matches!(
                tmux_option("extended-keys").as_deref().map(str::trim),
                Some("on" | "always")
            ) && tmux_option("extended-keys-format").is_some_and(|format| format.trim() == "csi-u");
        let event_types_unreliable = program == "iTerm.app"
            || program.eq_ignore_ascii_case("ghostty")
            || (program == "vscode" && wsl)
            || (multiplexer && !tmux_csi_u);
        Self {
            kitty_keyboard: !off("OCTOCODE_TUI_KITTY"),
            kitty_event_types: !off("OCTOCODE_TUI_KITTY") && !event_types_unreliable,
            multiplexer,
            tmux,
            // Bare pointer movement floods a multiplexer pane.
            any_motion: !multiplexer && !off("OCTOCODE_TUI_MOTION"),
        }
    }
}

/// Runs `tmux <args>` with stdin closed and a deadline: the trimmed output on success, `None` outside tmux, on
/// failure or after `QUERY_TIMEOUT` (the child is killed then).
pub(crate) fn tmux_query(args: &[&str]) -> Option<String> {
    std::env::var_os("TMUX").filter(|value| !value.is_empty())?;
    let mut child = Command::new("tmux")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + QUERY_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(2));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    if !status.success() {
        return None;
    }
    let mut out = String::new();
    child.stdout.take()?.read_to_string(&mut out).ok()?;
    Some(out.trim().to_string())
}

/// One tmux global option, or `None` outside tmux, on failure or without the option.
fn tmux_option(name: &str) -> Option<String> {
    tmux_query(&["show-options", "-gqv", name]).filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_string())
        }
    }

    #[test]
    fn no_motion_or_event_types_in_tmux() {
        let caps = Caps::detect_from(env(&[("TMUX", "/tmp/tmux-1/default,1,0")]));
        assert!(caps.multiplexer);
        assert!(caps.tmux);
        assert!(!caps.any_motion);
        assert!(!caps.kitty_event_types);
        let iterm = Caps::detect_from(env(&[("TERM_PROGRAM", "iTerm.app")]));
        assert!(!iterm.kitty_event_types);
        assert!(iterm.any_motion);
        let off = Caps::detect_from(env(&[("OCTOCODE_TUI_KITTY", "0")]));
        assert!(!off.kitty_keyboard);
        assert!(!off.kitty_event_types);
        // An empty marker is no session (`detectMultiplexer` reads them as truthy strings).
        let empty = Caps::detect_from(env(&[("TMUX", ""), ("STY", "")]));
        assert!(!empty.multiplexer && !empty.tmux && empty.any_motion);
        let zellij = Caps::detect_from(env(&[("ZELLIJ", "0")]));
        assert!(zellij.multiplexer && !zellij.any_motion && !zellij.tmux);
    }

    #[test]
    fn tmux_reports_event_types_only_with_csi_u_extended_keys() {
        let vars = env(&[("TMUX", "/tmp/tmux-1/default,1,0")]);
        let csi_u = Caps::detect_with(&vars, |name| match name {
            "extended-keys" => Some("on".to_string()),
            "extended-keys-format" => Some("csi-u".to_string()),
            _ => None,
        });
        assert!(csi_u.kitty_event_types);
        assert!(!csi_u.any_motion);
        let xterm_format = Caps::detect_with(&vars, |name| match name {
            "extended-keys" => Some("on".to_string()),
            "extended-keys-format" => Some("xterm".to_string()),
            _ => None,
        });
        assert!(!xterm_format.kitty_event_types);
        let keys_off = Caps::detect_with(&vars, |_| None);
        assert!(!keys_off.kitty_event_types);
        // Outside tmux the options are never asked.
        let outside = Caps::detect_with(env(&[("TERM", "screen")]), |_| Some("on".to_string()));
        assert!(!outside.kitty_event_types);
    }

    #[test]
    fn vscode_under_wsl_and_ghostty_skip_event_types() {
        let wsl = Caps::detect_from(env(&[
            ("TERM_PROGRAM", "vscode"),
            ("WSL_DISTRO_NAME", "Ubuntu"),
        ]));
        assert!(!wsl.kitty_event_types);
        assert!(wsl.kitty_keyboard);
        let code = Caps::detect_from(env(&[("TERM_PROGRAM", "vscode")]));
        assert!(code.kitty_event_types);
        let ghostty = Caps::detect_from(env(&[("TERM_PROGRAM", "ghostty")]));
        assert!(!ghostty.kitty_event_types);
        let screen = Caps::detect_from(env(&[("TERM", "screen-256color")]));
        assert!(screen.multiplexer && !screen.any_motion);
    }

    #[test]
    fn motion_kill_switch() {
        let caps = Caps::detect_from(env(&[("OCTOCODE_TUI_MOTION", "false")]));
        assert!(!caps.any_motion);
        assert!(caps.kitty_keyboard);
    }

    #[test]
    fn multiplexer_parity_and_cmux_native_surface() {
        // Matches `packages/common/src/multiplexer.ts`: TMUX, STY, ZELLIJ, or TERM=tmux*/screen*.
        for (k, v) in [
            ("TMUX", "/tmp/tmux-1/default,1,0"),
            ("STY", "1234.pts-0"),
            ("ZELLIJ", ""),
            ("TERM", "tmux-256color"),
            ("TERM", "screen.xterm-256color"),
        ] {
            let caps = Caps::detect_from(env(&[(k, v)]));
            assert!(caps.multiplexer, "{k}={v} must detect as multiplexer");
            assert!(!caps.any_motion, "{k}={v} must disable any_motion");
        }
        // cmux is a native Ghostty surface (`CMUX_WORKSPACE_ID`), not a stream multiplexer.
        let cmux = Caps::detect_from(env(&[
            ("TERM_PROGRAM", "ghostty"),
            ("CMUX_WORKSPACE_ID", "workspace:1"),
        ]));
        assert!(!cmux.multiplexer);
        assert!(!cmux.tmux);
        assert!(cmux.any_motion);
        assert!(!cmux.kitty_event_types);
    }
}
