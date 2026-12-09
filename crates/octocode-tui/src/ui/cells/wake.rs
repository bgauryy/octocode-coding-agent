//! The wake row (`octocode/ui/wake-row.ts`): one muted summary per woken batch, `⚡ woke · <label> · +N more`, cut to
//! the width; a click shows each event's route and JSON payload. The host sends the batch as the `octocode-wake`
//! activity with `data.events` (`core/wake-entry.ts`).
//!

use std::collections::HashMap;

use ratatui::text::{Line, Span};
use serde_json::Value;

use super::notice::{blank, sanitize, shorten_uuids, spaces, with_pad};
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
                label: shorten_uuids(&field(text("label")?)),
                from: text("from").map(|value| shorten_uuids(&field(value))),
                data: each.get("data").filter(|data| data.is_object()).cloned(),
            })
        })
        .collect()
}

/// Parses `message #<N> from <sender>` (stripping any trailing ` · ...` suffix from `<sender>`) into `(N, sender)`.
fn parse_message_label(label: &str) -> Option<(u64, &str)> {
    let rest = label.strip_prefix("message #")?;
    let (num, after) = rest.split_once(" from ")?;
    let id = num.parse::<u64>().ok()?;
    let sender = after.split(" \u{b7} ").next().unwrap_or(after).trim();
    (!sender.is_empty()).then_some((id, sender))
}

/// Groups consecutive `message #<N> from <sender>` items from the same sender into
/// `<count> messages from <sender> (#<first>–#<last>)` when `count >= 2`, then deduplicates
/// repeated identical labels in first-seen order with ` ×<count>` when `count >= 2`.
fn summarize_labels(events: &[WakeEvent]) -> Vec<String> {
    let mut grouped: Vec<String> = Vec::with_capacity(events.len());
    let mut i = 0;
    while i < events.len() {
        if let Some((first_id, sender)) = parse_message_label(&events[i].label) {
            let mut last_id = first_id;
            let mut count = 1usize;
            while i + count < events.len() {
                if let Some((next_id, next_sender)) = parse_message_label(&events[i + count].label)
                    && next_sender == sender
                {
                    last_id = next_id;
                    count += 1;
                } else {
                    break;
                }
            }
            if count >= 2 {
                grouped.push(format!(
                    "{count} messages from {sender} (#{first_id}\u{2013}#{last_id})"
                ));
                i += count;
                continue;
            }
        }
        grouped.push(events[i].label.clone());
        i += 1;
    }
    let mut order: Vec<String> = Vec::with_capacity(grouped.len());
    let mut counts: HashMap<String, usize> = HashMap::new();
    for item in grouped {
        let count = counts.entry(item.clone()).or_insert(0);
        if *count == 0 {
            order.push(item);
        }
        *count += 1;
    }
    order
        .into_iter()
        .map(|label| {
            let count = counts[&label];
            if count >= 2 {
                format!("{label} \u{d7}{count}")
            } else {
                label
            }
        })
        .collect()
}

/// `collapsedWakeRow`: as many summarized items as the width holds, the rest as `+N more`.
fn collapsed_text(events: &[WakeEvent], wake_count: usize, width: usize) -> String {
    let prefix = if wake_count <= 1 {
        MARK.to_string()
    } else {
        format!("{MARK} ({wake_count}\u{d7})")
    };
    let items = summarize_labels(events);
    for shown in (2..=items.len()).rev() {
        let more = if shown < items.len() {
            format!(" \u{b7} +{} more", items.len() - shown)
        } else {
            String::new()
        };
        let text = format!("{prefix} \u{b7} {}{more}", items[..shown].join(" \u{b7} "));
        if str_width(&text) <= width {
            return text;
        }
    }
    let more = if items.len() > 1 {
        format!(" \u{b7} +{} more", items.len() - 1)
    } else {
        String::new()
    };
    let label = items.first().map_or("", String::as_str);
    truncate(&format!("{prefix} \u{b7} {label}{more}"), width).into_owned()
}

