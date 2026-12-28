//! The model picker (`/model`, Ctrl+L): models of the snapshot (`session.models`, kept current by
//! `session.models` events), grouped under provider headings (`<provider> · <kind>`, repeated where the window starts
//! inside a group), the current model marked `✓` and listed first, the startup default next, its provider first;
//! each row ends with its badges (` · default`, ` · new`, ` · deprecated`, kept while the id is cut), and a deprecated
//! id is dimmed. Under the title, the startup-default line (`Startup default (<source>): provider/id`). Fuzzy search
//! over `provider provider/id provider id name` (and `default` for the startup default; a prefix of `default` lists
//! it first), a query ending in `provider/` keeps that provider, results regrouped by provider; `←`/`→` step the
//! provider filter (`Provider: all  ←/→ switch`). `open{view: "model", query}` seeds the search
//! (`overlay.data.model_query`). Enter sends `app setModel` (WIRE.md §5: the only model frame; RPC `set_model` is
//! refused); `ctrl+s` also saves the highlighted model as the global startup default and `alt+s` as this project's;
//! Esc cancels.
//!
//! Not drawn: the scope line (`scoped` shortcuts) and the model details.

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use std::cell::Cell;

use ratatui::text::{Line, Span};

use crate::keymap::cmd;
use crate::protocol::{Billing, CommandBody, ModelBadge, ModelOption};
use crate::store::{Action, Outgoing, OverlayAction, Store};
use crate::text::{str_width, truncate};
use crate::theme::{Token, glyphs};
use crate::ui::component::{Ctx, Hint};

use super::picker::{
    Entry, PickSource, Select, hint, inner_width, key_text, move_hint, plain, stamp_of,
};

#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum ConfirmMode {
    #[default]
    Switch,
    GlobalDefault,
    ProjectDefault,
}

impl ConfirmMode {
    fn step(self, forward: bool) -> Self {
        match (self, forward) {
            (Self::Switch, true) | (Self::ProjectDefault, false) => Self::GlobalDefault,
            (Self::GlobalDefault, true) | (Self::Switch, false) => Self::ProjectDefault,
            (Self::ProjectDefault, true) | (Self::GlobalDefault, false) => Self::Switch,
        }
    }

    fn header_label(self) -> &'static str {
        match self {
            Self::Switch => "switch chat",
            Self::GlobalDefault => "set default (global)",
            Self::ProjectDefault => "set project default",
        }
    }

    fn hint_label(self) -> &'static str {
        match self {
            Self::Switch => "switch",
            Self::GlobalDefault => "set default",
            Self::ProjectDefault => "project default",
        }
    }

    fn persist_and_scope(self) -> (bool, Option<String>) {
        match self {
            Self::Switch => (false, None),
            Self::GlobalDefault => (true, None),
            Self::ProjectDefault => (true, Some("project".to_string())),
        }
    }
}

#[derive(Default)]
pub struct ModelSource {
    /// The provider shown, switched with `←`/`→`; `None` shows every provider.
    provider: Option<String>,
    /// What `Enter` performs, cycled with `Tab`/`Shift+Tab` so users can switch or set default without modifier chords.
    mode: ConfirmMode,
    reset: bool,
    area_width: Cell<u16>,
}

fn is_current(store: &Store, model: &ModelOption) -> bool {
    store
        .session
        .model
        .as_ref()
        .is_some_and(|current| current.id == model.id && current.provider == model.provider)
}

/// Whether a new chat starts with `model` (`isDefaultModel`).
fn is_default(model: &ModelOption) -> bool {
    model.badges.contains(&ModelBadge::StartupDefault)
}

/// A query that is a prefix of `default` lists the startup default first (`isDefaultSearch`).
fn is_default_search(query: &str) -> bool {
    let query = query.trim().to_lowercase();
    !query.is_empty() && "default".starts_with(&query)
}

/// Indices into `session.models` in display order (`sortModelItems`): the current model first, the startup default
/// second, then by provider, provider groups kept together in that order.
fn ordered(store: &Store) -> Vec<usize> {
    let models = &store.session.models;
    let mut order: Vec<usize> = (0..models.len()).collect();
    order.sort_by(|a, b| {
        let (a, b) = (&models[*a], &models[*b]);
        is_current(store, b)
            .cmp(&is_current(store, a))
            .then_with(|| is_default(b).cmp(&is_default(a)))
            .then_with(|| a.provider.to_lowercase().cmp(&b.provider.to_lowercase()))
    });
    grouped(models, order)
}

/// Compact context window label (`1M`, `200k`, `128k`).
fn format_context_window(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        let millions = format!("{:.1}", tokens as f64 / 1_000_000.0);
        format!("{}M", millions.strip_suffix(".0").unwrap_or(&millions))
    } else if tokens >= 10_000 {
        format!("{}k", tokens / 1_000)
    } else if tokens >= 1_000 {
        let thousands = format!("{:.1}", tokens as f64 / 1_000.0);
        format!("{}k", thousands.strip_suffix(".0").unwrap_or(&thousands))
    } else {
        tokens.to_string()
    }
}

/// Compact list price in US dollars per million tokens (`$3`, `$0.25`, `$1.5`).
fn format_price(dollars: f64) -> String {
    if (dollars - dollars.round()).abs() < 0.005 {
        format!("${:.0}", dollars.round())
    } else if ((dollars * 10.0) - (dollars * 10.0).round()).abs() < 0.05 {
        format!("${dollars:.1}")
    } else {
        format!("${dollars:.2}")
    }
}

