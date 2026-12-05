//! `octocode-tui`: the Rust terminal UI for Octocode (the default; `OCTOCODE_TUI=node` selects the Node UI). The TypeScript host owns all
//! behaviour; this binary renders and sends intents over NDJSON (`crates/octocode-tui/WIRE.md`).
//!
//! Usage: `octocode-tui --ipc-fd 3 [--images]` (from the bridge), or `--demo [--theme <file>]`.
//!
//! Layers, each importing only from those before it: `text` (width, wrap, sanitizing, escape builders), `protocol`
//! (wire types and codec), `theme` (tokens, colours, glyphs), `store` with `keymap` (state, reducer, bindings), `ui`
//! (view state and drawing), `app` (the event loop). `terminal` is a leaf that `app` drives: it may use `text`,
//! `protocol` and `theme`, never `store` or `ui`. `files` and `clipboard` are helpers without a layer of their own:
//! they use `protocol` at most. Tests may reach across layers.

// Large `json!` fixtures in the decode tests.
#![recursion_limit = "512"]
// A binary crate: `pub` items in private modules are the crate's internal API between modules, not an export.
#![allow(unreachable_pub)]

mod app;
mod clipboard;
mod debug_log;
mod files;
mod keymap;
mod protocol;
mod store;
mod terminal;
mod text;
mod theme;
mod ui;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = app::Args::parse(std::env::args().skip(1));
    // 128 plus the signal after SIGTERM, SIGHUP or SIGINT; 1 when the terminal went away.
    let code = app::run(args).await?;
    if code != 0 {
        std::process::exit(code);
    }
    Ok(())
}