/// The wake activity (or coalesced run of consecutive wake activities) as a row; `None` when it carries no readable event.
pub fn layout(cell: &Cell, activity: &Activity, ctx: &Ctx<'_>, width: u16) -> Option<CellLayout> {
    let group = ctx.store.transcript.wake_group(&cell.id);
    let activities: Vec<&Activity> = if group.is_empty() {
        vec![activity]
    } else {
        group
    };
    let wake_count = activities.len();
    let events: Vec<WakeEvent> = activities.iter().flat_map(|a| events(a)).collect();
    if events.is_empty() {
        return None;
    }
    let muted = ctx.theme.style(Token::Muted);
    let text = ctx.theme.style(Token::Text);
    let header = if wake_count <= 1 {
        MARK.to_string()
    } else {
        format!("{MARK} ({wake_count}\u{d7})")
    };
    let rows = if expanded(cell, ctx) {
        // `Text(dim(MARK), route lines dim, label, JSON payload)` with one cell of padding.
        let mut lines = vec![(header, muted)];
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
            Span::styled(collapsed_text(&events, wake_count, room), muted),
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

    #[test]
    fn coalesced_wakes_group_message_bursts_dedup_labels_and_shorten_uuids() {
        let mut store = Store::new();
        let make_wake = |id: &str, events: serde_json::Value| -> Activity {
            serde_json::from_value(serde_json::json!({
                "id": id,
                "kind": "octocode-wake",
                "at": 1.0,
                "source": "session",
                "text": "Session woke",
                "data": { "events": events }
            }))
            .expect("wake")
        };
        let w1 = make_wake(
            "w1",
            serde_json::json!([
                {
                    "kind": "message",
                    "label": "message #10 from 019d5f80-1234-5678-9abc-def012345678",
                    "from": "019d5f80-1234-5678-9abc-def012345678"
                }
            ]),
        );
        let w2 = make_wake(
            "w2",
            serde_json::json!([
                {
                    "kind": "message",
                    "label": "message #11 from 019d5f80-1234-5678-9abc-def012345678",
                    "from": "019d5f80-1234-5678-..."
                },
                { "kind": "job", "label": "job bash-1 exit 0" }
            ]),
        );
        let w3 = make_wake(
            "w3",
            serde_json::json!([
                { "kind": "job", "label": "job bash-1 exit 0" }
            ]),
        );
        for (order, act) in [(1, w1.clone()), (2, w2), (3, w3)] {
            let key = store.transcript.key_for_order(Some(order));
            store.transcript.upsert(
                CellId::Activity(act.id.clone()),
                key,
                CellBody::Activity(Box::new(act)),
            );
        }
        let head = store
            .transcript
            .get(&CellId::Activity("w1".into()))
            .unwrap()
            .clone();
        let collapsed = with_ctx(&store, |ctx| activity_layout(&head, &w1, ctx, 120));
        assert_eq!(
            rows(&collapsed),
            vec![
                "",
                " \u{26a1} woke (3\u{d7}) \u{b7} 2 messages from #019d5f80 (#10\u{2013}#11) \u{b7} job bash-1 exit 0 \u{d7}2"
            ]
        );
        let mut open_head = head;
        open_head.toggled = true;
        let expanded_layout = with_ctx(&store, |ctx| activity_layout(&open_head, &w1, ctx, 120));
        let drawn = rows(&expanded_layout);
        assert_eq!(drawn[1], " \u{26a1} woke (3\u{d7})");
        assert!(
            drawn
                .iter()
                .any(|r| r.contains("message \u{b7} #019d5f80 \u{2192} this session")),
            "{drawn:?}"
        );
        assert!(
            drawn
                .iter()
                .any(|r| r.contains("message #11 from #019d5f80")),
            "{drawn:?}"
        );
        assert!(
            !drawn.iter().any(|r| r.contains("def012345678")),
            "{drawn:?}"
        );
    }

    #[test]
    fn parse_message_label_strips_trailing_middle_dot_suffix_from_sender() {
        assert_eq!(
            parse_message_label("message #1 from amber-ibis \u{b7} urgent"),
            Some((1, "amber-ibis"))
        );
        let events = vec![
            WakeEvent {
                kind: "message".into(),
                label: "message #1 from amber-ibis \u{b7} urgent".into(),
                from: Some("amber-ibis".into()),
                data: None,
            },
            WakeEvent {
                kind: "message".into(),
                label: "message #2 from amber-ibis \u{b7} fyi".into(),
                from: Some("amber-ibis".into()),
                data: None,
            },
        ];
        assert_eq!(
            summarize_labels(&events),
            vec!["2 messages from amber-ibis (#1\u{2013}#2)".to_string()]
        );
    }
}