/// Compact researcher metadata shown right-aligned when the modal has room: context window, pricing or `plan`,
/// and `∴` for reasoning-capable models.
fn meta_spans(ctx: &Ctx<'_>, model: &ModelOption) -> Vec<Span<'static>> {
    let mut parts: Vec<String> = Vec::new();
    if let Some(window) = model.context_window.filter(|&w| w > 0) {
        parts.push(format_context_window(window));
    }
    let has_wire_meta = model.context_window.is_some()
        || model.cost.is_some()
        || model.reasoning.is_some()
        || model.kind.is_some();
    if model.billing == Billing::Plan && has_wire_meta {
        parts.push("plan".to_string());
    } else if let Some(cost) = model.cost.as_ref() {
        if cost.input > 0.0 || cost.output > 0.0 {
            parts.push(format!(
                "{}/{}",
                format_price(cost.input),
                format_price(cost.output)
            ));
        } else if model.billing == Billing::Metered {
            parts.push("free".to_string());
        }
    }
    if model.reasoning == Some(true) {
        parts.push(glyphs::set().thinking.to_string());
    }
    if parts.is_empty() {
        return Vec::new();
    }
    let mut spans = Vec::with_capacity(parts.len() * 2 - 1);
    for (i, part) in parts.into_iter().enumerate() {
        if i > 0 {
            spans.push(Span::styled(glyphs::set().sep, ctx.theme.style(Token::Dim)));
        }
        spans.push(Span::styled(part, ctx.theme.style(Token::Muted)));
    }
    spans
}

/// The badges after a model's id (`modelRow`): ` · default` (accent), ` · new` (success), ` · off` / ` · deprecated` (muted), ` · needs key` (warning).
fn badge_spans(ctx: &Ctx<'_>, model: &ModelOption) -> Vec<Span<'static>> {
    let mut spans = Vec::new();
    for (badge, word, token) in [
        (ModelBadge::StartupDefault, "default", Token::Accent),
        (ModelBadge::New, "new", Token::Success),
        (ModelBadge::Off, "off", Token::Muted),
        (ModelBadge::NeedsKey, "needs key", Token::Warning),
        (ModelBadge::Deprecated, "deprecated", Token::Muted),
    ] {
        if model.badges.contains(&badge) {
            spans.push(Span::styled(glyphs::set().sep, ctx.theme.style(Token::Dim)));
            spans.push(Span::styled(word, ctx.theme.style(token)));
        }
    }
    spans
}

/// Keeps provider sections together, in order of their first model, with the order inside each kept
/// (`groupModelItems`).
fn grouped(models: &[ModelOption], order: Vec<usize>) -> Vec<usize> {
    let mut groups: Vec<(&str, Vec<usize>)> = Vec::new();
    for index in order {
        let provider = models[index].provider.as_str();
        match groups.iter_mut().find(|(name, _)| *name == provider) {
            Some((_, group)) => group.push(index),
            None => groups.push((provider, vec![index])),
        }
    }
    groups.into_iter().flat_map(|(_, group)| group).collect()
}

/// The providers the filter steps through, in list order (`providersOf`).
pub fn providers(store: &Store) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for index in ordered(store) {
        let provider = &store.session.models[index].provider;
        if !names.contains(provider) {
            names.push(provider.clone());
        }
    }
    names
}

/// Score how well `token` matches a single lowercased field (`id`, `provider`, `name`, or `"default"`).
/// Lower is better; `None` means no match. Avoids loose cross-field subsequence matches.
fn score_field(token: &str, field: &str) -> Option<f64> {
    if field.is_empty() {
        return None;
    }
    if field == token {
        return Some(-200.0);
    }
    if field.starts_with(token) {
        return Some(-150.0 + (field.len() - token.len()) as f64 * 0.05);
    }
    if let Some(pos) = field.find(token) {
        let boundary = field[..pos]
            .chars()
            .next_back()
            .is_some_and(|ch| ch.is_whitespace() || matches!(ch, '-' | '_' | '.' | '/' | ':'));
        let base = if boundary { -120.0 } else { -80.0 };
        return Some(base + pos as f64 * 0.1 + field.len() as f64 * 0.01);
    }
    // Punctuation-insensitive substring match (`gpt5` matches `gpt-5`, `v4flash` matches `v4-flash`).
    let norm_token: String = token.chars().filter(|ch| ch.is_alphanumeric()).collect();
    if norm_token.chars().count() >= 2 {
        let norm_field: String = field.chars().filter(|ch| ch.is_alphanumeric()).collect();
        if let Some(pos) = norm_field.find(&norm_token) {
            return Some(-60.0 + pos as f64 * 0.1 + norm_field.len() as f64 * 0.01);
        }
    }
    None
}

/// Score `model` against all whitespace- and slash-separated tokens in `query`. Lower is better.
fn score_model(model: &ModelOption, tokens: &[String]) -> Option<f64> {
    let id = model.id.to_lowercase();
    let provider = model.provider.to_lowercase();
    let name = model.name.to_lowercase();
    let is_def = is_default(model);
    let mut total = 0.0;
    for token in tokens {
        let mut best: Option<f64> = None;
        let mut consider = |score: Option<f64>, bias: f64| {
            if let Some(s) = score {
                let adjusted = s + bias;
                if best.is_none_or(|cur| adjusted < cur) {
                    best = Some(adjusted);
                }
            }
        };
        consider(score_field(token, &id), -20.0);
        consider(score_field(token, &name), -10.0);
        consider(score_field(token, &provider), 0.0);
        if is_def {
            consider(score_field(token, "default"), 0.0);
        }
        total += best?;
    }
    Some(total)
}

/// The line under the title: which model a new chat starts with and which settings decide it.
fn startup_text(store: &Store) -> String {
    let Some(startup) = store.session.startup_model.as_ref() else {
        return "Startup default: automatic".to_string();
    };
    let source = startup.source.as_str();
    match (startup.provider.as_deref(), startup.id.as_deref()) {
        (Some(provider), Some(id)) => format!(
            "Startup default ({source}): {}/{}",
            plain(provider),
            plain(id)
        ),
        (Some(provider), None) => format!(
            "Startup provider ({source}): {}{}automatic model",
            plain(provider),
            glyphs::set().sep
        ),
        _ => "Startup default: automatic".to_string(),
    }
}

impl ModelSource {
    /// The provider filter in force: dropped once its provider is gone (`filterByProvider`).
    fn filter<'a>(&'a self, names: &[String]) -> Option<&'a str> {
        self.provider
            .as_deref()
            .filter(|provider| names.iter().any(|name| name == provider))
    }
}

