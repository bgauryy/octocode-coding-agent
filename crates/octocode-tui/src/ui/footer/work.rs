//! What the session produced, as footer parts (`FooterState.outputs`, `sources`, `agents`, `changes`): files changed,
//! reports saved, sources consulted, subagents that ended, and isolated results waiting to merge. The host sends counts;
//! the forms, marks and the order parts leave in are decided here.

use crate::protocol::{FooterState, UiState};
use crate::theme::Token;
use crate::theme::effects::state_token;
use crate::theme::glyphs::{self, GlyphSet};

use super::fit::{Part, Spans};
use super::parts::{Paint, plain_row};

/// Priorities (smallest leaves first): above the hooks and actions, below the team count.
pub mod priority {
    pub const SOURCES: u16 = 36;
    pub const AGENTS: u16 = 38;
    pub const OUTPUTS: u16 = 42;
    pub const CHANGES: u16 = 43;
    /// A failed child is never the first thing to go.
    pub const AGENTS_FAILED: u16 = 47;
    /// A result waiting for the user holds until the floor of the line.
    pub const MERGE_READY: u16 = 89;
}

fn mark(set: &GlyphSet) -> &'static str {
    // `✓` (an artifact written, a file edited); ASCII `+`.
    set.state(&crate::protocol::UiState::Done)
}

/// `✓ 1 file (+181 −0)` for a single change bucket, `✓ 3 files +1 ~2 (+88 −12)` for mixed buckets, then `✓3 +88−12`, then `✓3`.
pub fn changes_part(paint: &Paint<'_>, state: &FooterState) -> Part {
    let Some(changes) = state.changes.as_ref() else {
        return Part::empty(priority::CHANGES);
    };
    let total = changes.added + changes.modified + changes.deleted;
    if total == 0 && changes.plus + changes.minus == 0 {
        return Part::empty(priority::CHANGES);
    }
    let set = glyphs::set();
    let minus = set.minus;
    let buckets: Vec<String> = [
        ("+", changes.added),
        ("~", changes.modified),
        (minus, changes.deleted),
    ]
    .iter()
    .filter(|(_, n)| *n > 0)
    .map(|(sign, n)| format!("{sign}{n}"))
    .collect();
    let lines = format!("+{} {minus}{}", changes.plus, changes.minus);
    let head = paint.span(state_token(&UiState::Done), mark(set));
    let files = format!(" {total} file{}", if total == 1 { "" } else { "s" });
    let line = |spans: Vec<(Token, String)>| -> Spans {
        std::iter::once(head.clone())
            .chain(
                spans
                    .into_iter()
                    .map(|(token, text)| paint.span(token, text)),
            )
            .collect()
    };
    let mut wide_spans = vec![(Token::Muted, files)];
    if buckets.len() >= 2 {
        wide_spans.push((Token::Dim, format!(" {}", buckets.join(" "))));
    }
    wide_spans.push((Token::Dim, format!(" ({lines})")));
    let wide = line(wide_spans);
    let middle = line(vec![
        (Token::Muted, total.to_string()),
        (
            Token::Dim,
            format!(" +{}{minus}{}", changes.plus, changes.minus),
        ),
    ]);
    let short = line(vec![(Token::Muted, total.to_string())]);
    Part::new(wide, priority::CHANGES)
        .middle(middle)
        .short(short)
        .details()
}

/// `✓ 3 saved · report.md`, then `✓ 3 saved`, then `✓3`.
pub fn outputs_part(paint: &Paint<'_>, state: &FooterState) -> Part {
    let Some(outputs) = state.outputs.as_ref().filter(|outputs| outputs.count > 0) else {
        return Part::empty(priority::OUTPUTS);
    };
    let set = glyphs::set();
    let head = paint.span(state_token(&UiState::Done), mark(set));
    let saved = vec![
        head.clone(),
        paint.span(Token::Muted, format!(" {} saved", outputs.count)),
    ];
    let wide = match outputs
        .last
        .as_deref()
        .map(plain_row)
        .filter(|last| !last.is_empty())
    {
        Some(last) => {
            let mut spans = saved.clone();
            spans.push(paint.span(Token::Dim, format!("{}{last}", glyphs::set().sep)));
            spans
        }
        None => saved.clone(),
    };
    Part::new(wide, priority::OUTPUTS)
        .middle(saved)
        .short(vec![
            head,
            paint.span(Token::Muted, outputs.count.to_string()),
        ])
        .details()
}

/// `▸ 12 web · 31 read · 4 mcp`, then `▸47` (the sum); the first thing to go.
pub fn sources_part(paint: &Paint<'_>, state: &FooterState) -> Part {
    let Some(sources) = state.sources.as_ref() else {
        return Part::empty(priority::SOURCES);
    };
    let sum = sources.web + sources.files + sources.mcp;
    if sum == 0 {
        return Part::empty(priority::SOURCES);
    }
    let head = paint.span(Token::Accent, glyphs::set().tool);
    let kinds = [
        (sources.web, "web"),
        (sources.files, "read"),
        (sources.mcp, "mcp"),
    ]
    .iter()
    .filter(|(n, _)| *n > 0)
    .map(|(n, kind)| format!("{n} {kind}"))
    .collect::<Vec<_>>()
    .join(glyphs::set().sep);
    Part::new(
        vec![head.clone(), paint.span(Token::Muted, format!(" {kinds}"))],
        priority::SOURCES,
    )
    .short(vec![head, paint.span(Token::Muted, sum.to_string())])
    .details()
}

