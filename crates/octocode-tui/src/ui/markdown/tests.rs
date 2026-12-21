//! Behaviour tests for the Markdown renderer: rendered rows at several widths, styles by token, link regions, streaming.

use std::time::Instant;

use ratatui::style::{Modifier, Style};

use super::stream::{StreamCache, render_cached};
use super::{Options, render, render_with};
use crate::store::Store;
use crate::theme::{ColorMode, Theme, Token};
use crate::ui::cells::CellLayout;
use crate::ui::component::Ctx;
use crate::ui::interact::Target;

fn theme() -> Theme {
    Theme::octocode_dark(ColorMode::TrueColor)
}

fn store(hyperlinks: bool) -> Store {
    let mut store = Store::new();
    store.session.meta.cwd = "/w".to_string();
    store.session.meta.home = Some("/home/u".to_string());
    store.session.meta.terminal.hyperlinks = hyperlinks;
    store
}

fn lay(source: &str, width: u16) -> CellLayout {
    let store = store(false);
    let theme = theme();
    render(
        source,
        &Ctx::new(&store, &theme, Instant::now(), 0.0),
        width,
        Style::default(),
        0,
    )
}

fn lay_with(source: &str, width: u16, hyperlinks: bool, options: &Options) -> CellLayout {
    let store = store(hyperlinks);
    let theme = theme();
    render_with(
        source,
        &Ctx::new(&store, &theme, Instant::now(), 0.0),
        width,
        Style::default(),
        0,
        options,
    )
}

fn text(layout: &CellLayout) -> Vec<String> {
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
    text(&lay(source, width))
}

fn style_of(layout: &CellLayout, needle: &str) -> Style {
    layout
        .lines
        .iter()
        .flat_map(|line| line.spans.iter())
        .find(|span| span.content.contains(needle))
        .map(|span| span.style)
        .unwrap_or_default()
}

#[test]
fn empty_and_blank_sources_draw_no_rows() {
    assert!(rows("", 40).is_empty());
    assert!(rows("  \n\n", 40).is_empty());
}

#[test]
fn headings_have_no_markers_and_a_blank_row_after() {
    let layout = lay("# One\n## Two\n### Three\ntext", 40);
    assert_eq!(text(&layout), ["One", "", "Two", "", "Three", "", "text"]);
    let theme = theme();
    let one = style_of(&layout, "One");
    assert!(
        one.add_modifier
            .contains(Modifier::BOLD | Modifier::UNDERLINED)
    );
    assert_eq!(one.fg, theme.style(Token::MdHeading).fg);
    let two = style_of(&layout, "Two");
    assert!(two.add_modifier.contains(Modifier::BOLD));
    assert!(!two.add_modifier.contains(Modifier::UNDERLINED));
    let three = style_of(&layout, "Three");
    assert!(three.add_modifier.contains(Modifier::BOLD));
    assert_ne!(three.fg, theme.style(Token::MdHeading).fg);
}

#[test]
fn paragraphs_wrap_and_split_by_one_blank_row() {
    assert_eq!(
        rows("the quick brown fox jumps\n\nsecond one", 12),
        ["the quick", "brown fox", "jumps", "", "second one"]
    );
    // A single newline inside a paragraph breaks the row (marked keeps it in the text).
    assert_eq!(rows("a\nb", 20), ["a", "b"]);
}

#[test]
fn wide_characters_wrap_by_cells_at_every_width() {
    for width in [1u16, 2, 5, 8, 20] {
        for row in rows("日本語のテキスト 🎉 emoji wrap", width) {
            assert!(
                crate::text::str_width(&row) <= usize::from(width.max(2)),
                "{row:?} at {width}"
            );
        }
    }
}

#[test]
fn inline_styles_map_to_modifiers_and_tokens() {
    let layout = lay("**bold** *it* ~~gone~~ `code` ~single~", 60);
    assert!(
        style_of(&layout, "bold")
            .add_modifier
            .contains(Modifier::BOLD)
    );
    assert!(
        style_of(&layout, "it")
            .add_modifier
            .contains(Modifier::ITALIC)
    );
    assert!(
        style_of(&layout, "gone")
            .add_modifier
            .contains(Modifier::CROSSED_OUT)
    );
    assert_eq!(
        style_of(&layout, "code").fg,
        theme().style(Token::MdCode).fg
    );
    assert!(text(&layout)[0].contains("~single~"));
}

#[test]
fn links_print_their_target_without_hyperlinks_and_not_with_them() {
    let plain = lay_with("[docs](https://a.dev/x)", 60, false, &Options::default());
    assert_eq!(text(&plain), ["docs (https://a.dev/x)"]);
    assert!(
        style_of(&plain, "docs")
            .add_modifier
            .contains(Modifier::UNDERLINED)
    );
    assert_eq!(
        style_of(&plain, "(https").fg,
        theme().style(Token::MdLinkUrl).fg
    );
    let linked = lay_with("[docs](https://a.dev/x)", 60, true, &Options::default());
    assert_eq!(text(&linked), ["docs"]);
    assert_eq!(linked.regions.len(), 1);
    assert_eq!(linked.regions[0].col, 0);
    assert_eq!(linked.regions[0].width, 4);
    assert_eq!(
        linked.regions[0].target,
        Target::Link {
            url: "https://a.dev/x".into()
        }
    );
    // Equal text and href: the text alone.
    let same = lay_with("<https://a.dev/x>", 60, false, &Options::default());
    assert_eq!(text(&same), ["https://a.dev/x"]);
}

#[test]
fn link_regions_follow_wrapped_rows() {
    let layout = lay_with(
        "see [the long link text](https://a.dev/x) now",
        12,
        true,
        &Options::default(),
    );
    assert!(layout.regions.len() >= 2);
    let lines = text(&layout);
    for region in &layout.regions {
        let row = &lines[region.row];
        let chars: Vec<char> = row.chars().collect();
        assert!(
            usize::from(region.col + region.width) <= chars.len(),
            "{row:?}"
        );
    }
}

#[test]
fn unsafe_link_targets_are_styled_but_not_clickable() {
    let layout = lay_with("[x](javascript:alert(1))", 60, true, &Options::default());
    assert!(layout.regions.is_empty());
}