impl PickSource for ModelSource {
    fn render_width(&self, area_width: u16) {
        self.area_width.set(area_width);
    }

    fn title(&self, _store: &Store) -> String {
        "Choose a model for this chat".to_string()
    }

    fn header(&self, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
        let names = providers(ctx.store);
        let shown = self.filter(&names).map_or_else(|| "all".to_string(), plain);
        vec![
            Line::from(Span::styled(
                startup_text(ctx.store),
                ctx.theme.style(Token::Muted),
            )),
            Line::from(vec![
                Span::styled("Provider: ", ctx.theme.style(Token::Muted)),
                Span::styled(shown, ctx.theme.style(Token::Accent)),
                Span::styled(
                    format!(
                        "  {}/{} switch  ",
                        crate::theme::glyphs::set().arrow_left,
                        crate::theme::glyphs::set().arrow_right
                    ),
                    ctx.theme.style(Token::Muted),
                ),
                Span::styled("Enter: ", ctx.theme.style(Token::Muted)),
                Span::styled(self.mode.header_label(), ctx.theme.style(Token::Accent)),
                Span::styled("  tab mode", ctx.theme.style(Token::Muted)),
            ]),
        ]
    }

    fn entries(&self, ctx: &Ctx<'_>, query: &str) -> Option<Vec<Entry>> {
        let store = ctx.store;
        let models = &store.session.models;
        if models.is_empty()
            && store.session.cursor.is_none()
            && (store.app.owns_host || matches!(store.session.link, crate::store::Link::Connected))
        {
            return None;
        }
        let names = providers(store);
        let filter = self.filter(&names);
        let mut indices: Vec<usize> = ordered(store)
            .into_iter()
            .filter(|index| filter.is_none_or(|name| models[*index].provider == name))
            .collect();
        if !query.is_empty() {
            // `provider/` keeps that provider; every token must match a model field.
            let mut candidates = indices.clone();
            if let Some(provider) = query.strip_suffix('/') {
                candidates.retain(|index| models[*index].provider.eq_ignore_ascii_case(provider));
            }
            let tokens: Vec<String> = query
                .split(|ch: char| ch.is_whitespace() || ch == '/')
                .filter(|token| !token.is_empty())
                .map(str::to_lowercase)
                .collect();
            let ranked: Vec<usize> = if tokens.is_empty() {
                candidates
            } else {
                let mut hits: Vec<(usize, f64)> = candidates
                    .into_iter()
                    .filter_map(|index| {
                        score_model(&models[index], &tokens).map(|score| (index, score))
                    })
                    .collect();
                hits.sort_by(|a, b| a.1.total_cmp(&b.1));
                hits.into_iter().map(|(index, _)| index).collect()
            };
            indices = if is_default_search(query) {
                // The startup default first, then the matches in their ranked order (`filter`).
                let mut first: Vec<usize> = indices
                    .iter()
                    .copied()
                    .filter(|index| is_default(&models[*index]))
                    .collect();
                let rest: Vec<usize> = ranked
                    .into_iter()
                    .filter(|index| !first.contains(index))
                    .collect();
                first.extend(rest);
                first
            } else {
                grouped(models, ranked)
            };
        }
        // The badges keep their room; the id is cut first (`modelRow`: the cursor and the mark take four columns).
        let cols = match self.area_width.get() {
            0 => store.app.cols,
            w => w,
        };
        let width = inner_width(cols);
        let mut last: Option<&str> = None;
        let mut entries = Vec::with_capacity(indices.len());
        for index in indices {
            let model = &models[index];
            let heading = (last != Some(model.provider.as_str())).then(|| {
                let provider = plain(&model.provider);
                let text = match model.kind.as_ref() {
                    Some(kind) => format!("{provider}{}{}", glyphs::set().sep, kind.as_str()),
                    None => provider,
                };
                Line::from(Span::styled(text, ctx.theme.bold(Token::Accent)))
            });
            last = Some(model.provider.as_str());
            let mark = if is_current(store, model) {
                format!("{} ", glyphs::set().state(&crate::protocol::UiState::Done))
            } else {
                "  ".to_string()
            };
            let badges = badge_spans(ctx, model);
            let badges_w: usize = badges.iter().map(|span| str_width(&span.content)).sum();
            let meta = meta_spans(ctx, model);
            let meta_w: usize = meta.iter().map(|span| str_width(&span.content)).sum();
            let id_plain = plain(&model.id);
            let id_w = str_width(&id_plain);
            let room_without_meta = width.saturating_sub(4 + badges_w);
            let show_meta = meta_w > 0 && room_without_meta >= id_w.min(20) + 2 + meta_w;
            let room = if show_meta {
                room_without_meta - 2 - meta_w
            } else {
                room_without_meta
            };
            // A state never rests on colour alone: a deprecated or disabled id is dimmed and its badge says so.
            let id_token = if model.badges.contains(&ModelBadge::Deprecated)
                || model.badges.contains(&ModelBadge::Off)
            {
                Token::Dim
            } else {
                Token::Text
            };
            let shown_id = truncate(&id_plain, room).into_owned();
            let shown_id_w = str_width(&shown_id);
            let mut line = vec![
                Span::styled(mark, ctx.theme.style(Token::Accent)),
                Span::styled(shown_id, ctx.theme.style(id_token)),
            ];
            line.extend(badges);
            if show_meta {
                let gap = room_without_meta.saturating_sub(shown_id_w + meta_w).max(2);
                line.push(Span::raw(" ".repeat(gap)));
                line.extend(meta);
            }
            entries.push(Entry {
                heading,
                id: index,
                lines: vec![Line::from(line)],
                accent: vec![(1, true)],
                anchor: 0,
            });
        }
        Some(entries)
    }

