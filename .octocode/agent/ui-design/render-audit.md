# Render audit: popups, cells, footer

Scope: every message cell sample (`cells/inventory.rs`), every overlay (`ui/tests/ascii_surfaces.rs`) and the footer, at widths 12/40/80/120 (overlays 40/80/120), in colour, `NO_COLOR` and ASCII.

## Method
- Cells: render each sample open and closed at every width; assert no row is wider than the width, and under ASCII no non-ASCII character the TUI itself draws (host-supplied text keeps its characters).
- Overlays: open each `OverlayKind` on the demo session at 40/80/120 under ASCII + `NoColor`; assert ASCII and that no buffer cell has a colour.

## Findings and fixes
| # | Bug | Fix | Test |
|---|---|---|---|
| 1 | Compaction hint row `(ctrl+o or click to expand)` overflowed at width 12 (hint rows not wrapped) | `message_head` wraps the hint | `compaction_rows_never_overflow_narrow_widths` (failed before) |
| 2 | `truncate`/`truncate_line` always drew `…` assuming one cell; ASCII needs `...` | ellipsis from the glyph set, width-aware | `every_cell_sample_is_ascii_and_fits_at_every_audited_width` |
| 3 | ` · ` hard-coded in bash card, tool meta, assistant footer, summary, banner, modals, queue, command menu | all use `glyphs::set().sep` | cell sweep + `every_overlay_is_ascii_and_colourless_at_every_audited_width` |
| 4 | `clip_chars` reserved one char for the ellipsis | reserves the glyph's length | cells suite |
| 5 | Browser/desktop hint arrow `→` leaked in ASCII | mapped to `arrow_right` | cell sweep |
| 6 | Overlays: `Loading…`, `… +N lines`, `…tail` paths, `1–12/43` ranges, footer token arrows `↑↓` | glyph-set ellipsis, `range_dash`, `arrow_up/down` | overlay sweep |
| 7 | Tree art drawn by three renderers | one builder `widgets/guide.rs` (`Level`, `build`, `prefix`, `continuation`); rich tree, tree modal and session list use it | `guide::tests::*`, existing tree suites |

## Decision: prose cells
User, assistant and thinking cells stay unmarked (the user keeps its `▎` bar). Their text column is asserted instead: every text row, wrapped or not, starts at column 1, in Unicode and ASCII (`prose_cells_put_their_text_in_column_one_wrapped_or_not`).

## Not fixed
- Browser/desktop hints come from `octocode_core_app::tools::tool_hint`, which emits `→`/`…` itself (outside the crate); the TUI maps the arrow only.
- Host/model text (activity lines with `✻`, tool output) keeps its characters.
- Mermaid draws literal `…` (`mermaid/parse.rs`, `labels.rs`); not yet an ASCII surface.
- Overlays below 40 columns are covered only by `tiny_areas_with_every_overlay_never_panic` (no panic).
- Dialog overlays (`UiDialog`, `Panel`) are covered by the existing approval/picker ASCII tests at 90 columns, not the width sweep.