/// `✓ 3 done ⊘ 1 stopped ✗ 1 failed`, then `✓3 ⊘1 ✗1`: the children that ended. A failure keeps its place. The live
/// count stays with the running status, which also counts jobs and queued work.
pub fn agents_part(paint: &Paint<'_>, state: &FooterState) -> Part {
    let Some(agents) = state.agents.as_ref() else {
        return Part::empty(priority::AGENTS);
    };
    if agents.done + agents.stopped + agents.failed == 0 {
        return Part::empty(priority::AGENTS);
    }
    let set = glyphs::set();
    let (done, stopped, failed) = (
        set.state(&UiState::Done),
        set.state(&UiState::Stopped),
        set.state(&UiState::Failed),
    );
    let bucket = |n: u32, glyph: &str, token: Token, word: Option<&str>| -> Spans {
        if n == 0 {
            return Vec::new();
        }
        let text = match word {
            Some(word) => format!("{glyph} {n} {word}"),
            None => format!("{glyph}{n}"),
        };
        vec![paint.span(token, text)]
    };
    let join = |buckets: [Spans; 3]| -> Spans {
        let mut out = Spans::new();
        for bucket in buckets.into_iter().filter(|bucket| !bucket.is_empty()) {
            if !out.is_empty() {
                out.push(paint.span(Token::Dim, " "));
            }
            out.extend(bucket);
        }
        out
    };
    let wide = join([
        bucket(agents.done, done, state_token(&UiState::Done), Some("done")),
        bucket(
            agents.stopped,
            stopped,
            state_token(&UiState::Stopped),
            Some("stopped"),
        ),
        bucket(
            agents.failed,
            failed,
            state_token(&UiState::Failed),
            Some("failed"),
        ),
    ]);
    let short = join([
        bucket(agents.done, done, state_token(&UiState::Done), None),
        bucket(
            agents.stopped,
            stopped,
            state_token(&UiState::Stopped),
            None,
        ),
        bucket(agents.failed, failed, state_token(&UiState::Failed), None),
    ]);
    let part = Part::new(
        wide,
        if agents.failed > 0 {
            priority::AGENTS_FAILED
        } else {
            priority::AGENTS
        },
    )
    .short(short)
    .details();
    if agents.failed > 0 { part.keep() } else { part }
}

/// Exact span forms `merge_part` emits for `ready > 0` (`wide`, `middle`, `short`).
pub fn merge_forms(ready: u32, set: &GlyphSet) -> [String; 3] {
    let head = set.subagent;
    [
        format!("{head} {ready} unmerged (/agents)"),
        format!("{head} {ready} unmerged"),
        format!("{head}{ready}"),
    ]
}