    fn stamp(&self, store: &Store) -> Option<u64> {
        let loading = store.session.models.is_empty()
            && store.session.cursor.is_none()
            && (store.app.owns_host || matches!(store.session.link, crate::store::Link::Connected));
        if loading {
            // While waiting on the host snapshot, return `None` so `PickerLayer` re-evaluates
            // `entries()` each frame and animates `loading_line` smoothly (`INFO_STEP`).
            return None;
        }
        let current = store
            .session
            .model
            .as_ref()
            .map(|model| (model.provider.as_str(), model.id.as_str()));
        let startup = store.session.startup_model.as_ref().map(|startup| {
            (
                startup.source.as_str(),
                startup.provider.as_deref(),
                startup.id.as_deref(),
            )
        });
        let models = stamp_of(
            store
                .session
                .models
                .iter()
                .map(|model| {
                    (
                        model.provider.as_str(),
                        model.id.as_str(),
                        model.name.as_str(),
                        model
                            .kind
                            .as_ref()
                            .map(crate::protocol::ProviderKind::as_str),
                    )
                })
                .chain(current.map(|(provider, id)| (provider, id, "", None))),
        );
        // The badges, metadata, and the width the ids are cut to.
        let badges = stamp_of(store.session.models.iter().map(|model| {
            (
                is_default(model),
                model.badges.contains(&ModelBadge::New),
                model.badges.contains(&ModelBadge::Deprecated),
                model.badges.contains(&ModelBadge::Off),
                model.badges.contains(&ModelBadge::NeedsKey),
                model.context_window,
                model.reasoning,
                model.billing.as_str(),
                model
                    .cost
                    .as_ref()
                    .map(|cost| (cost.input.to_bits(), cost.output.to_bits())),
            )
        }));
        let cols = match self.area_width.get() {
            0 => store.app.cols,
            w => w,
        };
        Some(stamp_of([
            models,
            badges,
            stamp_of([startup]),
            u64::from(loading),
            u64::from(cols),
            self.mode as u64,
        ]))
    }

    fn empty(&self, store: &Store, query: &str) -> (String, Option<String>) {
        if !query.trim().is_empty() {
            return (format!("No models match \"{}\"", query.trim()), None);
        }
        if store.session.models.is_empty() {
            return (
                "No models: open /providers to connect one (account sign-in, API key or external agent)."
                    .to_string(),
                None,
            );
        }
        ("No models".to_string(), None)
    }

    fn confirm(&mut self, id: usize, store: &Store) -> Vec<Action> {
        let Some(model) = store.session.models.get(id) else {
            return Vec::new();
        };
        let (persist, scope) = self.mode.persist_and_scope();
        vec![Action::Send(Outgoing::App(CommandBody::SetModel {
            provider: model.provider.clone(),
            model_id: model.id.clone(),
            persist,
            scope,
        }))]
    }

    fn key(
        &mut self,
        key: &KeyEvent,
        store: &Store,
        current: Option<usize>,
        _query: &str,
    ) -> Option<Vec<Action>> {
        if matches!(key.code, KeyCode::Tab | KeyCode::BackTab) {
            if key.kind != KeyEventKind::Release {
                self.mode = self.mode.step(key.code == KeyCode::Tab);
            }
            return Some(Vec::new());
        }
        let macos_opt_s = matches!(key.code, KeyCode::Char(ch) if ch as u32 == 0x00DF)
            && (key.modifiers.is_empty() || key.modifiers == KeyModifiers::ALT);
        let project =
            (key.code == KeyCode::Char('s') && key.modifiers == KeyModifiers::ALT) || macos_opt_s;
        if project || store.keymap.is(cmd::MODELS_SAVE, key) {
            if key.kind == KeyEventKind::Release {
                return Some(Vec::new());
            }
            let model = store.session.models.get(current?)?;
            // Switches to the model and saves it as the startup default: this project's with `alt+s`.
            return Some(vec![
                Action::Send(Outgoing::App(CommandBody::SetModel {
                    provider: model.provider.clone(),
                    model_id: model.id.clone(),
                    persist: true,
                    scope: project.then(|| "project".to_string()),
                })),
                Action::Overlay(OverlayAction::CloseTop),
            ]);
        }
        let forward = if store.keymap.is(cmd::CURSOR_LEFT, key) {
            false
        } else if store.keymap.is(cmd::CURSOR_RIGHT, key) {
            true
        } else {
            return None;
        };
        // The stops are "all", then each provider (`stepProvider`).
        let names = providers(store);
        let mut stops: Vec<Option<&str>> = vec![None];
        stops.extend(names.iter().map(|name| Some(name.as_str())));
        let at = stops
            .iter()
            .position(|stop| *stop == self.filter(&names))
            .unwrap_or(0);
        let next = if forward {
            (at + 1) % stops.len()
        } else {
            (at + stops.len() - 1) % stops.len()
        };
        self.provider = stops[next].map(str::to_string);
        self.reset = true;
        Some(Vec::new())
    }

    fn take_select(&mut self) -> Option<Select> {
        std::mem::take(&mut self.reset).then_some(Select::First)
    }

    fn initial(&self, store: &Store, entries: &[Entry]) -> usize {
        entries
            .iter()
            .position(|entry| {
                store
                    .session
                    .models
                    .get(entry.id)
                    .is_some_and(|model| is_current(store, model))
            })
            .unwrap_or(0)
    }

    fn sticky_headings(&self) -> bool {
        true
    }

