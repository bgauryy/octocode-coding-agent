use crate::picker::PickerKind;
use crate::protocol::ContentBlock;
use crate::state::{AppState, ModalState};
use ratatui::{
    Frame,
    layout::{Constraint, Direction, Layout, Position, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{
        Block, Borders, Clear, Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState, Wrap,
    },
};
use unicode_width::UnicodeWidthStr;

pub fn render(frame: &mut Frame, state: &AppState) {
    let area = frame.area();
    let input_lines = state.input.lines().count().clamp(1, 6) as u16;
    let input_height = input_lines + 2;
    let search_height = if state.search_active { 1 } else { 0 };

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),             // Header
            Constraint::Min(3),                // Plain-text streaming transcript
            Constraint::Length(search_height), // Optional search bar
            Constraint::Length(input_height),  // Input box
            Constraint::Length(1),             // Footer
        ])
        .split(area);

    render_header(frame, chunks[0], state);
    render_transcript(frame, chunks[1], state);
    if state.search_active {
        render_search_bar(frame, chunks[2], state);
    }
    render_input(frame, chunks[3], state);
    render_footer(frame, chunks[4], state);

    if state.picker.is_some() {
        render_picker_popup(frame, chunks[3], state);
    }
    if state.modal.is_some() {
        render_modal(frame, area, state);
    }
}

fn render_header(frame: &mut Frame, area: Rect, state: &AppState) {
    let t = &state.theme;
    let model_label = state
        .model
        .as_ref()
        .map(|m| m.name.as_deref().unwrap_or(&m.id))
        .unwrap_or("no model");

    let phase_color = if state.is_busy() || matches!(state.modal, Some(ModalState::Awaiting { .. }))
    {
        t.warning
    } else if state.phase == "disconnected" || state.phase == "error" {
        t.error
    } else if state.connected {
        t.success
    } else {
        t.dim
    };

    let line = Line::from(vec![
        Span::styled(
            " octocode ",
            Style::default().fg(t.accent).add_modifier(Modifier::BOLD),
        ),
        Span::styled("│ ", Style::default().fg(t.border_muted)),
        Span::styled(model_label, Style::default().fg(t.text)),
        Span::styled(" │ ", Style::default().fg(t.border_muted)),
        Span::styled(
            format!("{} {}", state.state_light(), state.phase),
            Style::default().fg(phase_color),
        ),
    ]);
    frame.render_widget(Paragraph::new(line), area);
}

fn highlight_plain_line(text: String, query: &str, base: Style) -> Line<'static> {
    if query.is_empty() {
        return Line::from(Span::styled(text, base));
    }
    let lower = text.to_lowercase();
    let q = query.to_lowercase();
    if lower.len() != text.len() || !lower.contains(&q) {
        return Line::from(Span::styled(text, base));
    }
    let mut spans = Vec::new();
    let mut start = 0;
    while let Some(pos) = lower[start..].find(&q) {
        let abs = start + pos;
        let end = (abs + q.len()).min(text.len());
        if !text.is_char_boundary(abs) || !text.is_char_boundary(end) {
            return Line::from(Span::styled(text, base));
        }
        if abs > start {
            spans.push(Span::styled(text[start..abs].to_string(), base));
        }
        spans.push(Span::styled(
            text[abs..end].to_string(),
            Style::default()
                .fg(Color::Black)
                .bg(Color::Yellow)
                .add_modifier(Modifier::BOLD),
        ));
        start = end;
    }
    if start < text.len() {
        spans.push(Span::styled(text[start..].to_string(), base));
    }
    Line::from(spans)
}

