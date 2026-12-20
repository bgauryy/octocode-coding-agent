//! Shared widget renderers: one scrollbar, one tree guide, one bar, one table column solver. Surfaces call these
//! instead of keeping private copies, so glyphs, colours and ASCII fallbacks change in one place.

pub mod bar;
pub mod guide;
pub mod scrollbar;
pub mod status;
pub mod table;