    fn detail(&self, ctx: &Ctx<'_>, id: Option<usize>) -> Vec<Line<'static>> {
        let Some(model) = id.and_then(|id| ctx.store.session.models.get(id)) else {
            return Vec::new();
        };
        let sep = glyphs::set().sep;
        let mut parts: Vec<String> = Vec::new();
        let name = plain(&model.name);
        let id_clean = plain(&model.id);
        let full_id = format!("{}/{id_clean}", plain(&model.provider));
        if !name.is_empty()
            && !name.eq_ignore_ascii_case(&id_clean)
            && !name.eq_ignore_ascii_case(&full_id)
        {
            parts.push(name);
        }
        parts.push(plain(&model.provider));
        if let Some(window) = model.context_window.filter(|&w| w > 0) {
            parts.push(format!("{} ctx", format_context_window(window)));
        }
        if model.billing == Billing::Plan {
            parts.push("plan".to_string());
        } else if let Some(cost) = model.cost.as_ref()
            && (cost.input > 0.0 || cost.output > 0.0)
        {
            parts.push(format!(
                "{}/{} /M",
                format_price(cost.input),
                format_price(cost.output)
            ));
        }
        if model.reasoning == Some(true) {
            parts.push("reasoning".to_string());
        }
        if is_current(ctx.store, model) {
            parts.push("active".to_string());
        }
        if is_default(model) {
            parts.push("startup default".to_string());
        }
        vec![Line::from(Span::styled(
            parts.join(sep),
            ctx.theme.style(Token::Muted),
        ))]
    }

    fn hints(&self, store: &Store, has_rows: bool, _query: &str) -> Vec<Hint> {
        let cancel = hint(key_text(store, cmd::SELECT_CANCEL), "cancel", 0);
        if !has_rows {
            return vec![cancel];
        }
        let project_key = if cfg!(target_os = "macos") {
            "opt+s"
        } else {
            "alt+s"
        };
        // `pickerHints` without the details key (not offered here).
        vec![
            move_hint(store, 1),
            hint(
                key_text(store, cmd::SELECT_CONFIRM),
                self.mode.hint_label(),
                1,
            ),
            hint(key_text(store, cmd::MODELS_SAVE), "set default", 2),
            hint(project_key, "project default", 3),
            cancel,
        ]
    }
}

#[cfg(test)]
mod tests {
    use ratatui::crossterm::event::KeyCode;

    use super::super::picker::PickerLayer;
    use super::super::picker::testing::{draw, key, screen, typed};
    use super::*;
    use crate::protocol::{Billing, ProviderKind};
    use crate::ui::component::{KeyOutcome, Layer};

    fn option(provider: &str, id: &str) -> ModelOption {
        ModelOption {
            provider: provider.into(),
            id: id.into(),
            name: id.into(),
            billing: Billing::Plan,
            cost: None,
            reasoning: None,
            context_window: Some(200_000),
            kind: Some(ProviderKind::Subscription),
            ..ModelOption::default()
        }
    }

    fn store() -> Store {
        let mut store = Store::new();
        store.session.models = vec![
            option("openai", "gpt-5"),
            option("anthropic", "claude-opus"),
            option("anthropic", "claude-haiku"),
        ];
        store
    }

    fn layer(store: &Store) -> PickerLayer<ModelSource> {
        let mut layer = PickerLayer::new(2, ModelSource::default());
        layer.sync(store);
        layer
    }

    #[test]
    fn groups_models_under_provider_headings() {
        let store = store();
        let (rows, _) = draw(&layer(&store), &store, 90, 18);
        let text = screen(&rows);
        let anthropic = text.find("anthropic · subscription").expect(&text);
        let openai = text.find("openai · subscription").expect(&text);
        assert!(anthropic < openai, "providers sort by name: {text}");
        assert!(text.contains("Provider: all  ←/→ switch"), "{text}");
        assert!(
            text.contains("↑/↓ move · enter switch · ctrl+s set default · esc/ctrl+c cancel"),
            "{text}"
        );
    }

    #[test]
    fn enter_sends_app_set_model_for_the_highlighted_model() {
        let store = store();
        let mut layer = layer(&store);
        let KeyOutcome::Consumed(actions) = layer.handle_key(&key(KeyCode::Enter), &store) else {
            panic!("not consumed");
        };
        assert_eq!(
            actions[0],
            Action::Send(Outgoing::App(CommandBody::SetModel {
                provider: "anthropic".into(),
                model_id: "claude-opus".into(),
                persist: false,
                scope: None,
            }))
        );
    }

    #[test]
    fn ctrl_s_switches_and_saves_the_highlighted_model_as_the_default_then_closes() {
        use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        let store = store();
        let mut layer = layer(&store);
        let save = KeyEvent::new(KeyCode::Char('s'), KeyModifiers::CONTROL);
        let KeyOutcome::Consumed(actions) = layer.handle_key(&save, &store) else {
            panic!("not consumed");
        };
        assert_eq!(
            actions,
            vec![
                Action::Send(Outgoing::App(CommandBody::SetModel {
                    provider: "anthropic".into(),
                    model_id: "claude-opus".into(),
                    persist: true,
                    scope: None,
                })),
                Action::Overlay(OverlayAction::CloseTop),
            ]
        );
        let (rows, _) = draw(&layer, &store, 90, 18);
        assert!(screen(&rows).contains("set default"));
    }

    #[test]
    fn alt_s_saves_the_highlighted_model_as_the_project_default() {
        let store = store();
        let mut layer = layer(&store);
        let save = KeyEvent::new(KeyCode::Char('s'), KeyModifiers::ALT);
        let KeyOutcome::Consumed(actions) = layer.handle_key(&save, &store) else {
            panic!("not consumed");
        };
        assert_eq!(
            actions,
            vec![
                Action::Send(Outgoing::App(CommandBody::SetModel {
                    provider: "anthropic".into(),
                    model_id: "claude-opus".into(),
                    persist: true,
                    scope: Some("project".into()),
                })),
                Action::Overlay(OverlayAction::CloseTop),
            ]
        );
        let (rows, _) = draw(&layer, &store, 120, 18);
        assert!(screen(&rows).contains("project default"));
    }