fn render_transcript(frame: &mut Frame, area: Rect, state: &AppState) {
    let t = &state.theme;
    let query = if state.search_active {
        state.search_query.as_str()
    } else {
        ""
    };
    let mut lines: Vec<Line> = Vec::new();

    if state.messages.is_empty() && state.tools.is_empty() {
        let model_label = state
            .model
            .as_ref()
            .and_then(|m| m.name.as_deref().or(Some(m.id.as_str())))
            .unwrap_or("connecting...");
        let branch = state.git_branch.as_deref().unwrap_or("—");

        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            "   ██████╗  ██████╗████████╗ ██████╗  ██████╗ ██████╗ ██████╗ ███████╗",
            Style::default().fg(t.accent).add_modifier(Modifier::BOLD),
        )));
        lines.push(Line::from(Span::styled(
            "  ██╔═══██╗██╔════╝╚══██╔══╝██╔═══██╗██╔════╝██╔═══██╗██╔══██╗██╔════╝",
            Style::default().fg(t.accent),
        )));
        lines.push(Line::from(Span::styled(
            "  ╚██████╔╝╚██████╗   ██║   ╚██████╔╝╚██████╗╚██████╔╝██████╔╝███████╗",
            Style::default().fg(t.border_accent),
        )));
        lines.push(Line::from(""));
        lines.push(Line::from(vec![
            Span::styled(
                "  Octocode ",
                Style::default().fg(t.text).add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!("v{} ", state.host_version),
                Style::default().fg(t.accent),
            ),
            Span::styled("· Rust Ratatui TUI", Style::default().fg(t.dim)),
        ]));
        lines.push(Line::from(vec![
            Span::styled("  workspace: ", Style::default().fg(t.dim)),
            Span::styled(state.host_cwd.clone(), Style::default().fg(t.text)),
            Span::styled(format!("  (git: {branch})"), Style::default().fg(t.muted)),
        ]));
        lines.push(Line::from(vec![
            Span::styled("  model:     ", Style::default().fg(t.dim)),
            Span::styled(model_label.to_string(), Style::default().fg(t.success)),
        ]));
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            "  Tips: @ files · / commands · Ctrl+F search · Ctrl+O toggle tools · Ctrl+M mouse",
            Style::default().fg(t.dim),
        )));
        lines.push(Line::from(""));
    }

    let base_text = Style::default().fg(t.text);

    for msg in &state.messages {
        let (badge, badge_color) = match msg.role.as_str() {
            "user" => ("You", t.accent),
            "assistant" => ("Assistant", t.tool_reason),
            other => (other, t.muted),
        };

        lines.push(Line::from(Span::styled(
            format!("▎ {badge}"),
            Style::default()
                .fg(badge_color)
                .add_modifier(Modifier::BOLD),
        )));

        if let Some(plain) = &msg.text {
            for l in plain.lines() {
                lines.push(highlight_plain_line(format!("  {l}"), query, base_text));
            }
        }

        for block in &msg.content {
            match block {
                ContentBlock::Text { text } => {
                    for l in text.lines() {
                        lines.push(highlight_plain_line(format!("  {l}"), query, base_text));
                    }
                }
                ContentBlock::Thinking { thinking, text } => {
                    let body = text.as_deref().unwrap_or(thinking.as_str());
                    let preview = body.lines().next().unwrap_or("").to_string();
                    lines.push(Line::from(Span::styled(
                        format!("  💭 {preview}"),
                        Style::default()
                            .fg(t.thinking_text)
                            .add_modifier(Modifier::ITALIC),
                    )));
                }
                ContentBlock::ToolCall { name, .. } => {
                    let chevron = if state.tools_expanded { "▾" } else { "▸" };
                    lines.push(Line::from(Span::styled(
                        format!("  {chevron} ⚙ {name}"),
                        Style::default().fg(t.tool_title),
                    )));
                }
                ContentBlock::Other => {}
            }
        }
        if let Some(err) = &msg.error_message {
            lines.push(Line::from(Span::styled(
                format!("  ✖ {err}"),
                Style::default().fg(t.error),
            )));
        }
        lines.push(Line::from(""));
    }

    for tool in &state.tools {
        let (glyph, color) = match tool.status.as_str() {
            "running" => (state.state_light(), t.warning),
            "failed" => ("⏺", t.error),
            _ => ("⏺", t.success),
        };
        let expand = if state.tools_expanded { "▾" } else { "▸" };
        let hint = tool
            .hint
            .as_deref()
            .map(|h| format!(" {h}"))
            .unwrap_or_default();
        let dur = tool
            .duration_ms
            .map(|ms| format!(" ({ms}ms)"))
            .unwrap_or_default();
        lines.push(Line::from(vec![
            Span::styled(format!("  {glyph} "), Style::default().fg(color)),
            Span::styled(
                format!("{expand} ⚙ {}", tool.tool_name),
                Style::default()
                    .fg(t.tool_title)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(hint, Style::default().fg(t.muted)),
            Span::styled(dur, Style::default().fg(t.dim)),
        ]));
        if state.tools_expanded && !tool.text.is_empty() {
            for l in tool.text.lines().take(20) {
                lines.push(Line::from(Span::styled(
                    format!("      {l}"),
                    Style::default().fg(t.dim),
                )));
            }
        }
    }

    for (level, notice) in state.notices.iter().rev().take(3).rev() {
        let color = match level.as_str() {
            "error" => t.error,
            "warning" => t.warning,
            _ => t.muted,
        };
        lines.push(Line::from(Span::styled(
            format!("! [{level}] {notice}"),
            Style::default().fg(color),
        )));
    }

    let total_lines = lines.len() as u16;
    let visible = area.height.saturating_sub(2);
    let max_scroll = total_lines.saturating_sub(visible);
    let scroll_top = max_scroll.saturating_sub(state.scroll_from_bottom);

    let block = Block::default()
        .borders(Borders::TOP | Borders::BOTTOM)
        .border_style(Style::default().fg(t.border_muted));

    let paragraph = Paragraph::new(lines)
        .block(block)
        .wrap(Wrap { trim: false })
        .scroll((scroll_top, 0));

    frame.render_widget(paragraph, area);

    if max_scroll > 0 {
        let mut sb_state = ScrollbarState::new(max_scroll as usize).position(scroll_top as usize);
        let scrollbar = Scrollbar::new(ScrollbarOrientation::VerticalRight)
            .thumb_style(Style::default().fg(t.border_accent))
            .track_style(Style::default().fg(t.border_muted));
        frame.render_stateful_widget(scrollbar, area, &mut sb_state);
    }

    if state.scroll_from_bottom > 0 && area.width > 26 && area.height > 2 {
        let label = " ↓ Jump to bottom (End) ";
        let pill = Rect {
            x: area.x + area.width.saturating_sub(label.len() as u16 + 2),
            y: area.y + area.height.saturating_sub(2),
            width: label.len() as u16,
            height: 1,
        };
        frame.render_widget(Clear, pill);
        frame.render_widget(
            Paragraph::new(Span::styled(
                label,
                Style::default()
                    .fg(Color::Black)
                    .bg(t.warning)
                    .add_modifier(Modifier::BOLD),
            )),
            pill,
        );
    }
}

