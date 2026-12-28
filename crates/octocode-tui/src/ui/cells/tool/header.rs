//! Tool card header: title, summary, meta and links.

use super::*;

// ---------------------------------------------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------------------------------------------

/// `shortToolName` and the MCP server: `mcp__octocode__localSearch` is `localSearch` by `octocode`.
pub(super) fn split_tool_name(name: &str) -> (&str, Option<&str>) {
    match name
        .strip_prefix("mcp__")
        .and_then(|rest| rest.split_once("__"))
    {
        Some((server, tool)) if !server.is_empty() && !tool.is_empty() => (tool, Some(server)),
        _ => (name, None),
    }
}

pub(super) const TERM_KEYS: [&str; 10] = [
    "searchText",
    "pattern",
    "matchString",
    "keywords",
    "keywordsToSearch",
    "symbolName",
    "packageName",
    "query",
    "url",
    "name",
];
pub(super) const PATH_KEYS: [&str; 3] = ["path", "filePath", "uri"];
pub(super) const PURPOSE_KEYS: [&str; 3] = ["mainGoal", "reasoning", "reason"];

pub(super) fn string_value(value: Option<&Value>) -> String {
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" "),
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    }
}

/// `queryTarget`: the most telling value of one query: `term in path`, `owner/repo term`, `owner/repo/path`.
pub(super) fn query_target(query: &serde_json::Map<String, Value>) -> String {
    let text = |key: &str| string_value(query.get(key));
    let repo = match (
        query.get("owner").and_then(Value::as_str),
        query.get("repo").and_then(Value::as_str),
    ) {
        (Some(owner), Some(repo)) => Some(format!("{owner}/{repo}")),
        _ => None,
    };
    let term = TERM_KEYS
        .iter()
        .map(|key| text(key))
        .find(|v| !v.is_empty())
        .unwrap_or_default();
    let path = PATH_KEYS
        .iter()
        .map(|key| text(key))
        .find(|v| !v.is_empty())
        .unwrap_or_default();
    let place = match (&repo, path.is_empty()) {
        (Some(repo), false) => format!("{repo}/{path}"),
        (Some(repo), true) => repo.clone(),
        (None, _) => path.clone(),
    };
    if !term.is_empty() && !path.is_empty() {
        format!("{term} in {place}")
    } else if !term.is_empty() {
        match &repo {
            Some(repo) => format!("{repo} {term}"),
            None => term,
        }
    } else {
        place
    }
}

pub(super) fn is_empty_value(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().all(is_empty_value),
        Value::Object(map) => map.is_empty(),
        _ => false,
    }
}

