//! Terminal and theme setup the client and the loop share.

use super::*;

/// A theme file's JSON (`--theme`), read once.
pub(super) fn read_theme_file(args: &Args) -> Option<Value> {
    let raw = std::fs::read_to_string(args.theme.as_deref()?).ok()?;
    serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')).ok()
}

/// Regular mode: erases the live area before another program takes the terminal (the next frame draws it again).
pub(super) fn erase_inline(inline: Option<&mut inline::Inline>) {
    if let Some(inline) = inline {
        let _ = crate::terminal::output::write_essential(&inline.erase());
    }
}

/// Whether bytes for the outer terminal go through tmux's passthrough: the host's multiplexer facts say tmux allows
/// it.
pub(super) fn tmux_passthrough(store: &Store) -> bool {
    let terminal = &store.session.meta.terminal;
    matches!(
        crate::clipboard::route(terminal.multiplexer_facts.as_ref()),
        crate::clipboard::Route::Tmux { passthrough: true }
    )
}

/// The colour mode the host resolved (`host.meta.terminal.colorMode`), else the one detected here.
fn color_mode(store: &Store, detected: ColorMode) -> ColorMode {
    store
        .session
        .meta
        .terminal
        .color_mode
        .as_deref()
        .and_then(ColorMode::from_host)
        .unwrap_or(detected)
}

/// The host's theme (`host.meta.theme.colors`), else `--theme`, else the embedded `octocode-dark`; with the text of a
/// host theme that did not load.
pub(super) fn build_theme(
    store: &Store,
    detected: ColorMode,
    theme_file: Option<&Value>,
) -> (Theme, Option<String>) {
    let mode = color_mode(store, detected);
    let mut failure = None;
    let host = store.session.meta.theme.as_ref().and_then(|host| {
        Theme::from_host(host, mode)
            .map_err(|error| failure = Some(format!("Invalid theme \"{}\": {error}", host.name)))
            .ok()
    });
    let theme = host
        .or_else(|| theme_file.and_then(|value| Theme::from_json(value, mode).ok()))
        .unwrap_or_else(|| Theme::octocode_dark(mode));
    (theme, failure)
}

/// Resolves a built-in theme name from settings (`octocode-light`, `octocode-dark`, `auto:<light>/<dark>`, etc.) before Node sends `host.meta`.
pub(super) fn read_initial_theme(name: Option<&str>, mode: ColorMode) -> Option<Theme> {
    let raw = name?.trim();
    if raw.is_empty() {
        return None;
    }
    let chosen = raw
        .strip_prefix("auto:")
        .and_then(|pair| pair.split_once('/'))
        .map_or(raw, |(_light, dark)| dark);
    Theme::builtin(chosen, mode)
}

/// The transcript as plain rows at `width`, for the main screen after exit (`fullscreenExitOutput: transcript`): the
/// last `EXIT_TRANSCRIPT_MAX_LINES` rows, after `EXIT_TRANSCRIPT_OMITTED` when there were more.
pub fn exit_transcript(store: &Store, theme: &Theme, width: u16) -> String {
    let ctx = ui::Ctx::new(store, theme, store.now, wall_ms());
    let mut rows: Vec<String> = Vec::new();
    let mut streams = ui::cells::StreamCaches::default();
    let mut previous: Option<&crate::store::Cell> = None;
    for cell in store.transcript.visible() {
        let layout = ui::cells::transcript_layout(cell, &ctx, width.max(1), &mut streams);
        if layout.lines.is_empty() {
            continue;
        }
        // The row between cells, as the transcript draws it.
        if previous.is_some_and(|prev| ui::cells::gap_after(prev, cell)) {
            rows.push(String::new());
        }
        previous = Some(cell);
        rows.extend(
            ui::cells::text_rows(&layout)
                .text
                .into_iter()
                .map(|row| row.trim_end().to_string()),
        );
    }
    let mut out = String::new();
    if rows.len() > EXIT_TRANSCRIPT_MAX_LINES {
        out.push_str(EXIT_TRANSCRIPT_OMITTED);
        out.push('\n');
    }
    for row in &rows[rows.len().saturating_sub(EXIT_TRANSCRIPT_MAX_LINES)..] {
        out.push_str(row);
        out.push('\n');
    }
    out
}

/// The decoder's timeouts from the host's settings.
pub(super) fn timing(store: &Store) -> Timing {
    let interaction = &store.session.meta.settings.interaction;
    Timing {
        escape: Duration::from_millis(interaction.esc_timeout_ms),
        paste: Duration::from_millis(interaction.paste_timeout_ms.max(1)),
    }
}

/// How ambiguous legacy bytes read with `keyboard` on.
pub(super) fn key_mode(keyboard: Keyboard) -> KeyMode {
    KeyMode {
        kitty: matches!(keyboard, Keyboard::Kitty(_)),
        windows_terminal: std::env::var_os("WT_SESSION").is_some()
            && ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]
                .iter()
                .all(|name| std::env::var_os(name).is_none()),
        vscode: std::env::var_os("TERM_PROGRAM").is_some_and(|program| program == "vscode"),
    }
}

/// The terminal's answers after startup: late replies to the startup queries, and the colour query asked again on
/// focus-in, which ends at its DA1 or after `probe::TIMEOUT`.
pub(super) struct Answers {
    pub(super) answers: probe::Answers,
    pub(super) colors_until: Option<Instant>,
}

impl Answers {
    /// Takes one reply; the colours when this ended a colour query.
    pub(super) fn take(&mut self, reply: &Reply, now: Instant) -> Option<TerminalColors> {
        self.answers.take(reply);
        if matches!(reply, Reply::DeviceAttributes { .. }) {
            self.colors_until = None;
            return Some(self.answers.colors());
        }
        self.expire(now)
    }

    /// The colours when the colour query ran out of time.
    pub(super) fn expire(&mut self, now: Instant) -> Option<TerminalColors> {
        let until = self.colors_until?;
        (until <= now).then(|| {
            self.colors_until = None;
            self.answers.colors()
        })
    }

    /// Asks the colours again (focus-in); the query to write.
    pub(super) fn ask_colors(&mut self, now: Instant) -> String {
        self.answers.complete = false;
        self.colors_until = Some(now + probe::TIMEOUT);
        probe::color_query()
    }
}

/// Turns the debug log on when the host named a file; a file that cannot be opened is one notice, and the log stays off.
pub(super) fn open_debug_log(store: &mut Store, path: Option<&std::path::Path>) {
    let Some(path) = path else { return };
    match crate::debug_log::DebugLog::open(path) {
        Ok(log) => store.debug = log,
        Err(error) => store.notice(
            NoticeLevel::Warning,
            format!("Debug log {} not opened: {error}", path.display()),
        ),
    }
}