fn render_search_bar(frame: &mut Frame, area: Rect, state: &AppState) {
    let t = &state.theme;
    let line = Line::from(vec![
        Span::styled(
            " Search: ",
            Style::default().fg(t.warning).add_modifier(Modifier::BOLD),
        ),
        Span::styled(&state.search_query, Style::default().fg(t.text)),
        Span::styled("  (Esc to close)", Style::default().fg(t.dim)),
    ]);
    frame.render_widget(Paragraph::new(line), area);
}

fn render_input(frame: &mut Frame, area: Rect, state: &AppState) {
    let t = &state.theme;
    let title = if state.is_busy() {
        " Steer (Enter send · Esc abort) "
    } else {
        " Prompt (Enter send · @ files · / cmds · Ctrl+F search · Ctrl+O tools · Ctrl+Y copy) "
    };

    let border_color = if state.is_busy() {
        t.warning
    } else {
        t.border_accent
    };

    let block = Block::default()
        .borders(Borders::ALL)
        .title(title)
        .border_style(Style::default().fg(border_color));

    let paragraph = Paragraph::new(state.input.as_str())
        .block(block)
        .style(Style::default().fg(t.text));

    frame.render_widget(paragraph, area);

    if !state.search_active {
        let prefix = &state.input[..state.cursor_byte];
        let row = prefix.matches('\n').count() as u16;
        let last_line = prefix.rsplit('\n').next().unwrap_or("");
        let col = UnicodeWidthStr::width(last_line) as u16;

        let cx = (area.x + 1 + col).min(area.x + area.width.saturating_sub(2));
        let cy = (area.y + 1 + row).min(area.y + area.height.saturating_sub(2));
        frame.set_cursor_position(Position::new(cx, cy));
    }
}