/// `argsSummary`: what each query looks for and where, else `key=value` pairs.
pub(super) fn args_summary(args: Option<&Value>) -> String {
    let Some(args) = args else {
        return String::new();
    };
    let Value::Object(map) = args else {
        return args.to_string();
    };
    let entries: Vec<(&String, &Value)> = map
        .iter()
        .filter(|(key, value)| !PURPOSE_KEYS.contains(&key.as_str()) && !is_empty_value(value))
        .collect();
    if let Some(Value::Array(queries)) = map.get("queries") {
        let mut targets = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for query in queries {
            if let Value::Object(query) = query {
                let target = query_target(query);
                if !target.is_empty() && seen.insert(target.clone()) {
                    targets.push(target);
                }
            }
        }
        if !targets.is_empty() {
            return targets.join(", ");
        }
    }
    // query_target reads only known target keys, never purpose or payload fields.
    let target = query_target(map);
    if !target.is_empty() {
        return target;
    }
    entries
        .iter()
        .map(|(key, value)| {
            let text = match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            format!("{}={text}", crate::text::sanitize_terminal_text(key))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub(super) struct Header {
    title: String,
    summary: String,
    meta: Option<String>,
}

/// The path of an `edit` call's first query, with `+N` for further files; empty while the arguments stream in.
pub(super) fn edit_target(args: Option<&Value>) -> String {
    let queries = args
        .and_then(|args| args.get("queries"))
        .and_then(Value::as_array);
    let Some(queries) = queries else {
        return String::new();
    };
    let path = queries
        .iter()
        .find_map(|query| query.get("path").and_then(Value::as_str))
        .unwrap_or("");
    match queries.len() {
        0 | 1 => path.to_string(),
        n => format!("{path} +{}", n - 1),
    }
}

/// Keep the surface visible even when there is no room for metadata. The
/// application hint describes the action without serializing an entire plan,
/// typed text, clipboard payload or screenshot into the title.
pub(super) fn automation(name: &str) -> Option<(&'static str, &str)> {
    name.strip_prefix("mcp__browser__")
        .map(|op| ("Browser", op))
        .or_else(|| {
            name.strip_prefix("mcp__desktop__")
                .map(|op| ("Desktop", op))
        })
        .filter(|(_, op)| !op.is_empty())
}

/// Normalize host-authored Unicode hint marks into the active terminal glyph set.
fn normalize_hint(text: &str) -> std::borrow::Cow<'_, str> {
    let set = glyphs::set();
    let u = octocode_core_app::tools::HintGlyphs::UNICODE;
    if (set.ellipsis == u.ellipsis && set.arrow_right == u.arrow)
        || (!text.contains(u.ellipsis) && !text.contains(u.arrow))
    {
        return std::borrow::Cow::Borrowed(text);
    }
    std::borrow::Cow::Owned(
        text.replace(u.ellipsis, set.ellipsis)
            .replace(u.arrow, set.arrow_right),
    )
}

pub(super) fn header_content(tool: &Tool, open: bool) -> Header {
    let limit = if open {
        SUMMARY_CHARS_EXPANDED
    } else {
        SUMMARY_CHARS
    };
    if let Some((surface, op)) = automation(&tool.tool_name) {
        let hint = tool
            .hint
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            // The host's own hint carries the Unicode marks; this terminal's glyph set may not.
            .map(|s| normalize_hint(s).into_owned())
            .or_else(|| {
                tool.data.arguments.as_ref().map(|args| {
                    octocode_core_app::tools::tool_hint(
                        args,
                        octocode_core_app::tools::HintGlyphs {
                            ellipsis: glyphs::set().ellipsis,
                            arrow: glyphs::set().arrow_right,
                        },
                    )
                })
            })
            .filter(|hint| !hint.is_empty())
            .or_else(|| {
                let args = tool.data.arguments.as_ref()?;
                if surface == "Desktop" && op == "launch_app" {
                    args.get("name")
                        .or_else(|| args.get("bundle_id"))
                        .and_then(Value::as_str)
                        .map(|name| clip(name, 60))
                } else {
                    args.get("pid")
                        .and_then(Value::as_u64)
                        .map(|pid| format!("pid {pid}"))
                }
            })
            .unwrap_or_default();
        let meta = tool.data.display.as_ref().map(|display| {
            display
                .meta
                .iter()
                .filter(|part| !part.eq_ignore_ascii_case(surface))
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(glyphs::set().sep)
        });
        return Header {
            title: clip(&format!("{surface}/{op}"), 60),
            summary: clip(&hint, limit),
            meta: meta.filter(|s| !s.is_empty()).map(|s| clip(&s, 60)),
        };
    }
    match tool.data.display.as_ref() {
        Some(display) => Header {
            title: clip(&display.title, 60),
            summary: clip(
                &normalize_hint(display.summary.as_deref().unwrap_or("")),
                limit,
            ),
            meta: (!display.meta.is_empty()).then(|| {
                clip(
                    &crate::text::sanitize_terminal_text(&display.meta.join(glyphs::set().sep)),
                    60,
                )
            }),
        },
        None if tool.tool_name == "edit" => Header {
            title: "Edit".to_string(),
            summary: clip(&edit_target(tool.data.arguments.as_ref()), limit),
            meta: None,
        },
        None => {
            let (title, server) = split_tool_name(&tool.tool_name);
            let summary = args_summary(tool.data.arguments.as_ref());
            let summary = if summary.is_empty() {
                tool.hint
                    .as_deref()
                    .map(normalize_hint)
                    .unwrap_or(std::borrow::Cow::Borrowed(""))
            } else {
                std::borrow::Cow::Owned(summary)
            };
            Header {
                title: clip(title, 60),
                summary: clip(&summary, limit),
                meta: server.map(|server| clip(&crate::text::sanitize_terminal_text(server), 60)),
            }
        }
    }
}

/// `headerLine`: `left(summary)meta right`. The mark, name and time are always kept; meta is drawn whole or not at
/// all and drops before the summary is cut; the summary is drawn with its parentheses as one unit or not at all.
/// Returns the spans before any cut to `width` and, when the summary is drawn, its first column and drawn text.
pub(super) fn header_spans(
    left: Vec<Span<'static>>,
    summary: &str,
    meta: Option<Span<'static>>,
    right: Option<Span<'static>>,
    summary_style: Style,
    width: usize,
) -> (Vec<Span<'static>>, Option<(usize, String)>) {
    let beside = right
        .as_ref()
        .map_or(width, |span| design::beside(&span.content, width));
    let room = beside as i64 - spans_width(&left) as i64;
    let summary_width = if summary.is_empty() {
        0
    } else {
        str_width(summary) as i64 + 1
    };
    let meta_width = meta
        .as_ref()
        .map_or(0, |span| str_width(&span.content) as i64);
    let beside_meta = room - meta_width;
    let keep_meta = summary_width <= beside_meta
        || (summary_width > room && beside_meta >= ((room * 2) / 3).max(6));
    let summary_room = summary_width.min(if keep_meta { beside_meta } else { room });
    let unit = (!summary.is_empty() && summary_room >= summary_width.min(6)).then(|| {
        let text = cut_arguments(summary, usize::try_from(summary_room - 1).unwrap_or(0));
        vec![Span::raw(" "), Span::styled(text, summary_style)]
    });
    let unit_width = unit.as_deref().map_or(0, |unit| spans_width(unit) as i64);
    let drawn = unit
        .as_ref()
        .and_then(|unit| unit.get(1))
        .map(|text| (spans_width(&left) + 1, text.content.to_string()));
    let mut spans = left;
    spans.extend(unit.unwrap_or_default());
    if let Some(meta) = meta
        && meta_width <= room - unit_width
    {
        spans.push(meta);
    }
    if let Some(right) = right {
        spans = design::right_column(spans, right, width);
    }
    (spans, drawn)
}

/// The arguments cut to `width` cells. A lone path keeps its end, where the file name is; anything else its start.
fn cut_arguments(summary: &str, width: usize) -> String {
    let path = summary.contains('/') && !summary.contains(char::is_whitespace);
    let ellipsis = glyphs::set().ellipsis;
    if !path || str_width(summary) <= width || width <= str_width(ellipsis) {
        return truncate(summary, width).into_owned();
    }
    let mut room = width - str_width(ellipsis);
    let mut start = summary.len();
    for (at, part) in
        unicode_segmentation::UnicodeSegmentation::grapheme_indices(summary, true).rev()
    {
        let Some(left) = room.checked_sub(str_width(part)) else {
            break;
        };
        room = left;
        start = at;
    }
    format!("{ellipsis}{}", &summary[start..])
}

/// `linkIn`: the first of the display's locations the drawn summary names whole, as a click target on the header row.
pub(super) fn header_link(
    display: &ToolDisplay,
    drawn: Option<(usize, String)>,
    width: usize,
) -> Option<LinkSpan> {
    let (col, text) = drawn?;
    display.locations.iter().find_map(|location| {
        let shown = crate::text::sanitize_terminal_text(&location.path);
        let at = (!shown.is_empty())
            .then(|| text.find(shown.as_ref()))
            .flatten()?;
        let start = col + str_width(&text[..at]);
        let span = str_width(&shown);
        (start + span <= width).then(|| LinkSpan {
            copy: false,
            path: location.path.clone(),
            line: location
                .line
                .and_then(|n| u32::try_from(n).ok())
                .filter(|&n| n > 0),
            col: u16::try_from(start).unwrap_or(u16::MAX),
            width: u16::try_from(span).unwrap_or(u16::MAX),
        })
    })
}

/// The header row and, for a display whose summary names one of its locations, that path's click target.
pub(super) fn render_header(
    tool: &Tool,
    ctx: &Ctx<'_>,
    open: bool,
    outcome: Option<&str>,
    width: usize,
) -> (Line<'static>, Option<LinkSpan>) {
    let (spans, drawn) = header_parts(tool, ctx, open, outcome, width);
    let link = tool
        .data
        .display
        .as_ref()
        .and_then(|display| header_link(display, drawn, width));
    (truncate_line(&Line::from(spans), width), link)
}

/// The header's spans before any cut to `width`: the right-hand span (the clock) is the last one when there is one.
pub(super) fn header_parts(
    tool: &Tool,
    ctx: &Ctx<'_>,
    open: bool,
    outcome: Option<&str>,
    width: usize,
) -> (Vec<Span<'static>>, Option<(usize, String)>) {
    let theme = ctx.theme;
    let header = header_content(tool, open);
    let state = shown_state(tool, ctx);
    // One leading mark per card: the state light. The title already names the kind (`Agent …`), so a second kind
    // glyph beside the light would only compete with it.
    let left = vec![
        light_span(tool, &state, ctx),
        Span::raw(" "),
        Span::styled(header.title, theme.bold(Token::ToolTitle)),
    ];
    let meta = header.meta.map(|meta| {
        Span::styled(
            format!("{}{meta}", glyphs::set().sep),
            theme.style(Token::Dim),
        )
    });
    let mut times = time_parts(tool, ctx);
    times.extend(outcome.map(str::to_string));
    let right = (!times.is_empty())
        .then(|| Span::styled(times.join(glyphs::set().sep), theme.style(Token::Dim)));
    // A screen reader would read the padding of a right column: there the times follow the words.
    if ctx.screen_reader
        && let Some(mut right) = right
    {
        right.content = format!("{}{}", glyphs::set().sep, right.content).into();
        let room = width.saturating_sub(str_width(&right.content));
        let (mut spans, drawn) = header_spans(
            left,
            &header.summary,
            meta,
            None,
            theme.style(Token::Muted),
            room,
        );
        spans.push(right);
        return (spans, drawn);
    }
    header_spans(
        left,
        &header.summary,
        meta,
        right,
        theme.style(Token::Muted),
        width,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn header_content_normalizes_host_hint_glyphs_in_ascii_locale() {
        glyphs::with_ascii(|| {
            let with_display: Tool = serde_json::from_value(json!({
                "toolCallId": "t1",
                "toolName": "edit",
                "order": 1,
                "status": "completed",
                "text": "",
                "display": {
                    "title": "Edit",
                    "summary": "src/a.rs → src/b.rs…",
                    "blocks": []
                }
            }))
            .unwrap();
            let header = header_content(&with_display, false);
            assert_eq!(header.summary, "src/a.rs > src/b.rs...");
            assert!(header.summary.is_ascii());

            let with_hint: Tool = serde_json::from_value(json!({
                "toolCallId": "t2",
                "toolName": "custom_tool",
                "order": 2,
                "status": "completed",
                "text": "",
                "hint": "open → wait…"
            }))
            .unwrap();
            let header = header_content(&with_hint, false);
            assert_eq!(header.summary, "open > wait...");
            assert!(header.summary.is_ascii());
        });
    }
}
