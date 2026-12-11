//! `octocode-tui`: the Rust terminal UI for Octocode (the only terminal UI). The TypeScript host owns all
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
#[cfg(unix)]
mod launcher;
mod protocol;
mod store;
mod terminal;
mod text;
mod theme;
mod ui;

#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    debug_log::mark_start();
    let argv: Vec<String> = std::env::args().skip(1).collect();
    // What the user starts is the process owner: it routes the start and, for a terminal session, runs Node as the
    // host. A start that passes `--ipc-fd` or `--demo` is the terminal UI itself.
    #[cfg(unix)]
    if !launcher::is_client_invocation(&argv) {
        let code = launcher::run(argv).await?;
        std::process::exit(code);
    }
    let args = app::Args::parse(argv);
    // 128 plus the signal after SIGTERM, SIGHUP or SIGINT; 129 when the terminal went away.
    let code = app::run(args).await?;
    if code != 0 {
        std::process::exit(code);
    }
    Ok(())
}