fn render_picker_popup(frame: &mut Frame, input_area: Rect, state: &AppState) {
    let Some(picker) = &state.picker else {
        return;
    };
    let t = &state.theme;
    let count = picker.items.len().min(8) as u16;
    if count == 0 || input_area.y < count + 2 {
        return;
    }

    let popup = Rect {
        x: input_area.x + 1,
        y: input_area.y - (count + 2),
        width: input_area.width.saturating_sub(2).min(76),
        height: count + 2,
    };

    let title = match picker.kind {
        PickerKind::File => format!(" Files (@{}) ", picker.query),
        PickerKind::Command => format!(" Commands (/{}) ", picker.query),
    };

    let lines: Vec<Line> = picker
        .items
        .iter()
        .take(8)
        .enumerate()
        .map(|(idx, item)| {
            let selected = idx == picker.selected;
            let style = if selected {
                Style::default()
                    .fg(t.accent)
                    .bg(t.user_message_bg)
                    .add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(t.text)
            };
            if item.detail.is_empty() {
                Line::from(Span::styled(format!(" {} ", item.label), style))
            } else {
                Line::from(vec![
                    Span::styled(format!(" {:<12}", item.label), style),
                    Span::styled(format!(" {}", item.detail), Style::default().fg(t.dim)),
                ])
            }
        })
        .collect();

    frame.render_widget(Clear, popup);
    let block = Block::default()
        .borders(Borders::ALL)
        .title(title)
        .border_style(Style::default().fg(t.border_accent));
    frame.render_widget(Paragraph::new(lines).block(block), popup);
}

fn render_footer(frame: &mut Frame, area: Rect, state: &AppState) {
    let t = &state.theme;
    let usage_str = state
        .usage
        .as_ref()
        .map(|u| {
            format!(
                "in:{} out:{} ${:.4}",
                u.input_tokens.unwrap_or(0),
                u.output_tokens.unwrap_or(0),
                u.cost_usd.unwrap_or(0.0)
            )
        })
        .unwrap_or_else(|| "ratatui 0.30 · plain-text".to_string());

    let scroll_hint = if state.scroll_from_bottom > 0 {
        format!(" ↑{} ", state.scroll_from_bottom)
    } else {
        String::new()
    };

    let line = Line::from(vec![
        Span::styled(
            format!(" theme:{} ", state.theme.name),
            Style::default().fg(t.dim),
        ),
        Span::styled("│ ", Style::default().fg(t.border_muted)),
        Span::styled(usage_str, Style::default().fg(t.muted)),
        Span::styled(scroll_hint, Style::default().fg(t.warning)),
    ]);
    frame.render_widget(Paragraph::new(line), area);
}

