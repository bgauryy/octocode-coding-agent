use anyhow::Result;
use crossterm::{
    cursor,
    event::{
        DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture,
        KeyboardEnhancementFlags, PopKeyboardEnhancementFlags, PushKeyboardEnhancementFlags,
    },
    execute,
    terminal::{
        BeginSynchronizedUpdate, EndSynchronizedUpdate, EnterAlternateScreen, LeaveAlternateScreen,
        disable_raw_mode, enable_raw_mode,
    },
};
use ratatui::{Terminal, TerminalOptions, Viewport, backend::CrosstermBackend};
use std::io::{self, Stdout, Write};

pub type TuiTerminal = Terminal<CrosstermBackend<Stdout>>;

/// RAII guard that enters raw mode (and optionally alt-screen) and guarantees
/// clean terminal restoration on drop or panic.
pub struct TerminalGuard {
    pub terminal: TuiTerminal,
    alt_screen: bool,
}

impl TerminalGuard {
    pub fn enter(inline: bool) -> Result<Self> {
        let alt_screen = !inline;
        install_panic_hook(alt_screen);

        enable_raw_mode()?;
        let mut stdout = io::stdout();
        if alt_screen {
            execute!(
                stdout,
                EnterAlternateScreen,
                EnableMouseCapture,
                EnableBracketedPaste
            )?;
        } else {
            execute!(stdout, EnableBracketedPaste)?;
        }
        // Best-effort Kitty keyboard protocol for unambiguous Shift+Enter / Esc
        let _ = execute!(
            stdout,
            PushKeyboardEnhancementFlags(KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES)
        );

        let backend = CrosstermBackend::new(stdout);
        let terminal = if inline {
            Terminal::with_options(
                backend,
                TerminalOptions {
                    viewport: Viewport::Inline(12),
                },
            )?
        } else {
            Terminal::new(backend)?
        };

        Ok(Self {
            terminal,
            alt_screen,
        })
    }

    pub fn set_mouse_capture(&mut self, enabled: bool) -> Result<()> {
        if !self.alt_screen {
            return Ok(());
        }
        if enabled {
            execute!(self.terminal.backend_mut(), EnableMouseCapture)?;
        } else {
            execute!(self.terminal.backend_mut(), DisableMouseCapture)?;
        }
        Ok(())
    }

    /// In inline mode, commit completed lines above the viewport into native terminal scrollback.
    pub fn commit_inline_lines(&mut self, lines: &[String]) -> Result<()> {
        if self.alt_screen || lines.is_empty() {
            return Ok(());
        }
        let height = lines.len().min(u16::MAX as usize) as u16;
        self.terminal.insert_before(height, |buf| {
            for (row, text) in lines.iter().enumerate() {
                if row < buf.area.height as usize {
                    buf.set_string(0, row as u16, text, ratatui::style::Style::default());
                }
            }
        })?;
        Ok(())
    }

    /// Draw a frame wrapped in CSI 2026 synchronized output markers to prevent flicker.
    pub fn draw_synced<F>(&mut self, f: F) -> Result<()>
    where
        F: FnOnce(&mut ratatui::Frame),
    {
        execute!(self.terminal.backend_mut(), BeginSynchronizedUpdate)?;
        let res = self.terminal.draw(f).map(|_| ());
        let _ = execute!(self.terminal.backend_mut(), EndSynchronizedUpdate);
        let _ = self.terminal.backend_mut().flush();
        res?;
        Ok(())
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        restore_terminal(self.alt_screen);
    }
}

fn restore_terminal(alt_screen: bool) {
    let _ = disable_raw_mode();
    let mut stdout = io::stdout();
    let _ = execute!(
        stdout,
        PopKeyboardEnhancementFlags,
        EndSynchronizedUpdate,
        DisableBracketedPaste
    );
    if alt_screen {
        let _ = execute!(stdout, DisableMouseCapture, LeaveAlternateScreen);
    }
    let _ = execute!(stdout, cursor::Show);
    let _ = stdout.flush();
}

fn install_panic_hook(alt_screen: bool) {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        restore_terminal(alt_screen);
        prev(info);
    }));
}
