//! Mermaid fences through `markdown::render`: a diagram when it parses and fits, the code fence otherwise.

use std::time::Instant;

use ratatui::style::Style;

use crate::store::Store;
use crate::theme::{ColorMode, Theme};
use crate::ui::component::Ctx;
use crate::ui::markdown::{Options, render_with};

const FLOW: &str = "```mermaid\ngraph LR\n  A --> B\n```";

fn rows_with(source: &str, width: u16, options: &Options, mermaid_rendering: &str) -> Vec<String> {
    let mut store = Store::new();
    store.session.meta.settings.mermaid_rendering = mermaid_rendering.to_string();
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let layout = render_with(
        source,
        &Ctx::new(&store, &theme, Instant::now(), 0.0),
        width,
        Style::default(),
        0,
        options,
    );
    layout
        .lines
        .iter()
        .map(|line| {
            line.spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect()
        })
        .collect()
}

fn rows(source: &str, width: u16) -> Vec<String> {
    rows_with(source, width, &Options::default(), "final")
}

const CODE: [&str; 3] = [
    "  mermaid                         [copy]",
    "  graph LR",
    "    A --> B",
];

#[test]
fn a_diagram_that_fits_replaces_the_fence() {
    let drawn = rows(FLOW, 40);
    assert_eq!(drawn[0].trim_end(), "┌───┐    ┌───┐");
    assert!(drawn.iter().any(|row| row.contains('▶')), "{drawn:?}");
    assert!(
        drawn.iter().all(|row| !row.contains("mermaid")),
        "{drawn:?}"
    );
}

#[test]
fn an_info_string_with_extra_words_still_names_mermaid() {
    let drawn = rows("```Mermaid title=x\ngraph LR\n  A --> B\n```", 40);
    assert!(drawn[0].starts_with('┌'), "{drawn:?}");
}

#[test]
fn a_diagram_wider_than_the_width_draws_the_fence() {
    // Too narrow for the button: prepends the dim fallback notice and keeps the fence label only.
    assert_eq!(
        rows(FLOW, 13),
        [
            format!(
                "(diagram wider than 13 cols {} showing source)",
                crate::theme::glyphs::set().em_dash
            ),
            "  mermaid".to_string(),
            "  graph LR".to_string(),
            "    A --> B".to_string(),
        ]
    );
}

#[test]
fn an_unparsable_diagram_draws_the_fence() {
    assert_eq!(
        rows("```mermaid\ngraph TD\n```", 40),
        ["  mermaid                         [copy]", "  graph TD"]
    );
}

#[test]
fn a_diagram_with_warnings_draws_the_fence_and_a_warning_row() {
    let drawn = rows("```mermaid\ngraph TD\n A[Start --> B\n```", 40);
    assert_eq!(
        drawn,
        [
            "  mermaid                         [copy]",
            "  graph TD",
            "   A[Start --> B",
            "Mermaid diagram not rendered: node \"A\": label is missing its closing `]`",
        ]
    );
}

#[test]
fn plain_diagrams_and_the_off_setting_draw_the_fence() {
    let plain = Options {
        plain_diagrams: true,
        ..Options::default()
    };
    assert_eq!(rows_with(FLOW, 40, &plain, "final"), CODE);
    assert_eq!(rows_with(FLOW, 40, &Options::default(), "off"), CODE);
}

#[test]
fn wide_subgraph_falls_back_to_source_instead_of_empty_box() {
    let wide_sub = "```mermaid\ngraph LR\n  subgraph Group\n    A[AlphaNode] --> B[BetaNode] --> C[GammaNode] --> D[DeltaNode]\n  end\n```";
    let drawn = rows(wide_sub, 30);
    assert!(
        drawn.iter().any(|r| r.contains("showing source")),
        "wide subgraph must fall back to source with width note, got {drawn:?}"
    );
    assert!(
        drawn.iter().any(|r| r.contains("subgraph Group")),
        "source lines must render on fallback, got {drawn:?}"
    );
}
