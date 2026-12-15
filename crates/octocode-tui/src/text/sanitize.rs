//! Terminal-text sanitizing: delegates to the single zero-regex owner in `octocode_core_app::sanitize`.

pub use octocode_core_app::sanitize::sanitize_terminal_cow as sanitize_terminal_text;
pub use octocode_core_app::sanitize::sanitize_terminal_text as sanitized;
