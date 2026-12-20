//! Shared text utilities: display width, word wrap, truncation, durations, numbers, fuzzy matching, terminal-text
//! sanitizing and escape-sequence builders. The lowest layer: it imports no other module of the crate.

pub mod ansi;
pub mod date;
pub mod duration;
pub mod escape;
pub mod fuzzy;
pub mod home;
pub mod number;
pub mod sanitize;
pub mod truncate;
pub mod width;
pub mod wrap;

pub use date::{civil_local, format_age, local_days_between, parse_iso_ms};
pub use duration::{format_duration, format_duration_precise};
pub use home::home_tilde;
pub use number::{format_cost, format_tokens, is_numeric_cell, js_round, plural, usage_cells};
pub use sanitize::sanitize_terminal_text;
pub use truncate::{clip, truncate, truncate_line};
pub use width::{
    OUTPUT_TAB_STOP, TAB_STOP, expand_tabs, expand_tabs_from, grapheme_width, line_width, pad_end,
    pad_start, slice_columns, spans_width, str_width,
};
pub use wrap::{RowBreak, WrapOptions, wrap_line, wrap_plain};