    #[test]
    fn right_steps_the_provider_filter_and_wraps_to_all() {
        let store = store();
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Right), &store);
        let (rows, _) = draw(&layer, &store, 90, 18);
        let text = screen(&rows);
        assert!(text.contains("Provider: anthropic"), "{text}");
        assert!(!text.contains("gpt-5"), "{text}");
        layer.handle_key(&key(KeyCode::Right), &store);
        layer.handle_key(&key(KeyCode::Right), &store);
        let (rows, _) = draw(&layer, &store, 90, 18);
        assert!(screen(&rows).contains("Provider: all"));
        layer.handle_key(&key(KeyCode::Left), &store);
        let (rows, _) = draw(&layer, &store, 90, 18);
        assert!(screen(&rows).contains("Provider: openai"));
    }

    #[test]
    fn a_provider_slash_query_keeps_that_provider() {
        let store = store();
        let mut layer = layer(&store);
        typed(&mut layer, &store, "openai/");
        let (rows, _) = draw(&layer, &store, 90, 18);
        let text = screen(&rows);
        assert!(text.contains("gpt-5"), "{text}");
        assert!(!text.contains("claude"), "{text}");
    }

    #[test]
    fn search_results_are_regrouped_by_provider() {
        let mut store = store();
        store.session.models = vec![
            option("anthropic", "x-one"),
            option("openai", "x-two"),
            option("anthropic", "x-three"),
        ];
        let mut layer = layer(&store);
        typed(&mut layer, &store, "x");
        let (rows, _) = draw(&layer, &store, 90, 18);
        let text = screen(&rows);
        assert_eq!(
            text.matches("anthropic · subscription").count(),
            1,
            "{text}"
        );
        let one = text.find("x-one").expect(&text);
        let three = text.find("x-three").expect(&text);
        let two = text.find("x-two").expect(&text);
        // The anthropic models stay together on one side of the openai one, in their ranked order.
        assert!(one < three && (one < two) == (three < two), "{text}");
    }

    #[test]
    fn search_rejects_loose_cross_field_subsequences_and_matches_compact_tokens() {
        let mut store = store();
        store.session.models = vec![
            option("google", "gemini-pro-preview-thinking"),
            option("openai", "gpt-5"),
            option("anthropic", "claude-sonnet-5-5"),
        ];
        let mut picker = layer(&store);
        typed(&mut picker, &store, "gpt");
        let text = screen(&draw(&picker, &store, 90, 18).0);
        assert!(text.contains("gpt-5"), "{text}");
        assert!(!text.contains("gemini-pro-preview-thinking"), "{text}");

        let mut picker = layer(&store);
        typed(&mut picker, &store, "gpt5");
        let text = screen(&draw(&picker, &store, 90, 18).0);
        assert!(text.contains("gpt-5"), "{text}");
        assert!(!text.contains("claude-sonnet-5-5"), "{text}");
    }

    #[test]
    fn the_startup_default_line_names_the_model_and_the_settings_that_decide_it() {
        use crate::protocol::{StartupModel, StartupModelSource};
        let mut store = store();
        let shown = |store: &Store| screen(&draw(&layer(store), store, 90, 18).0);
        assert!(
            shown(&store).contains("Startup default: automatic"),
            "{}",
            shown(&store)
        );
        store.session.startup_model = Some(StartupModel {
            source: StartupModelSource::Project,
            provider: Some("openai".into()),
            id: Some("gpt-5".into()),
            thinking_level: None,
        });
        let text = shown(&store);
        assert!(
            text.contains("Startup default (project): openai/gpt-5"),
            "{text}"
        );
        store.session.startup_model = Some(StartupModel {
            source: StartupModelSource::Global,
            provider: Some("anthropic".into()),
            id: None,
            thinking_level: None,
        });
        let text = shown(&store);
        assert!(
            text.contains("Startup provider (global): anthropic · automatic model"),
            "{text}"
        );
    }

    fn badged(store: &mut Store) {
        store.session.models = vec![
            option("openai", "gpt-5"),
            option("anthropic", "claude-opus"),
            option("anthropic", "claude-haiku"),
            option("zeta", "zeta-old"),
        ];
        store.session.models[0].badges = vec![ModelBadge::StartupDefault];
        store.session.models[2].badges = vec![ModelBadge::New];
        store.session.models[3].badges = vec![ModelBadge::Deprecated];
        store.session.model = Some(crate::protocol::Model {
            provider: "anthropic".into(),
            id: "claude-opus".into(),
            name: "claude-opus".into(),
            input: Vec::new(),
            thinking_level: None,
            thinking_levels: None,
            billing: None,
            kind: None,
        });
    }

    #[test]
    fn rows_carry_their_badges_and_the_startup_default_comes_after_the_current_model() {
        let mut store = store();
        badged(&mut store);
        let (rows, _) = draw(&layer(&store), &store, 90, 20);
        let text = screen(&rows);
        assert!(text.contains("gpt-5 · default"), "{text}");
        assert!(text.contains("claude-haiku · new"), "{text}");
        assert!(text.contains("zeta-old · deprecated"), "{text}");
        assert!(!text.contains("claude-opus ·"), "{text}");
        // Current first (anthropic), the startup default's provider next, then by provider.
        let at = |word: &str| text.find(word).unwrap_or_else(|| panic!("{word}: {text}"));
        assert!(at("claude-opus") < at("gpt-5"), "{text}");
        assert!(at("gpt-5") < at("zeta-old"), "{text}");
    }

    #[test]
    fn a_prefix_of_default_lists_the_startup_default_first() {
        let mut store = store();
        badged(&mut store);
        let mut layer = layer(&store);
        typed(&mut layer, &store, "de");
        let (rows, _) = draw(&layer, &store, 90, 20);
        let text = screen(&rows);
        // Other ids match `de` too (`claude`, `zeta-old`); the startup default leads.
        assert!(text.contains("claude-haiku"), "{text}");
        let first = text.find("gpt-5").expect(&text);
        assert!(first < text.find("claude").expect(&text), "{text}");
        let KeyOutcome::Consumed(actions) = layer.handle_key(&key(KeyCode::Enter), &store) else {
            panic!("not consumed");
        };
        assert_eq!(
            actions[0],
            Action::Send(Outgoing::App(CommandBody::SetModel {
                provider: "openai".into(),
                model_id: "gpt-5".into(),
                persist: false,
                scope: None,
            }))
        );
    }

    #[test]
    fn a_narrow_row_cuts_the_id_and_keeps_its_badge_and_a_deprecated_id_is_dimmed() {
        use crate::ui::component::Component;
        let mut store = store();
        badged(&mut store);
        store.session.models[3].id = "zeta-a-very-long-model-identifier-that-cannot-fit".into();
        store.app.cols = 40;
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::End), &store);
        let (rows, _) = draw(&layer, &store, 40, 20);
        let text = screen(&rows);
        assert!(text.contains("· deprecated"), "{text}");
        assert!(rows.iter().all(|row| crate::text::str_width(row) <= 40));
        // Unselected, the deprecated id is dim.
        layer.handle_key(&key(KeyCode::Home), &store);
        let theme = crate::theme::Theme::default();
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let area = ratatui::layout::Rect::new(0, 0, 40, 20);
        let mut buf = ratatui::buffer::Buffer::empty(area);
        let mut view = crate::ui::ViewState::new();
        layer.render(&ctx, area, &mut buf, &mut view);
        let (rows, _) = draw(&layer, &store, 40, 20);
        let y = rows
            .iter()
            .position(|row| row.contains("zeta-a"))
            .expect("row");
        let x = rows[y]
            .find("zeta-a")
            .map(|at| crate::text::str_width(&rows[y][..at]))
            .unwrap_or(0);
        assert_eq!(
            buf[(u16::try_from(x).unwrap_or(0), u16::try_from(y).unwrap_or(0))].fg,
            theme.style(Token::Dim).fg.unwrap_or_default()
        );
    }

    #[test]
    fn the_picker_opens_with_the_search_the_open_request_seeded() {
        let mut store = store();
        store.overlay.data.model_query = Some("gpt".into());
        let layer = crate::ui::modals::build(
            &crate::store::OverlayEntry {
                id: 2,
                kind: crate::store::OverlayKind::ModelPicker,
            },
            &store,
        )
        .expect("a model picker layer");
        let (rows, _) = draw(layer.as_ref(), &store, 90, 18);
        let text = screen(&rows);
        assert!(text.contains("gpt-5"), "{text}");
        assert!(!text.contains("claude"), "{text}");
        // Closing the picker drops the seed, so the next one starts empty.
        let id = store.overlay.push(crate::store::OverlayKind::ModelPicker);
        store.overlay.remove(id);
        assert_eq!(store.overlay.data.model_query, None);
    }

    #[test]
    fn the_selected_row_takes_the_selected_row_gradient_and_the_others_stay_flat() {
        use crate::ui::component::Component;
        use ratatui::buffer::Buffer;
        use ratatui::layout::Rect;
        let store = store();
        let layer = layer(&store);
        let theme = crate::theme::Theme::default();
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let area = Rect::new(0, 0, 90, 18);
        let mut buf = Buffer::empty(area);
        let mut view = crate::ui::ViewState::new();
        layer.render(&ctx, area, &mut buf, &mut view);
        let colours_of = |label: &str| {
            let mut colours = Vec::new();
            for y in 0..area.height {
                let row: String = (0..area.width).map(|x| buf[(x, y)].symbol()).collect();
                if let Some(at) = row.find(label) {
                    let start = u16::try_from(row[..at].chars().count()).unwrap_or(0);
                    for offset in 0..u16::try_from(label.len()).unwrap_or(0) {
                        colours.push(buf[(start + offset, y)].fg);
                    }
                }
            }
            colours
        };
        let mut selected = colours_of("claude-opus");
        selected.dedup();
        assert!(selected.len() > 1, "a gradient has several colours");
        let mut other = colours_of("gpt-5");
        other.dedup();
        assert_eq!(other.len(), 1, "an unselected row is one flat colour");
    }

    #[test]
    fn a_missing_match_and_no_models_read_differently() {
        let store = store();
        let mut layer = layer(&store);
        typed(&mut layer, &store, "zzzz");
        let (rows, _) = draw(&layer, &store, 90, 14);
        assert!(screen(&rows).contains("No models match \"zzzz\" · esc clears"));
        let empty = Store::new();
        let (rows, _) = draw(
            &super::super::picker::PickerLayer::new(1, ModelSource::default()),
            &empty,
            120,
            14,
        );
        assert!(screen(&rows).contains("No models: open /providers"));
    }

    #[test]
    fn a_window_inside_a_group_repeats_its_heading() {
        let mut store = Store::new();
        store.session.models = (0..12)
            .map(|index| option("anthropic", &format!("model-{index:02}")))
            .collect();
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::End), &store);
        let (rows, _) = draw(&layer, &store, 60, 12);
        let text = screen(&rows);
        assert!(text.contains("model-11"), "{text}");
        assert!(!text.contains("model-00"), "{text}");
        assert!(text.contains("anthropic · subscription"), "{text}");
    }

    #[test]
    fn rows_register_clicks_stay_inside_narrow_widths_and_drop_controls() {
        let mut store = store();
        store.session.models[0].id = "gpt\u{1b}[31m-5\u{202e}".into();
        let (rows, view) = draw(&layer(&store), &store, 30, 16);
        assert!(rows.iter().all(|row| crate::text::str_width(row) <= 30));
        assert!(screen(&rows).contains("gpt-5"), "{}", screen(&rows));
        let clickable = view
            .interact
            .regions()
            .iter()
            .filter(|region| matches!(region.target, crate::ui::interact::Target::ListRow { .. }))
            .count();
        assert_eq!(clickable, 3);
    }

    #[test]
    fn renders_researcher_metadata_when_wide_and_omits_it_when_narrow() {
        let mut store = Store::new();
        store.session.models = vec![
            ModelOption {
                provider: "anthropic".into(),
                id: "claude-sonnet-4-5".into(),
                name: "Claude Sonnet".into(),
                billing: Billing::Metered,
                cost: Some(crate::protocol::ModelCost {
                    input: 3.0,
                    output: 15.0,
                }),
                reasoning: Some(true),
                context_window: Some(1_000_000),
                ..ModelOption::default()
            },
            ModelOption {
                provider: "anthropic".into(),
                id: "claude-haiku".into(),
                name: "Claude Haiku".into(),
                billing: Billing::Plan,
                context_window: Some(200_000),
                ..ModelOption::default()
            },
        ];
        let (wide_rows, _) = draw(&layer(&store), &store, 90, 16);
        let wide = screen(&wide_rows);
        assert!(wide.contains("1M"), "{wide}");
        assert!(wide.contains("$3/$15"), "{wide}");
        assert!(wide.contains("∴"), "{wide}");
        assert!(wide.contains("200k"), "{wide}");
        assert!(wide.contains("plan"), "{wide}");
        // Narrow modal drops metadata rather than crushing the model id.
        let (narrow_rows, _) = draw(&layer(&store), &store, 34, 16);
        let narrow = screen(&narrow_rows);
        assert!(narrow.contains("claude-sonnet-4-5"), "{narrow}");
        assert!(!narrow.contains("$3/$15"), "{narrow}");
    }

    #[test]
    fn lazy_or_connecting_session_shows_loading_and_requests_resync_until_snapshot_lands() {
        let mut store = Store::new();
        store.app.owns_host = true;
        let effects = crate::store::overlay::reduce(
            &mut store,
            OverlayAction::Open(crate::store::OverlayKind::ModelPicker),
        );
        assert_eq!(
            effects,
            vec![crate::store::Effect::Send(
                crate::protocol::ClientFrame::Resync {
                    reason: "model_picker".into(),
                }
            )]
        );
        let (rows, _) = draw(&PickerLayer::new(1, ModelSource::default()), &store, 90, 14);
        let text = screen(&rows);
        assert!(text.contains("Loading"), "{text}");
        assert!(!text.contains("No models: open /providers"), "{text}");
    }

    #[test]
    fn macos_option_s_unicode_char_saves_project_default() {
        use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        let store = store();
        let mut layer = layer(&store);
        let save = KeyEvent::new(
            KeyCode::Char(char::from_u32(0x00DF).expect("latin small sharp s")),
            KeyModifiers::NONE,
        );
        let KeyOutcome::Consumed(actions) = layer.handle_key(&save, &store) else {
            panic!("not consumed");
        };
        assert_eq!(
            actions,
            vec![
                Action::Send(Outgoing::App(CommandBody::SetModel {
                    provider: "anthropic".into(),
                    model_id: "claude-opus".into(),
                    persist: true,
                    scope: Some("project".into()),
                })),
                Action::Overlay(OverlayAction::CloseTop),
            ]
        );
    }

    #[test]
    fn provider_slash_filter_is_case_insensitive_and_context_windows_stay_compact() {
        assert_eq!(format_context_window(1_048_576), "1M");
        assert_eq!(format_context_window(4_096), "4.1k");
        assert_eq!(format_context_window(128_000), "128k");
        let store = store();
        let theme = crate::theme::Theme::octocode_dark(crate::theme::ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let entries = ModelSource::default()
            .entries(&ctx, "Anthropic/")
            .expect("entries");
        assert!(!entries.is_empty());
        assert!(
            entries
                .iter()
                .all(|entry| store.session.models[entry.id].provider == "anthropic")
        );
    }

    #[test]
    fn tab_cycles_enter_between_switch_global_default_and_project_default() {
        let store = store();
        let mut layer = layer(&store);

        assert_eq!(
            layer.handle_key(&key(KeyCode::Tab), &store),
            KeyOutcome::Consumed(Vec::new())
        );
        let (rows, _) = draw(&layer, &store, 100, 14);
        assert!(screen(&rows).contains("set default (global)"));
        let KeyOutcome::Consumed(actions) = layer.handle_key(&key(KeyCode::Enter), &store) else {
            panic!("not consumed");
        };
        assert_eq!(
            actions,
            vec![
                Action::Send(Outgoing::App(CommandBody::SetModel {
                    provider: "anthropic".into(),
                    model_id: "claude-opus".into(),
                    persist: true,
                    scope: None,
                })),
                Action::Overlay(OverlayAction::Close(2)),
            ]
        );

        let mut layer = self::layer(&store);
        let _ = layer.handle_key(&key(KeyCode::Tab), &store);
        let _ = layer.handle_key(&key(KeyCode::Tab), &store);
        let (rows, _) = draw(&layer, &store, 100, 14);
        assert!(screen(&rows).contains("set project default"));
        let KeyOutcome::Consumed(actions) = layer.handle_key(&key(KeyCode::Enter), &store) else {
            panic!("not consumed");
        };
        assert_eq!(
            actions,
            vec![
                Action::Send(Outgoing::App(CommandBody::SetModel {
                    provider: "anthropic".into(),
                    model_id: "claude-opus".into(),
                    persist: true,
                    scope: Some("project".into()),
                })),
                Action::Overlay(OverlayAction::Close(2)),
            ]
        );
    }
}
