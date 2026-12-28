//! Titles, folders, start times and the activity badge of a row.

use super::*;

pub(super) fn request(store: &Store, request_id: &str) -> Option<PickSessionRequest> {
    match store.overlay.ui_request(request_id)? {
        UiRequest::PickSession(request) => Some(request.clone()),
        _ => None,
    }
}

/// Whether the user named the session; generated titles and subagent goals do not count (`hasSessionName`).
pub(super) fn has_name(info: &SessionInfo) -> bool {
    info.name
        .as_deref()
        .is_some_and(|name| !name.trim().is_empty())
        && info.name_source.is_none()
}

/// One line fit for a title (`cleanTitle`): controls gone, whitespace collapsed, at most `max` graphemes with `…`.
fn clean_title(text: &str, max: usize) -> String {
    let flat = crate::text::sanitize::sanitize_terminal_text(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let graphemes: Vec<&str> = flat.graphemes(true).collect();
    if graphemes.len() > max {
        format!(
            "{}{}",
            graphemes[..max.saturating_sub(1)].concat(),
            crate::theme::glyphs::set().ellipsis
        )
    } else {
        flat
    }
}

/// What a session is called (`sessionTitle`): its name, else its first prompt.
pub(super) fn title_of(info: &SessionInfo, max: usize) -> String {
    let name = info.name.as_deref().map(str::trim).unwrap_or_default();
    clean_title(
        if name.is_empty() {
            &info.first_message
        } else {
            name
        },
        max,
    )
}

/// The text a query searches (`getSessionSearchText` without the transcript, which the host does not send).
pub(super) fn search_text(info: &SessionInfo) -> String {
    format!(
        "{} {} {} {}",
        info.id,
        info.name.as_deref().unwrap_or_default(),
        info.first_message,
        info.cwd
    )
}

/// The checkout the host named for a folder (`checkoutText`), and the label its folder shows (`checkoutLabel`, without
/// the `(gone)` of a removed worktree).
pub(super) fn worktree_of(extras: Option<&SessionExtras>) -> Option<&str> {
    extras
        .and_then(|extras| extras.worktree.as_deref())
        .filter(|worktree| !worktree.is_empty())
}

pub(super) fn checkout_label(worktree: &str) -> &str {
    worktree.strip_suffix(" (gone)").unwrap_or(worktree)
}

/// A folder with its checkout before it when both fit `budget`, else the checkout alone (`folderColumn`).
pub(super) fn folder_column(folder: &str, checkout: Option<&str>, budget: usize) -> String {
    let Some(checkout) = checkout else {
        return folder.to_string();
    };
    let checkout = plain(checkout);
    let full = format!("{checkout} {folder}");
    if str_width(&full) <= budget {
        full
    } else {
        truncate(&checkout, budget.max(1)).into_owned()
    }
}

/// What a row and the preview show as the checkout: the host's reading of the folder, else the picker's extras.
pub(super) fn checkout_of(extras: &SessionExtras) -> Option<&str> {
    extras.worktree.as_deref().or(extras.checkout.as_deref())
}

pub(super) fn home_tilde(store: &Store, path: &str) -> String {
    crate::text::home_tilde(path, store.session.meta.home.as_deref())
}

/// Local calendar bucket of `modified` (`dateGroup`).
pub(super) fn day_bucket(modified_ms: f64, now_ms: f64) -> &'static str {
    match local_days_between(modified_ms, now_ms) {
        days if days <= 0 => "Today",
        1 => "Yesterday",
        days if days < 7 => "This week",
        _ => "Older",
    }
}

/// When a session started, as precise as its age needs (`formatStart`, 24-hour clock): `14:32` today, `Mon 14:32`
/// within the week, `Oct 21 14:32` this year, `Oct 21, 2025 14:32` before.
fn format_start(start_ms: f64, now_ms: f64) -> String {
    let at = civil_local(start_ms);
    let clock = format!("{:02}:{:02}", at.hour, at.minute);
    let days = local_days_between(start_ms, now_ms);
    if days <= 0 {
        return clock;
    }
    if days < 7 {
        return format!("{} {clock}", at.weekday_name());
    }
    if at.year == civil_local(now_ms).year {
        format!("{} {} {clock}", at.month_name(), at.day)
    } else {
        format!("{} {}, {} {clock}", at.month_name(), at.day, at.year)
    }
}

/// A known start: a valid date after the epoch (`knownStart`).
pub(super) fn known_start(info: &SessionInfo) -> Option<f64> {
    parse_iso_ms(&info.created).filter(|ms| *ms > 0.0)
}

/// `14:32 (1h 33m)` (`formatSessionTime`); empty when the start is unknown.
pub(super) fn session_time(info: &SessionInfo, modified: f64, now_ms: f64) -> String {
    let Some(created) = known_start(info) else {
        return String::new();
    };
    let span = format_duration_compact(duration_from_ms(modified - created));
    let start = format_start(created, now_ms);
    if span.is_empty() {
        start
    } else {
        format!("{start} ({span})")
    }
}

/// `(glyph, word, token)` of a live session's activity (`activityBadge`: the light's glyph and tone). The glyph is the
/// active mark set's state light, so an ASCII locale gets its ASCII marks.
/// The activity word is a light tone (`working`, `waiting`, `error`, `idle`) or a state word (`done`, `stopped`); both
/// go through the protocol's own parsers, never a private word table.
pub(super) fn activity_badge(activity: &str) -> (&'static str, String, Token) {
    use crate::protocol::LightTone;
    let state = match LightTone::parse(activity) {
        LightTone::Working => UiState::Running,
        LightTone::Waiting => UiState::Waiting,
        LightTone::Error => UiState::Failed,
        LightTone::Idle | LightTone::Other(_) => UiState::parse(activity),
    };
    let word = match state {
        UiState::Running => "working",
        UiState::Waiting => "needs you",
        UiState::Failed => "failed",
        UiState::Done => "done",
        UiState::Stopped => "stopped",
        UiState::Pending | UiState::Other(_) => "idle",
    };
    let state = match state {
        UiState::Other(_) => UiState::Pending,
        state => state,
    };
    let glyph = glyphs::light(&state);
    let token = crate::theme::effects::state_token(&state);
    (glyph, format!("{glyph} {word}"), token)
}