/// `◈ 1 unmerged (/agents)`, then `◈ 1 unmerged`, then `◈1`: isolated results to land via `/agents`.
pub fn merge_part(paint: &Paint<'_>, state: &FooterState) -> Part {
    let Some(ready) = state
        .agents
        .as_ref()
        .map(|agents| agents.merge_ready)
        .filter(|ready| *ready > 0)
    else {
        return Part::empty(priority::MERGE_READY);
    };
    let [wide, middle, short] = merge_forms(ready, glyphs::set());
    Part::new(vec![paint.span(Token::Accent, wide)], priority::MERGE_READY)
        .middle(vec![paint.span(Token::Accent, middle)])
        .short(vec![paint.span(Token::Accent, short)])
        .keep()
        .details()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{
        ActivityLight, FooterAgents, FooterChanges, FooterOutputs, FooterSources, StatusEntry,
        TokenTotals,
    };
    use crate::text::line_width;
    use crate::theme::{ColorMode, Theme};
    use crate::ui::footer::rows::{FooterView, build};

    fn view() -> FooterView {
        FooterView {
            state: FooterState {
                model: Some("claude".to_string()),
                usage: TokenTotals::default(),
                changes: Some(FooterChanges {
                    added: 1,
                    modified: 2,
                    deleted: 0,
                    plus: 88,
                    minus: 12,
                }),
                outputs: Some(FooterOutputs {
                    count: 3,
                    last: Some("report.md".to_string()),
                }),
                sources: Some(FooterSources {
                    web: 12,
                    files: 31,
                    mcp: 4,
                }),
                agents: Some(FooterAgents {
                    live: 1,
                    done: 3,
                    failed: 1,
                    stopped: 0,
                    merge_ready: 1,
                }),
                ..FooterState::default()
            },
            light: ActivityLight {
                tone: crate::protocol::LightTone::Idle,
                state: crate::protocol::UiState::Pending,
                label: "idle".to_string(),
            },
            busy: false,
            cwd: "/Users/me/app".to_string(),
            home: Some("/Users/me".to_string()),
            session_name: None,
        }
    }

    fn row_one(view: &FooterView, width: u16) -> String {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let paint = Paint {
            theme: &theme,
            screen_reader: false,
            animate: false,
            focused: true,
            wall_ms: 1_000.0,
            done_since_ms: None,
        };
        let statuses: [StatusEntry; 0] = [];
        let lines = build(&paint, view, Some("main"), &statuses, width);
        assert!(
            lines
                .iter()
                .all(|line| line_width(line) <= usize::from(width))
        );
        lines[0]
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect()
    }

    #[test]
    fn the_session_work_reads_at_every_width() {
        let view = view();
        let wide = row_one(&view, 160);
        for want in [
            "✓ 3 files +1 ~2 (+88 −12)",
            "✓ 3 saved · report.md",
            "✓ 3 done ✗ 1 failed",
            "◈ 1 unmerged (/agents)",
            "▸ 12 web · 31 read · 4 mcp",
        ] {
            assert!(wide.contains(want), "{want:?} in {wide:?}");
        }
        println!("160: {wide}");
        println!("120: {}", row_one(&view, 120));
        println!(" 80: {}", row_one(&view, 80));
        println!(" 40: {}", row_one(&view, 40));
        // Narrow: what the user must act on stays, the research counts go first.
        let narrow = row_one(&view, 40);
        assert!(narrow.contains('◈'), "{narrow:?}");
        assert!(!narrow.contains("web"), "{narrow:?}");
    }

    #[test]
    fn single_bucket_changes_omit_redundant_bucket_stutter() {
        let mut view = view();
        view.state.changes = Some(FooterChanges {
            added: 1,
            modified: 0,
            deleted: 0,
            plus: 181,
            minus: 0,
        });
        let one = row_one(&view, 160);
        assert!(one.contains("✓ 1 file (+181 −0)"), "{one:?}");
        assert!(!one.contains("1 file +1"), "{one:?}");

        view.state.changes = Some(FooterChanges {
            added: 0,
            modified: 3,
            deleted: 0,
            plus: 181,
            minus: 12,
        });
        let same_kind = row_one(&view, 160);
        assert!(same_kind.contains("✓ 3 files (+181 −12)"), "{same_kind:?}");
        assert!(!same_kind.contains("3 files ~3"), "{same_kind:?}");
    }

    #[test]
    fn a_failed_child_and_a_merge_ready_result_outlast_the_rest() {
        let mut view = view();
        view.state.changes = None;
        view.state.outputs = None;
        view.state.sources = None;
        let tight = row_one(&view, 34);
        assert!(tight.contains('✗'), "{tight:?}");
        assert!(tight.contains('◈'), "{tight:?}");
    }

    #[test]
    fn nothing_is_drawn_for_a_session_that_did_nothing() {
        let mut view = view();
        view.state.changes = Some(FooterChanges::default());
        view.state.outputs = Some(FooterOutputs::default());
        view.state.sources = Some(FooterSources::default());
        view.state.agents = Some(FooterAgents {
            live: 2,
            ..FooterAgents::default()
        });
        let row = row_one(&view, 120);
        for absent in ["file", "saved", "▸", "done", "unmerged", "◈"] {
            assert!(!row.contains(absent), "{absent:?} in {row:?}");
        }
    }

    #[test]
    fn stopped_agents_appear_with_stopped_glyph_and_token() {
        let mut view = view();
        view.state.agents = Some(FooterAgents {
            live: 0,
            done: 2,
            stopped: 1,
            failed: 0,
            merge_ready: 0,
        });
        let wide = row_one(&view, 160);
        assert!(wide.contains("✓ 2 done ⊘ 1 stopped"), "{wide:?}");
    }

    #[test]
    fn the_ascii_set_keeps_every_state_distinct() {
        let view = view();
        let row = glyphs::with_ascii(|| row_one(&view, 160));
        println!("ascii: {row}");
        assert!(row.is_ascii(), "{row:?}");
        for want in [
            "3 files +1 ~2 (+88 -12)",
            "3 saved",
            "3 done",
            "1 failed",
            "& 1 unmerged (/agents)",
        ] {
            assert!(row.contains(want), "{want:?} in {row:?}");
        }
        assert!(!row.contains("✓") && !row.contains("◈"));
    }

    #[test]
    fn the_worktree_status_is_drawn_on_the_second_line() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let paint = Paint {
            theme: &theme,
            screen_reader: false,
            animate: false,
            focused: true,
            wall_ms: 1_000.0,
            done_since_ms: None,
        };
        let statuses = [StatusEntry {
            key: "worktree".to_string(),
            text: "worktree feat-x · +2 agents in 2 worktrees".to_string(),
            tone: None,
        }];
        let lines = build(&paint, &view(), Some("main"), &statuses, 160);
        let text: String = lines
            .iter()
            .flat_map(|line| line.spans.iter().map(|span| span.content.as_ref()))
            .collect();
        assert!(text.contains("worktree feat-x"), "{text:?}");
    }
}
