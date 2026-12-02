//! The wake row (`octocode/ui/wake-row.ts`): one muted summary per woken batch, `⚡ woke · <label> · +N more`, cut to
//! the width; a click shows each event's route and JSON payload. The host sends the batch as the `octocode-wake`
//! activity with `data.events` (`core/wake-entry.ts`).
//!

use ratatui::text::{Line, Span};
use serde_json::Value;

use super::notice::{blank, sanitize, spaces, with_pad};
use super::{CellLayout, CellRegion, expanded};
use crate::protocol::Activity;
use crate::store::Cell;
use crate::text::{WrapOptions, str_width, truncate, wrap_plain};
use crate::theme::Token;
use crate::ui::component::Ctx;
use crate::ui::interact::Target;

const MARK: &str = "\u{26A1} woke";

/// One event of a batch (`WakeLine`).
#[derive(Debug, Clone, PartialEq)]
struct WakeEvent {
    kind: String,
    label: String,
    from: Option<String>,
    data: Option<Value>,
}

/// `readWakeLines`: events with a string kind and label; damaged ones are skipped. Fields are one sanitized line.
fn events(activity: &Activity) -> Vec<WakeEvent> {
    let field = |value: &str| {
        sanitize(value)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let list = activity
        .data
        .as_ref()
        .and_then(|data| data.get("events"))
        .and_then(Value::as_array);
    list.into_iter()
        .flatten()
        .filter_map(|each| {
            let text = |name: &str| each.get(name).and_then(Value::as_str);
            Some(WakeEvent {
                kind: field(text("kind")?),
                label: field(text("label")?),
                from: text("from").map(field),
                data: each.get("data").filter(|data| data.is_object()).cloned(),
            })
        })
        .collect()
}

/// `collapsedWakeRow`: as many events as the width holds, the rest as `+N more`.
fn collapsed_text(events: &[WakeEvent], width: usize) -> String {
    for shown in (2..=events.len()).rev() {
        let more = if shown < events.len() {
            format!(" \u{b7} +{} more", events.len() - shown)
        } else {
            String::new()
        };
        let labels: Vec<&str> = events[..shown].iter().map(|e| e.label.as_str()).collect();
        let text = format!("{MARK} \u{b7} {}{more}", labels.join(" \u{b7} "));
        if str_width(&text) <= width {
            return text;
        }
    }
    let more = if events.len() > 1 {
        format!(" \u{b7} +{} more", events.len() - 1)
    } else {
        String::new()
    };
    let label = events.first().map_or("", |event| event.label.as_str());
    truncate(&format!("{MARK} \u{b7} {label}{more}"), width).into_owned()
}

/// The wake activity as a row; `None` when it carries no readable event.
pub fn layout(cell: &Cell, activity: &Activity, ctx: &Ctx<'_>, width: u16) -> Option<CellLayout> {
    let events = events(activity);
    if events.is_empty() {
        return None;
    }
    let muted = ctx.theme.style(Token::Muted);
    let text = ctx.theme.style(Token::Text);
    let rows = if expanded(cell, ctx) {
        // `Text(dim(MARK), route lines dim, label, JSON payload)` with one cell of padding.
        let mut lines = vec![(MARK.to_string(), muted)];
        for event in &events {
            if let Some(from) = &event.from {
                lines.push((
                    format!("{} \u{b7} {from} \u{2192} this session", event.kind),
                    muted,
                ));
            }
            lines.push((event.label.clone(), text));
            if let Some(data) = &event.data {
                let json = serde_json::to_string_pretty(data).unwrap_or_default();
                lines.push((sanitize(&json), text));
            }
        }
        let inner = width.saturating_sub(2).max(1);
        let rows = lines
            .iter()
            .flat_map(|(line, style)| wrap_plain(line, *style, inner, &WrapOptions::default()))
            .collect();
        with_pad(rows, 1)
    } else {
        let room = usize::from(width.saturating_sub(2).max(1));
        let lead = if width > 2 { spaces(1) } else { Span::raw("") };
        vec![Line::from(vec![
            lead,
            Span::styled(collapsed_text(&events, room), muted),
        ])]
    };
    let mut layout = CellLayout::from_lines(vec![blank()]);
    let first = layout.lines.len();
    for row in 0..rows.len() {
        layout.push_region(CellRegion::row(
            first + row,
            Target::ToggleCell(cell.id.clone()),
        ));
    }
    layout.lines.extend(rows);
    Some(layout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::transcript::CellBody;
    use crate::store::{CellId, Store};
    use crate::ui::cells::notice::activity_layout;
    use crate::ui::cells::notice::testing::{rows, with_ctx};

    fn wake() -> (Cell, Activity) {
        let activity: Activity = serde_json::from_value(serde_json::json!({
            "id": "w1", "kind": "octocode-wake", "at": 1.0, "source": "session",
            "text": "Session woke\nreport jolly-reef done (B526)\njob bash-5 exit 0",
            "data": { "events": [
                { "kind": "report", "label": "report jolly-reef done (B526)", "from": "jolly-reef",
                  "data": { "id": "B526", "status": "done" } },
                { "kind": "job", "label": "job bash-5 exit 0" },
                { "kind": "job", "label": "job bash-6 exit 1" },
            ] }
        }))
        .unwrap_or_else(|error| panic!("activity: {error}"));
        let cell = Cell {
            id: CellId::Activity("w1".into()),
            key: Default::default(),
            rev: 1,
            toggled: false,
            body: CellBody::Activity(Box::new(activity.clone())),
        };
        (cell, activity)
    }

    #[test]
    fn collapsed_it_is_one_muted_row_that_holds_as_many_events_as_the_width_allows() {
        let store = Store::new();
        let (cell, activity) = wake();
        let wide = with_ctx(&store, |ctx| activity_layout(&cell, &activity, ctx, 120));
        assert_eq!(
            rows(&wide),
            vec![
                "",
                " \u{26a1} woke \u{b7} report jolly-reef done (B526) \u{b7} job bash-5 exit 0 \u{b7} job bash-6 exit 1"
            ]
        );
        let narrow = with_ctx(&store, |ctx| activity_layout(&cell, &activity, ctx, 60));
        assert_eq!(
            rows(&narrow)[1],
            " \u{26a1} woke \u{b7} report jolly-reef done (B526) \u{b7} +2 more"
        );
        let tiny = with_ctx(&store, |ctx| activity_layout(&cell, &activity, ctx, 30));
        let row = &rows(&tiny)[1];
        assert!(row.ends_with('\u{2026}') && str_width(row) <= 30, "{row:?}");
        // The whole row toggles.
        assert!(
            wide.regions
                .iter()
                .any(|region| region.row == 1
                    && region.target == Target::ToggleCell(cell.id.clone()))
        );
    }

    #[test]
    fn expanded_it_shows_each_events_route_label_and_json_payload() {
        let store = Store::new();
        let (mut cell, activity) = wake();
        cell.toggled = true;
        let layout = with_ctx(&store, |ctx| activity_layout(&cell, &activity, ctx, 80));
        let drawn = rows(&layout);
        assert_eq!(drawn[1], " \u{26a1} woke");
        assert_eq!(drawn[2], " report \u{b7} jolly-reef \u{2192} this session");
        assert_eq!(drawn[3], " report jolly-reef done (B526)");
        assert!(drawn.contains(&" {".to_string()), "{drawn:?}");
        assert!(
            drawn.iter().any(|row| row.contains("\"id\": \"B526\"")),
            "{drawn:?}"
        );
        assert!(
            drawn.contains(&" job bash-6 exit 1".to_string()),
            "{drawn:?}"
        );
    }

    #[test]
    fn a_wake_without_readable_events_falls_back_to_the_notice() {
        let store = Store::new();
        let (cell, mut activity) = wake();
        activity.data = Some(serde_json::json!({ "events": [{ "kind": 1 }] }));
        let layout = with_ctx(&store, |ctx| activity_layout(&cell, &activity, ctx, 80));
        assert!(rows(&layout)[1].contains("Session woke"));
    }
}