fn render_modal(frame: &mut Frame, area: Rect, state: &AppState) {
    let Some(modal) = &state.modal else {
        return;
    };
    let t = &state.theme;
    let width = area.width.saturating_sub(8).clamp(32, 76);
    let height = area.height.saturating_sub(6).clamp(8, 18);
    let popup = Rect {
        x: area.x + (area.width.saturating_sub(width)) / 2,
        y: area.y + (area.height.saturating_sub(height)) / 2,
        width,
        height,
    };

    let (title, lines) = match modal {
        ModalState::Awaiting {
            dialog,
            selected,
            free_text,
        } => {
            let title = format!(
                " {} (Up/Down · Enter submit · Esc close) ",
                if dialog.title.is_empty() {
                    "Input Required"
                } else {
                    dialog.title.as_str()
                }
            );
            let mut out = Vec::new();
            if let Some(msg) = &dialog.message {
                out.push(Line::from(Span::styled(
                    msg.clone(),
                    Style::default().fg(t.text),
                )));
                out.push(Line::from(""));
            }
            if dialog.options.is_empty() {
                out.push(Line::from(Span::styled(
                    format!("> {free_text}_"),
                    Style::default().fg(t.accent),
                )));
            } else {
                for (i, opt) in dialog.options.iter().enumerate() {
                    let is_sel = i == *selected;
                    let style = if is_sel {
                        Style::default()
                            .fg(t.accent)
                            .bg(t.user_message_bg)
                            .add_modifier(Modifier::BOLD)
                    } else {
                        Style::default().fg(t.text)
                    };
                    let marker = if is_sel { "▸" } else { " " };
                    let desc = opt
                        .description
                        .as_deref()
                        .map(|d| format!(" — {d}"))
                        .unwrap_or_default();
                    out.push(Line::from(vec![
                        Span::styled(format!(" {marker} {}", opt.label), style),
                        Span::styled(desc, Style::default().fg(t.dim)),
                    ]));
                }
            }
            (title, out)
        }
        ModalState::ModelSelector { selected } => {
            let title = " Select Model (Up/Down · Enter choose · Esc close) ".to_string();
            let mut out = Vec::new();
            if state.models.is_empty() {
                out.push(Line::from(Span::styled(
                    "No models advertised by session.",
                    Style::default().fg(t.muted),
                )));
            } else {
                for (i, m) in state.models.iter().enumerate() {
                    let is_sel = i == *selected;
                    let style = if is_sel {
                        Style::default()
                            .fg(t.accent)
                            .bg(t.user_message_bg)
                            .add_modifier(Modifier::BOLD)
                    } else {
                        Style::default().fg(t.text)
                    };
                    let marker = if is_sel { "▸" } else { " " };
                    let label = m.name.as_deref().unwrap_or(&m.id);
                    out.push(Line::from(Span::styled(
                        format!(" {marker} {label}"),
                        style,
                    )));
                }
            }
            (title, out)
        }
    };

    frame.render_widget(Clear, popup);
    let block = Block::default()
        .borders(Borders::ALL)
        .title(title)
        .border_style(Style::default().fg(t.border_accent));
    frame.render_widget(
        Paragraph::new(lines)
            .block(block)
            .wrap(Wrap { trim: false }),
        popup,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn highlight_plain_line_is_utf8_safe() {
        // Turkish capital I with dot expands in UTF-8 when lowercased ('İ' -> "i\u{307}")
        let line = highlight_plain_line("İstanbul test".to_string(), "test", Style::default());
        assert!(!line.spans.is_empty());

        let ascii = highlight_plain_line("hello world".to_string(), "world", Style::default());
        assert_eq!(ascii.spans.len(), 2);
    }

    #[test]
    fn renders_full_frame_with_test_backend() {
        use crate::protocol::ApplicationEvent;
        use crate::theme::Theme;
        use ratatui::{Terminal, backend::TestBackend};

        let backend = TestBackend::new(80, 20);
        let mut terminal = Terminal::new(backend).ok();
        let Some(ref mut term) = terminal else {
            return;
        };

        let mut state = AppState::new(Theme::default(), vec![]);
        state.connected = true;
        state.phase = "streaming".to_string();
        state.apply_event(ApplicationEvent::MessageDelta {
            message_id: "m1".to_string(),
            delta: "Hello from TestBackend".to_string(),
            block: Some(crate::protocol::DeltaBlock { index: 0 }),
            text: None,
            content: None,
        });

        let drawn = term.draw(|f| render(f, &state));
        assert!(drawn.is_ok());

        let buf = term.backend().buffer();
        let content: String = buf
            .content()
            .iter()
            .map(ratatui::buffer::Cell::symbol)
            .collect();
        assert!(content.contains("octocode"));
        assert!(content.contains("Hello from TestBackend"));
        assert!(content.contains("◒ streaming"));
    }
}
