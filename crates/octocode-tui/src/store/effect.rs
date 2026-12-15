//! `Effect`: what `reduce` asks the outside world to do. The effect runner (`app/effects.rs`) performs them and
//! reports results back as `Action`s; terminal effects are performed by the event loop, which owns the terminal.

use std::path::PathBuf;

use crate::protocol::ClientFrame;

/// Every side effect.
#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    /// Write a frame to the host.
    Send(ClientFrame),
    /// Copy text (arboard, OSC 52 fallback); reports `Action::Copied`.
    CopyToClipboard(String),
    /// Read the clipboard for a ctrl+v paste on a blocking task; reports editor inserts or an error notice.
    PasteClipboard(super::action::PasteContext),
    /// Walk the workspace for the `@` popup; reports `Action::FilesIndexed`.
    IndexFiles { root: PathBuf },
    /// Hand the terminal to `$EDITOR` with `text`; reports `Action::ExternalEditorDone`. Terminal effect.
    OpenExternalEditor { text: String, command: String },
    /// Ctrl+Z: restore the terminal, stop the process, re-enter on resume. Terminal effect.
    Suspend,
    /// Set the terminal title to the host's text (`ui.request setTitle`). Terminal effect.
    SetTitle(String),
    /// Write a notification escape the host built (`notify`, already checked). Terminal effect.
    Notify(String),
    /// Run a terminal program in the foreground, as `$EDITOR` runs (an `open` answered with `{run}`). Terminal effect.
    RunForeground { command: String, args: Vec<String> },
    /// Turn mouse capture on or off. Terminal effect.
    SetMouseCapture(bool),
    /// Answer a `terminal_diagnostics` `ui.request` with live renderer diagnostics. Terminal effect.
    TerminalDiagnostics { id: String },
}

impl Effect {
    /// Whether the event loop must perform this effect itself (it touches the terminal).
    pub fn needs_terminal(&self) -> bool {
        matches!(
            self,
            Self::OpenExternalEditor { .. }
                | Self::Suspend
                | Self::SetTitle(_)
                | Self::Notify(_)
                | Self::RunForeground { .. }
                | Self::SetMouseCapture(_)
                | Self::TerminalDiagnostics { .. }
        )
    }
}