#[test]
fn bare_urls_and_file_references_become_links() {
    let layout = lay_with(
        "open https://a.dev/p and src/a.ts:12:3 now",
        80,
        true,
        &Options::default(),
    );
    let urls: Vec<String> = layout
        .regions
        .iter()
        .filter_map(|region| match &region.target {
            Target::Link { url } => Some(url.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(urls, ["https://a.dev/p", "file:///w/src/a.ts#L12:3"]);
    assert_eq!(
        text(&layout),
        ["open https://a.dev/p and src/a.ts:12:3 now"]
    );
    assert_eq!(
        style_of(&layout, "src/a.ts").fg,
        theme().style(Token::MdLink).fg
    );
}

#[test]
fn code_spans_that_are_only_paths_link_and_keep_code_style() {
    let layout = lay_with(
        "run `src/lib.rs` or `cargo test`",
        80,
        true,
        &Options::default(),
    );
    assert_eq!(layout.regions.len(), 1);
    assert_eq!(
        style_of(&layout, "src/lib.rs").fg,
        theme().style(Token::MdCode).fg
    );
}

#[test]
fn bullets_numbers_and_nesting_follow_the_node_layout() {
    assert_eq!(rows("- a\n- b\n    - c\n", 40), ["- a", "- b", "    - c"]);
    assert_eq!(rows("3. a\n4. b", 40), ["3. a", "4. b"]);
    // Continuation rows hang under the text.
    assert_eq!(
        rows("- one two three four", 10),
        ["- one two", "  three", "  four"]
    );
    // A list straight after a paragraph has no blank row between; after a heading it does.
    assert_eq!(rows("intro\n- a", 40), ["intro", "- a"]);
    assert_eq!(rows("# H\n- a", 40), ["H", "", "- a"]);
}

#[test]
fn loose_lists_get_a_blank_row_between_items() {
    assert_eq!(rows("- a\n\n- b", 40), ["- a", "", "- b"]);
    assert_eq!(rows("- a\n- b", 40), ["- a", "- b"]);
}

#[test]
fn task_items_use_boxes_and_strike_done_ones() {
    let layout = lay("- [x] done\n- [ ] todo", 40);
    assert_eq!(text(&layout), ["✔ done", "☐ todo"]);
    assert!(
        style_of(&layout, "done")
            .add_modifier
            .contains(Modifier::CROSSED_OUT)
    );
    assert!(
        !style_of(&layout, "todo")
            .add_modifier
            .contains(Modifier::CROSSED_OUT)
    );
}

#[test]
fn user_lists_keep_their_source_markers() {
    let options = Options {
        preserve_markers: true,
        preserve_escapes: true,
        ..Options::default()
    };
    let layout = lay_with("1) a\n2) b\n\n* x\n+ y\n\n- [x] t", 40, false, &options);
    assert_eq!(
        text(&layout),
        ["1) a", "2) b", "", "* x", "+ y", "", "- [x] t"]
    );
    assert!(
        !style_of(&layout, "t")
            .add_modifier
            .contains(Modifier::CROSSED_OUT)
    );
    assert_eq!(
        text(&lay_with("a \\*b\\*", 40, false, &options)),
        ["a \\*b\\*"]
    );
    assert_eq!(rows("a \\*b\\*", 40), ["a *b*"]);
}

#[test]
fn quotes_and_alerts_use_their_bars_and_labels() {
    let layout = lay("> quoted text\n> more", 40);
    assert_eq!(text(&layout), ["│ quoted text", "│ more"]);
    assert!(
        style_of(&layout, "quoted")
            .add_modifier
            .contains(Modifier::ITALIC)
    );
    assert_eq!(
        style_of(&layout, "│").fg,
        theme().style(Token::MdQuoteBorder).fg
    );
    let alert = lay("> [!WARNING]\n> careful now", 40);
    assert_eq!(text(&alert), ["┃ ▲ Warning", "┃ careful now"]);
    assert_eq!(style_of(&alert, "careful").fg, None);
    assert_eq!(
        style_of(&alert, "Warning").fg,
        theme().style(Token::Warning).fg
    );
    for (kind, label) in [
        ("NOTE", "ℹ Note"),
        ("TIP", "✦ Tip"),
        ("IMPORTANT", "‼ Important"),
        ("CAUTION", "✗ Caution"),
    ] {
        assert_eq!(
            rows(&format!("> [!{kind}]\n> x"), 30)[0],
            format!("┃ {label}")
        );
    }
    // The quote body wraps inside the bar.
    assert_eq!(rows("> aaa bbb ccc", 8), ["│ aaa", "│ bbb", "│ ccc"]);
}

#[test]
fn rules_cap_at_eighty_cells() {
    assert_eq!(rows("---", 10), ["─".repeat(10)]);
    assert_eq!(rows("---", 200), ["─".repeat(80)]);
}

/// A code fence's header row at `width`: the label, then `[copy]` flush right.
fn head(label: &str, width: usize) -> String {
    if label.is_empty() {
        format!("  {}[copy]", " ".repeat(width - 2 - 6))
    } else {
        format!(
            "  {label} {} [copy]",
            "─".repeat(width - 2 - label.len() - 6 - 2)
        )
    }
}

#[test]
fn code_blocks_show_a_label_indent_and_token_colours() {
    let layout = lay("```rust title=x\nfn main() {}\n```\nafter", 40);
    let lines = text(&layout);
    assert_eq!(lines[0], head("rust", 40));
    assert_eq!(lines[1], "  fn main() {}");
    assert_eq!(lines[2], "");
    assert_eq!(lines[3], "after");
    assert_eq!(style_of(&layout, "rust").fg, theme().style(Token::Dim).fg);
    assert_eq!(
        style_of(&layout, "fn").fg,
        theme().style(Token::SyntaxKeyword).fg
    );
    // No language: the header holds only `[copy]`; plain code colour.
    let plain = lay("```\nraw text\n```", 40);
    assert_eq!(text(&plain), [head("", 40), "  raw text".to_string()]);
    assert_eq!(
        style_of(&plain, "raw").fg,
        theme().style(Token::MdCodeBlock).fg
    );
}

#[test]
fn the_code_indent_comes_from_the_host_setting() {
    let options = Options {
        code_indent: Some("    ".into()),
        ..Options::default()
    };
    assert_eq!(
        text(&lay_with("```\nx\n```", 40, false, &options)),
        [
            format!("    {}[copy]", " ".repeat(40 - 4 - 6)),
            "    x".to_string()
        ]
    );
    let mut store = store(false);
    store.session.meta.settings.code_block_indent = ">> ".to_string();
    let theme = theme();
    let layout = render(
        "```\nx\n```",
        &Ctx::new(&store, &theme, Instant::now(), 0.0),
        40,
        Style::default(),
        0,
    );
    assert_eq!(text(&layout)[1], ">> x");
}

#[test]
fn long_code_lines_wrap_with_a_capped_hang() {
    let lines = rows("```\n    aaaa bbbb cccc dddd\n```", 14);
    assert!(lines.len() >= 2);
    assert!(
        lines.iter().all(|line| crate::text::str_width(line) <= 14),
        "{lines:?}"
    );
    assert!(lines[1].starts_with("      "), "{lines:?}");
    // A hang wider than half the code width is capped.
    let wide = rows("```\n                     xxxxxxxx\n```", 12);
    assert!(
        wide.iter().all(|line| crate::text::str_width(line) <= 12),
        "{wide:?}"
    );
}

#[test]
fn an_unfinished_closing_fence_does_not_add_a_row() {
    let expected = [head("rs", 40), "  let a = 1;".to_string()];
    assert_eq!(rows("```rs\nlet a = 1;\n``", 40), expected);
    assert_eq!(rows("```rs\nlet a = 1;\n```", 40), expected);
}

#[test]
fn unparsable_mermaid_and_latex_fences_draw_as_code() {
    assert_eq!(
        rows("```mermaid\ngraph TD\n```", 40),
        [head("mermaid", 40), "  graph TD".to_string()]
    );
    assert_eq!(rows("$x^2$", 40), ["$x^2$"]);
}

#[test]
fn parsable_mermaid_fence_draws_a_diagram_not_code() {
    let drawn = rows("```mermaid\ngraph TD\n A --> B\n```", 40);
    // Rows match the `grok-mermaid` renderer for `graph TD\n A --> B`.
    assert_eq!(
        drawn,
        [
            " ┌───┐",
            " │ A │",
            " └─┬─┘",
            "   │",
            "   ▼",
            " ┌───┐",
            " │ B │",
            " └───┘"
        ]
    );
}

#[test]
fn tables_fit_naturally_and_draw_box_glyphs() {
    let lines = rows("| a | bb |\n|---|---|\n| 1 | 2 |\n", 40);
    assert_eq!(
        lines,
        [
            "┌───┬────┐",
            "│ a │ bb │",
            "├───┼────┤",
            "│ 1 │  2 │",
            "└───┴────┘"
        ]
    );
    let header = lay("| a | bb |\n|---|---|\n| 1 | 2 |\n", 40);
    assert!(
        style_of(&header, "bb")
            .add_modifier
            .contains(Modifier::BOLD)
    );
    assert!(!style_of(&header, "2").add_modifier.contains(Modifier::BOLD));
}

#[test]
fn tables_wrap_cells_and_separate_rows_only_when_something_wraps() {
    let source = "| name | note |\n|---|---|\n| a | one two three four five six |\n| b | short |\n";
    let wrapped = rows(source, 24);
    assert!(
        wrapped
            .iter()
            .all(|line| crate::text::str_width(line) <= 24),
        "{wrapped:?}"
    );
    assert!(
        wrapped.iter().filter(|line| line.starts_with('├')).count() >= 2,
        "{wrapped:?}"
    );
    let fits = rows(source, 80);
    assert_eq!(fits.iter().filter(|line| line.starts_with('├')).count(), 1);
}

#[test]
fn tables_with_long_words_fall_back_to_records() {
    let source = "| key | value |\n|---|---|\n| first | averyveryverylongwordthatcannotfitanywhere |\n| second | x |\n";
    let lines = rows(source, 20);
    assert!(
        lines.iter().any(|line| line.starts_with("key: first")),
        "{lines:?}"
    );
    assert!(lines.iter().any(|line| line.starts_with('─')), "{lines:?}");
    assert!(
        lines.iter().all(|line| crate::text::str_width(line) <= 20),
        "{lines:?}"
    );
    assert!(lines.iter().any(|line| line.starts_with("  ")), "{lines:?}");
}

#[test]
fn a_table_too_narrow_for_any_cell_wraps_its_source() {
    let lines = rows("| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |", 6);
    assert!(!lines.is_empty());
    assert!(
        lines.iter().all(|line| crate::text::str_width(line) <= 6),
        "{lines:?}"
    );
}

#[test]
fn table_cell_links_get_columns_inside_the_grid() {
    let layout = lay_with(
        "| link |\n|---|\n| [x](https://a.dev/) |\n",
        30,
        true,
        &Options::default(),
    );
    assert_eq!(layout.regions.len(), 1);
    let line = &text(&layout)[layout.regions[0].row];
    assert_eq!(
        line.chars().nth(usize::from(layout.regions[0].col)),
        Some('x')
    );
}

#[test]
fn control_sequences_in_the_source_never_reach_a_cell() {
    let layout = lay(
        "a \u{1b}]8;;http://evil\u{7}click\u{1b}]8;;\u{7} b\u{1b}[31m red",
        60,
    );
    let joined = text(&layout).join("\n");
    assert!(!joined.contains('\u{1b}'), "{joined:?}");
    assert!(layout.regions.is_empty());
}

#[test]
fn indent_shifts_text_and_regions() {
    let store = store(true);
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    let layout = render("[a](https://a.dev/)", &ctx, 20, Style::default(), 3);
    assert_eq!(text(&layout), ["   a"]);
    assert_eq!(layout.regions[0].col, 3);
}

#[test]
fn tiny_widths_never_panic() {
    let source = "# H\n\n- [x] a **b** `c`\n  - nested\n\n> q\n\n```rs\nlet x = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n---\n[l](https://a.dev)";
    for width in 1..=12u16 {
        let layout = lay(source, width);
        assert!(!layout.lines.is_empty());
    }
}

#[test]
fn html_blocks_and_images_draw_as_text() {
    assert_eq!(rows("<div>raw</div>", 40), ["<div>raw</div>"]);
    assert_eq!(rows("![alt text](pic.png)", 40), ["alt text"]);
}

#[test]
fn cached_streaming_equals_a_full_render() {
    let sources = [
        "para one\n\n# head\n\nsecond para\nstill second\n\nthird",
        "intro\n\n```rs\nlet a = 1;\n\nlet b = 2;\n```\n\nafter fence\n\n- a\n- b\n\ntail",
        "> q\n\ntext [l](https://a.dev)\n\n| a |\n|---|\n| 1 |\n\nend\n\n",
    ];
    let store = store(true);
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    for source in sources {
        let mut cache = StreamCache::default();
        let mut end = 0;
        // Feed the source in deltas of 7 bytes (on char boundaries).
        while end < source.len() {
            end = (end + 7).min(source.len());
            while !source.is_char_boundary(end) {
                end += 1;
            }
            let part = &source[..end];
            let cached = render_cached(
                &mut cache,
                part,
                &ctx,
                30,
                Style::default(),
                1,
                &Options::default(),
            );
            let full = render_with(part, &ctx, 30, Style::default(), 1, &Options::default());
            assert_eq!(cached, full, "at {end} of {source:?}");
        }
    }
}

#[test]
fn the_cache_resets_when_the_width_changes() {
    let store = store(false);
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    let mut cache = StreamCache::default();
    let source = "aaa bbb ccc ddd\n\nnext";
    let narrow = render_cached(
        &mut cache,
        source,
        &ctx,
        8,
        Style::default(),
        0,
        &Options::default(),
    );
    let wide = render_cached(
        &mut cache,
        source,
        &ctx,
        40,
        Style::default(),
        0,
        &Options::default(),
    );
    assert_ne!(text(&narrow), text(&wide));
    assert_eq!(text(&wide), ["aaa bbb ccc ddd", "", "next"]);
}

/// Rows the Node renderer draws for each
/// source: `(source, width, hyperlinks, user-message options, rows)`, trailing spaces trimmed.
const NODE_CASES: &[(&str, u16, bool, bool, &[&str])] = &[
    (
        "# One\n## Two\n### Three\ntext",
        40,
        false,
        false,
        &["One", "", "Two", "", "Three", "", "text"],
    ),
    (
        "the quick brown fox jumps\n\nsecond one",
        12,
        false,
        false,
        &["the quick", "brown fox", "jumps", "", "second one"],
    ),
    ("a\nb", 20, false, false, &["a", "b"]),
    ("intro\n- a", 40, false, false, &["intro", "- a"]),
    ("# H\n- a", 40, false, false, &["H", "", "- a"]),
    ("- a\n\n- b", 40, false, false, &["- a", "", "- b"]),
    (
        "- [x] done\n- [ ] todo",
        40,
        false,
        false,
        &["✔ done", "☐ todo"],
    ),
    (
        "1. [x] done\n2. [ ] todo",
        40,
        false,
        false,
        &["1. ✔ done", "2. ☐ todo"],
    ),
    (
        "- one two three four",
        10,
        false,
        false,
        &["- one two", "  three", "  four"],
    ),
    (
        "> quoted text\n> more",
        40,
        false,
        false,
        &["│ quoted text", "│ more"],
    ),
    (
        "> aaa bbb ccc",
        8,
        false,
        false,
        &["│ aaa", "│ bbb", "│ ccc"],
    ),
    (
        "```rust title=x\nfn main() {}\n```\nafter",
        40,
        false,
        false,
        &[
            "  rust ────────────────────────── [copy]",
            "  fn main() {}",
            "",
            "after",
        ],
    ),
    (
        "```\n    aaaa bbbb cccc dddd\n```",
        14,
        false,
        false,
        &[
            "        [copy]",
            "      aaaa",
            "      bbbb",
            "      cccc",
            "      dddd",
        ],
    ),
    (
        "```\n                     xxxxxxxx\n```",
        12,
        false,
        false,
        &["      [copy]", "", "       xxxxx", "       xxx"],
    ),
    (
        "| a | bb |\n|---|---|\n| 1 | 2 |\n",
        40,
        false,
        false,
        &[
            "┌───┬────┐",
            "│ a │ bb │",
            "├───┼────┤",
            "│ 1 │  2 │",
            "└───┴────┘",
        ],
    ),
    (
        "| name | note |\n|---|---|\n| a | one two three four five six |\n| b | short |\n",
        24,
        false,
        false,
        &[
            "┌──────┬───────────────┐",
            "│ name │ note          │",
            "├──────┼───────────────┤",
            "│ a    │ one two three │",
            "│      │ four five six │",
            "├──────┼───────────────┤",
            "│ b    │ short         │",
            "└──────┴───────────────┘",
        ],
    ),
    (
        "| key | value |\n|---|---|\n| first | averyveryverylongwordthatcannotfitanywhere |\n| second | x |\n",
        20,
        false,
        false,
        &[
            "key: first",
            "value:",
            "  averyveryverylongw",
            "  ordthatcannotfitan",
            "  ywhere",
            "────────────────────",
            "key: second",
            "value: x",
        ],
    ),
    (
        "| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |",
        6,
        false,
        false,
        &["a: 1", "b: 2", "c: 3"],
    ),
    (
        "<div>x</div>\n\ntext",
        40,
        false,
        false,
        &["<div>x</div>", "", "text"],
    ),
    (
        "- a\n  ```\n  x\n\n  y\n  ```\n- b",
        40,
        false,
        false,
        &[
            "- a",
            "                                  [copy]",
            "    x",
            "",
            "    y",
            "- b",
        ],
    ),
    (
        "- a\n  - b\n\n  - c\n- d",
        40,
        false,
        false,
        &["- a", "    - b", "", "    - c", "- d"],
    ),
    (
        "> [!NOTE] inline text\n> more",
        40,
        false,
        false,
        &["┃ ℹ Note", "┃ inline text", "┃ more"],
    ),
    (
        "> [!note]\n> lower",
        40,
        false,
        false,
        &["┃ ℹ Note", "┃ lower"],
    ),
    ("[s](#intro)", 40, false, false, &["s (#intro)"]),
    (
        "- ```\n  x\n  ``",
        40,
        false,
        false,
        &["-                                 [copy]", "    x"],
    ),
    (
        "> ```\n> x\n> ``",
        40,
        false,
        false,
        &["│                                 [copy]", "│   x"],
    ),
    ("para\n\n\n\nnext", 40, false, false, &["para", "", "next"]),
    ("text\n---\nmore", 40, false, false, &["text", "", "more"]),
    ("***", 10, false, false, &["──────────"]),
    ("a  \nb", 20, false, false, &["a", "b"]),
    (
        "x <span>y</span> z",
        40,
        false,
        false,
        &["x <span>y</span> z"],
    ),
    ("![alt text](pic.png)", 40, false, false, &["alt text"]),
    (
        "see src/a.ts:12:3 and https://x.dev/a.",
        80,
        false,
        false,
        &["see src/a.ts:12:3 and https://x.dev/a."],
    ),
    (
        "1. a\n\n   b\n2. c",
        40,
        false,
        false,
        &["1. a", "", "   b", "", "2. c"],
    ),
    (
        "- a\n\n  b\n- c",
        40,
        false,
        false,
        &["- a", "", "  b", "", "- c"],
    ),
    (
        "> q1\n>\n> q2\n\nafter",
        40,
        false,
        false,
        &["│ q1", "│", "│ q2", "", "after"],
    ),
    ("> - a\n> - b", 40, false, false, &["│ - a", "│ - b"]),
    (
        "Term with `code` and **bold _nested_**",
        40,
        false,
        false,
        &["Term with code and bold nested"],
    ),
    ("a ~b~ and ~~c~~", 40, false, false, &["a ~b~ and c"]),
    (
        "Hello\n\n```\n```\n\nbye",
        40,
        false,
        false,
        &[
            "Hello",
            "",
            "                                  [copy]",
            "",
            "",
            "bye",
        ],
    ),
    (
        "    indented code\n\nafter",
        40,
        false,
        false,
        &[
            "                                  [copy]",
            "  indented code",
            "",
            "after",
        ],
    ),
    ("3) a\n4) b", 40, false, false, &["3. a", "4. b"]),
    (
        "- a\n- b\n\n\n- c",
        40,
        false,
        false,
        &["- a", "", "- b", "", "", "- c"],
    ),
    (
        "> [!WARNING]\n> careful\n\ntext",
        40,
        false,
        false,
        &["┃ ▲ Warning", "┃ careful", "", "text"],
    ),
    (
        "# Title\n\n- a\n- b\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\nend",
        30,
        false,
        false,
        &[
            "Title",
            "",
            "- a",
            "- b",
            "",
            "┌───┬───┐",
            "│ x │ y │",
            "├───┼───┤",
            "│ 1 │ 2 │",
            "└───┴───┘",
            "",
            "end",
        ],
    ),
    (
        "- [x] **done** item that wraps across lines",
        16,
        false,
        false,
        &["✔ done item that", "  wraps across", "  lines"],
    ),
    (
        "日本語のテキスト 🎉 emoji wrap",
        8,
        false,
        false,
        &["日本語の", "テキスト", "🎉 emoji", "wrap"],
    ),
    (
        "| 名前 | 説明 |\n|---|---|\n| 🎉 | テキスト |",
        30,
        false,
        false,
        &[
            "┌──────┬──────────┐",
            "│ 名前 │ 説明     │",
            "├──────┼──────────┤",
            "│ 🎉   │ テキスト │",
            "└──────┴──────────┘",
        ],
    ),
    (
        "[docs](https://a.dev/x)",
        60,
        false,
        false,
        &["docs (https://a.dev/x)"],
    ),
    ("<https://a.dev/x>", 60, false, false, &["https://a.dev/x"]),
    (
        "a\n\n<!-- comment -->\n\nb",
        40,
        false,
        false,
        &["a", "", "<!-- comment -->", "", "b"],
    ),
    ("* a\n+ b", 40, false, false, &["- a", "- b"]),
    (
        "1. a\n1. b\n1. c",
        40,
        false,
        false,
        &["1. a", "2. b", "3. c"],
    ),
    (
        "Paragraph\n> quote",
        40,
        false,
        false,
        &["Paragraph", "", "│ quote"],
    ),
    (
        "Para\n```\ncode\n```",
        40,
        false,
        false,
        &[
            "Para",
            "",
            "                                  [copy]",
            "  code",
        ],
    ),
    (
        "| a |\n|---|\n| [x](https://a.dev/) `c` |",
        30,
        false,
        false,
        &[
            "┌──────────────────────┐",
            "│ a                    │",
            "├──────────────────────┤",
            "│ x (https://a.dev/) c │",
            "└──────────────────────┘",
        ],
    ),
    (
        "Line one\\\nline two",
        40,
        false,
        false,
        &["Line one", "line two"],
    ),
    (
        "&amp; &lt;tag&gt; &copy;",
        40,
        false,
        false,
        &["&amp; &lt;tag&gt; &copy;"],
    ),
    ("\\# not heading", 40, false, false, &["# not heading"]),
    (
        "#hashtag no space",
        40,
        false,
        false,
        &["#hashtag no space"],
    ),
    ("- \n- b", 40, false, false, &["-", "- b"]),
    (
        "10. ten\n11. eleven",
        40,
        false,
        false,
        &["10. ten", "11. eleven"],
    ),
    (
        "> nested\n> > deeper",
        40,
        false,
        false,
        &["│ nested", "│", "│ │ deeper"],
    ),
    (
        "a | b\n--|--\n1 | 2",
        40,
        false,
        false,
        &[
            "┌───┬───┐",
            "│ a │ b │",
            "├───┼───┤",
            "│ 1 │ 2 │",
            "└───┴───┘",
        ],
    ),
    (
        "Heading\n===\ntext",
        40,
        false,
        false,
        &["Heading", "", "text"],
    ),
    (
        "# H\n\n```\ncode\n```\n\n> q\n\n---\n\nend",
        40,
        false,
        false,
        &[
            "H",
            "",
            "                                  [copy]",
            "  code",
            "",
            "│ q",
            "",
            "────────────────────────────────────────",
            "",
            "end",
        ],
    ),
    (
        "- a\n\n  > quote in item\n- b",
        40,
        false,
        false,
        &["- a", "", "  │ quote in item", "", "- b"],
    ),
    (
        "- item\n\n  ```sh\n  ls\n  ```\n\n- next",
        40,
        false,
        false,
        &[
            "- item",
            "",
            "    sh ────────────────────────── [copy]",
            "    ls",
            "",
            "- next",
        ],
    ),
    ("[docs](https://a.dev/x)", 60, true, false, &["docs"]),
    ("[s](#intro)", 40, true, false, &["s (#intro)"]),
    ("[x](javascript:alert(1))", 40, true, false, &["x"]),
    ("run `src/lib.rs`", 40, true, false, &["run src/lib.rs"]),
    (
        "1) a\n2) b\n\n* x\n+ y\n\n- [x] t",
        40,
        false,
        true,
        &["1) a", "2) b", "", "* x", "+ y", "", "- [x] t"],
    ),
    ("a \\*b\\*", 40, false, true, &["a \\*b\\*"]),
    ("a \\*b\\*", 40, false, false, &["a *b*"]),
    (
        "mail <me@x.dev> now",
        40,
        false,
        false,
        &["mail me@x.dev now"],
    ),
    (
        "www.example.com and me@x.dev",
        40,
        false,
        false,
        &["www.example.com (http://www.example.com)", "and me@x.dev"],
    ),
    (
        "Text with *emph*\nnext line",
        40,
        false,
        false,
        &["Text with emph", "next line"],
    ),
    (
        "| a | b |\n|---|---|\n| 1 |",
        40,
        false,
        false,
        &[
            "┌───┬───┐",
            "│ a │ b │",
            "├───┼───┤",
            "│ 1 │   │",
            "└───┴───┘",
        ],
    ),
    (
        "| h1 | h2 |\n|:-:|--:|\n| left | right |\n| x | y |",
        9,
        false,
        false,
        &[
            "h1:",
            "  left",
            "h2:",
            "  right",
            "─────────",
            "h1: x",
            "h2: y",
        ],
    ),
    (
        "1. first\n   - nested a\n   - nested b\n2. second",
        40,
        false,
        false,
        &["1. first", "    - nested a", "    - nested b", "2. second"],
    ),
    ("- a\n\n\n- b", 40, false, false, &["- a", "", "", "- b"]),
    ("- a\n\n\n\n- b", 40, false, false, &["- a", "", "", "- b"]),
    (
        "- a\n- b\n\n\n- c\n- d",
        40,
        false,
        false,
        &["- a", "", "- b", "", "", "- c", "", "- d"],
    ),
    (
        "1. a\n\n\n2. b",
        40,
        false,
        false,
        &["1. a", "", "", "2. b"],
    ),
    (
        "- a\n\n  b\n\n\n- c",
        40,
        false,
        false,
        &["- a", "", "  b", "", "", "- c"],
    ),
    (
        "&#38; &#x41; &amp; &lt;b&gt; &nbsp;x",
        40,
        false,
        false,
        &["&amp; A &amp; &lt;b&gt; &nbsp;x"],
    ),
    ("a&b and AT&T", 40, false, false, &["a&b and AT&T"]),
    (
        "| a |\n|---|\n| &amp; |",
        40,
        false,
        false,
        &[
            "┌───────┐",
            "│ a     │",
            "├───────┤",
            "│ &amp; │",
            "└───────┘",
        ],
    ),
    (
        "[a &amp; b](https://x.dev)",
        40,
        false,
        false,
        &["a &amp; b (https://x.dev)"],
    ),
    (
        "https://en.wikipedia.org/wiki/Foo_(bar) and more",
        80,
        false,
        false,
        &["https://en.wikipedia.org/wiki/Foo_(bar) and more"],
    ),
    (
        "(see https://x.dev/a)",
        80,
        false,
        false,
        &["(see https://x.dev/a)"],
    ),
    ("https://x.dev/a.", 80, false, false, &["https://x.dev/a."]),
    (
        "Visit www.x.com.",
        80,
        false,
        false,
        &["Visit www.x.com (http://www.x.com)."],
    ),
    (
        "*www.x.com*",
        80,
        false,
        false,
        &["www.x.com (http://www.x.com)"],
    ),
    ("awww.x.com", 80, false, false, &["awww.x.com"]),
    ("foo!bar@x.dev", 80, false, false, &["foo!bar@x.dev"]),
    ("mailto:me@x.dev", 80, false, false, &["mailto:me@x.dev"]),
    (
        "HTTPS://X.DEV/Path",
        80,
        false,
        false,
        &["HTTPS://X.DEV/Path"],
    ),
    ("ftp://x.dev/f", 80, false, false, &["ftp://x.dev/f"]),
    (
        "see https://x.dev/?a=1&amp;",
        80,
        false,
        false,
        &["see https://x.dev/?a=1&amp;"],
    ),
    (
        "link https://x.dev/a_b_c done",
        80,
        false,
        false,
        &["link https://x.dev/a_b_c done"],
    ),
    (
        "x https://x.dev/\"quoted\" y",
        80,
        false,
        false,
        &["x https://x.dev/\"quoted\" y"],
    ),
    ("<b>bold</b> text", 40, false, false, &["<b>bold</b> text"]),
    (
        "x\n\n<div>\nblock\n</div>\nafter",
        40,
        false,
        false,
        &["x", "", "<div>", "block", "</div>", "after"],
    ),
    (
        "| `c` | **b** |\n|---|---|\n| 1 | 2 |",
        40,
        false,
        false,
        &[
            "┌───┬───┐",
            "│ c │ b │",
            "├───┼───┤",
            "│ 1 │ 2 │",
            "└───┴───┘",
        ],
    ),
    ("me@x.dev-", 80, false, false, &["me@x.dev-"]),
    ("a.b@c.d.e!", 80, false, false, &["a.b@c.d.e!"]),
    ("user@host", 80, false, false, &["user@host"]),
    (
        "www.x.com/path?q=1&r=2",
        80,
        false,
        false,
        &["www.x.com/path?q=1&r=2 (http://www.x.com/path?q=1&r=2)"],
    ),
    ("www.example.com", 80, true, false, &["www.example.com"]),
    ("me@x.dev", 80, true, false, &["me@x.dev"]),
    ("Visit www.x.com.", 80, true, false, &["Visit www.x.com."]),
    ("\\# not heading", 40, false, true, &["\\# not heading"]),
    ("\\*not em\\*", 40, false, true, &["\\*not em\\*"]),
];

#[test]
fn renders_like_the_node_renderer() {
    for (source, width, hyperlinks, preserve, expected) in NODE_CASES {
        let options = Options {
            preserve_markers: *preserve,
            preserve_escapes: *preserve,
            ..Options::default()
        };
        let rows: Vec<String> = text(&lay_with(source, *width, *hyperlinks, &options))
            .into_iter()
            .map(|row| row.trim_end().to_string())
            .collect();
        assert_eq!(
            rows, *expected,
            "{source:?} at {width}, hyperlinks {hyperlinks}"
        );
    }
}

fn link_urls(layout: &CellLayout) -> Vec<String> {
    layout
        .regions
        .iter()
        .filter_map(|region| match &region.target {
            Target::Link { url } => Some(url.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn anchor_links_print_their_target_and_are_not_clickable() {
    let layout = lay_with("[intro](#intro)", 40, true, &Options::default());
    assert_eq!(text(&layout), ["intro (#intro)"]);
    assert!(layout.regions.is_empty());
    assert_eq!(
        style_of(&layout, "(#intro)").fg,
        theme().style(Token::MdLinkUrl).fg
    );
}

#[test]
fn www_hosts_and_emails_are_links() {
    let plain = lay_with(
        "Visit www.x.com. or me@x.dev",
        60,
        false,
        &Options::default(),
    );
    assert_eq!(
        text(&plain),
        ["Visit www.x.com (http://www.x.com). or me@x.dev"]
    );
    assert_eq!(link_urls(&plain), ["http://www.x.com/", "mailto:me@x.dev"]);
    assert!(
        style_of(&plain, "www.x.com")
            .add_modifier
            .contains(Modifier::UNDERLINED)
    );
    let linked = lay_with(
        "Visit www.x.com. or me@x.dev",
        60,
        true,
        &Options::default(),
    );
    assert_eq!(text(&linked), ["Visit www.x.com. or me@x.dev"]);
    assert_eq!(linked.regions[0].col, 6);
    assert_eq!(linked.regions[0].width, 9);
}

/// Draws `layout` into a buffer `width` cells wide, as the transcript does.
fn draw(layout: &CellLayout, width: u16) -> ratatui::buffer::Buffer {
    use ratatui::buffer::Buffer;
    use ratatui::layout::Rect;
    let height = u16::try_from(layout.lines.len().max(1)).unwrap_or(u16::MAX);
    let mut buf = Buffer::empty(Rect::new(0, 0, width, height));
    for (y, line) in layout.lines.iter().enumerate() {
        buf.set_line(0, u16::try_from(y).unwrap_or(0), line, width);
    }
    buf
}

/// Each buffer row as text: a wide character's symbol, then the cell it covers is skipped.
fn buffer_rows(buf: &ratatui::buffer::Buffer) -> Vec<String> {
    (0..buf.area.height)
        .map(|y| {
            let mut row = String::new();
            let mut x = 0u16;
            while x < buf.area.width {
                let symbol = buf[(x, y)].symbol();
                row.push_str(symbol);
                let cells = u16::try_from(crate::text::str_width(symbol).max(1)).unwrap_or(1);
                x = x.saturating_add(cells);
            }
            row.trim_end().to_string()
        })
        .collect()
}

#[test]
fn draws_into_a_buffer_without_clipping_at_every_width() {
    let source = "# 見出し 🎉\n\n- 項目 one 🎉 two three\n- [x] done ✅\n\n| 名前 | 説明 |\n|---|---|\n| 🎉 | テキスト wraps here |\n\n> 引用 quote [link](https://a.dev/x)\n\n```rs\nlet s = \"日本\";\n```";
    for width in [6u16, 12, 30, 80] {
        let layout = lay_with(source, width, true, &Options::default());
        for line in &layout.lines {
            assert!(
                crate::text::line_width(line) <= usize::from(width),
                "{line:?} at {width}"
            );
        }
        // Nothing is lost on the way into the buffer: each row reads back as the layout's text.
        let buf = draw(&layout, width);
        let expected: Vec<String> = text(&layout)
            .into_iter()
            .map(|row| row.trim_end().to_string())
            .collect();
        assert_eq!(buffer_rows(&buf), expected, "at {width}");
        // Every link region points at its link text in the buffer; the fence's button sits on `[copy]`.
        for region in &layout.regions {
            if let Target::CopyCode(code) = &region.target {
                assert_eq!(code.as_ref(), "let s = \"日本\";");
                let row = u16::try_from(region.row).unwrap_or(0);
                assert_eq!(buf[(region.col, row)].symbol(), "[", "at {width}");
                continue;
            }
            let row = u16::try_from(region.row).unwrap_or(0);
            assert_eq!(
                buf[(region.col, row)].symbol(),
                "l",
                "at {width}: {region:?}"
            );
        }
    }
}

#[test]
fn table_borders_line_up_in_the_buffer_with_wide_characters() {
    let source = "| 名前 | 説明 |\n|---|---|\n| 🎉 | テキスト 日本 語 |\n| a | b |";
    for width in [22u16, 40] {
        let layout = lay(source, width);
        let buf = draw(&layout, width);
        let right_edges: Vec<u16> = (0..buf.area.height)
            .map(|y| {
                (0..buf.area.width)
                    .rev()
                    .find(|x| !buf[(*x, y)].symbol().trim().is_empty())
                    .unwrap_or(0)
            })
            .collect();
        assert!(
            right_edges.windows(2).all(|pair| pair[0] == pair[1]),
            "{:?} at {width}",
            buffer_rows(&buf)
        );
        assert_eq!(buf[(right_edges[0], 0)].symbol(), "┐");
        // At 22 cells the wide cell wraps, so rows are ruled apart.
        let rules = buffer_rows(&buf)
            .iter()
            .filter(|row| row.starts_with('├'))
            .count();
        assert_eq!(
            rules,
            if width == 22 { 2 } else { 1 },
            "{:?}",
            buffer_rows(&buf)
        );
    }
}

#[test]
fn cached_streaming_equals_a_full_render_with_definitions_and_html() {
    let sources = [
        "see [foo] here\n\nmore text\n\n[foo]: https://x.dev\n\nend",
        "intro\n\n<!--\n\ninside\n\n-->\n\nafter\n\nlast",
        "para $a*b$\n\n$$\nx*y\n$$\n\nend $c$ \\(d*e\\)\n\nthe price is $5 (approx) **b**\n\nlast",
    ];
    let store = store(true);
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    for source in sources {
        let mut cache = StreamCache::default();
        for end in 1..=source.len() {
            let part = &source[..end];
            let cached = render_cached(
                &mut cache,
                part,
                &ctx,
                30,
                Style::default(),
                0,
                &Options::default(),
            );
            let full = render_with(part, &ctx, 30, Style::default(), 0, &Options::default());
            assert_eq!(cached, full, "at {end} of {source:?}");
        }
    }
}

/// Rows the Node renderer draws for math with LaTeX layout off (`renderLatex: false`, its own fallback): the source
/// as written, untouched by Markdown. LaTeX is drawn as its source.
const NODE_LATEX_CASES: &[(&str, u16, bool, bool, &[&str])] = &[
    (
        "Let $x*y*z$ and $a_1 + b_1$ be.",
        60,
        false,
        false,
        &["Let $x*y*z$ and $a_1 + b_1$ be."],
    ),
    (
        "Set $\\{a\\}$ here",
        60,
        false,
        false,
        &["Set $\\{a\\}$ here"],
    ),
    (
        "$$\n\\begin{aligned} a &= b \\\\\\\\ c &= d \\end{aligned}\n$$\n\nafter",
        60,
        false,
        false,
        &[
            "$$",
            "\\begin{aligned} a &= b \\\\\\\\ c &= d \\end{aligned}",
            "$$",
            "",
            "after",
        ],
    ),
    (
        "Inline \\(x^2\\) and \\[y\\] done",
        60,
        false,
        false,
        &["Inline \\(x^2\\) and \\[y\\] done"],
    ),
    (
        "Costs $5 and $10 today",
        60,
        false,
        false,
        &["Costs $5 and $10 today"],
    ),
    (
        "Use $HOME$PATH or $PATH$x",
        60,
        false,
        false,
        &["Use $HOME$PATH or $PATH$x"],
    ),
    ("$x$5 not math", 60, false, false, &["$x$5 not math"]),
    ("price $ 5 $ ok", 60, false, false, &["price $ 5 $ ok"]),
    (
        "$$x*y*z$$ inline display",
        60,
        false,
        false,
        &["$$x*y*z$$ inline display"],
    ),
    (
        "pending $\\alpha + b",
        60,
        false,
        false,
        &["pending $\\alpha + b"],
    ),
    (
        "code `$x*y$` stays",
        60,
        false,
        false,
        &["code $x*y$ stays"],
    ),
    ("$a`b`c$ backtick", 60, false, false, &["$abc$ backtick"]),
    (
        "two $a$ and $b*c*d$",
        60,
        false,
        false,
        &["two $a$ and $b*c*d$"],
    ),
    ("$$\na*b*c\n$$", 60, false, false, &["$$", "a*b*c", "$$"]),
    (
        "\\[\n x*y*z \n\\]",
        60,
        false,
        false,
        &["\\[", " x*y*z", "\\]"],
    ),
    (
        "\\[ open bracket only",
        60,
        false,
        false,
        &["\\[ open bracket only"],
    ),
    ("$a\nb$ newline", 60, false, false, &["$a", "b$ newline"]),
    (
        "> $a*b*c$ and\n> $$\n> x*y\n> $$\n> after",
        60,
        false,
        false,
        &[
            "│ $a*b*c$ and",
            "│",
            "│ $$",
            "│ x*y",
            "│ $$",
            "│",
            "│ after",
        ],
    ),
    (
        "- item $a*b$ x\n- $$\n  m*n\n  $$",
        60,
        false,
        false,
        &["- item $a*b$ x", "- $$", "  m*n", "  $$"],
    ),
    (
        "| m |\n|---|\n| $a*b$ |",
        60,
        false,
        false,
        &[
            "┌───────┐",
            "│ m     │",
            "├───────┤",
            "│ $a*b$ │",
            "└───────┘",
        ],
    ),
    (
        "text\n$$\nx*y\n$$\nmore *em*",
        60,
        false,
        false,
        &["text", "", "$$", "x*y", "$$", "", "more em"],
    ),
    ("# Head $a*b$", 60, false, false, &["Head $a*b$"]),
    (
        "see https://x.dev/$a$ link",
        60,
        false,
        false,
        &["see https://x.dev/$a$ link"],
    ),
    ("**bold $a*b$ end**", 60, false, false, &["bold $a*b$ end"]),
    ("$x$ and \\$5", 60, false, false, &["$x$ and $5"]),
    (
        "The price is $5 (approx) and **bold**",
        60,
        false,
        false,
        &["The price is $5 (approx) and **bold**"],
    ),
    ("\\(a*b\\)", 60, false, false, &["\\(a*b\\)"]),
    ("$`a`$", 60, false, false, &["$a$"]),
    (
        "> \\[\n> x*y\n> \\]",
        40,
        false,
        false,
        &["│ \\[", "│ x*y", "│ \\]"],
    ),
    ("- \\(a*b\\) item", 40, false, false, &["- \\(a*b\\) item"]),
    (
        "para $a*b$\n\n$$\nx*y\n$$\n\nend",
        40,
        false,
        false,
        &["para $a*b$", "", "$$", "x*y", "$$", "", "end"],
    ),
];

#[test]
fn math_keeps_its_source_like_the_node_fallback() {
    for (source, width, hyperlinks, _, expected) in NODE_LATEX_CASES {
        let rows: Vec<String> = text(&lay_with(source, *width, *hyperlinks, &Options::default()))
            .into_iter()
            .map(|row| row.trim_end().to_string())
            .collect();
        assert_eq!(rows, *expected, "{source:?} at {width}");
    }
}

#[test]
fn a_fence_header_has_a_copy_button_that_copies_the_raw_code() {
    let layout = lay("```rust\nfn main() {}\n```", 40);
    let copies: Vec<_> = layout
        .regions
        .iter()
        .filter_map(|region| match &region.target {
            Target::CopyCode(code) => {
                Some((region.row, region.col, region.width, code.to_string()))
            }
            _ => None,
        })
        .collect();
    assert_eq!(copies, [(0, 34, 6, "fn main() {}".to_string())]);
    // The header is chrome: selection copy skips its text.
    let text = crate::ui::cells::text_rows(&layout);
    assert!(text.opaque[0] && text.text[0].is_empty());
    assert!(!text.opaque[1]);
    // Too narrow for the button: no region.
    let narrow = lay("```rust\nx\n```", 8);
    assert!(
        !narrow
            .regions
            .iter()
            .any(|region| matches!(region.target, Target::CopyCode(_)))
    );
}

#[test]
fn a_diagram_is_drawn_once_and_reused() {
    let source = "graph TD\n  cached_a --> cached_b\n";
    let first = super::diagram(source).expect("art");
    let again = super::diagram(source).expect("art");
    assert!(
        std::rc::Rc::ptr_eq(&first, &again),
        "the second call reuses the art"
    );
    let other = super::diagram("graph TD\n  cached_a --> cached_c\n").expect("art");
    assert!(!std::rc::Rc::ptr_eq(&first, &other));
    // The cache is bounded: old diagrams fall out.
    for index in 0..super::DIAGRAM_CACHE {
        super::diagram(&format!("graph TD\n  n{index} --> m{index}\n"));
    }
    let redrawn = super::diagram(source).expect("art");
    assert!(!std::rc::Rc::ptr_eq(&first, &redrawn));
}
