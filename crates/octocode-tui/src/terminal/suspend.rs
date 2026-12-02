//! Ctrl+Z: restore the terminal, stop the process group (SIGTSTP), and re-enter every mode when the shell resumes it.
//! Also the SIGINT hold for any time another program owns the terminal.
//!
//! The whole foreground group stops (the host that spawned this
//! client included, so the shell sees one stopped job); a SIGINT typed in the shell meanwhile, or into a foreground
//! child such as `$EDITOR`, is not a request to end the session (`SigintHold`: a no-op handler, so a child started
//! meanwhile still gets the default disposition, and the previous action, the event loop's own handler included, is
//! restored whole); `resume` re-enters every mode with a full repaint. Windows has no job control: `stop_self`
//! reports it. The event loop pauses its input reader before calling this and resumes it after. Source of truth:
//! `modes/interactive/interactive-mode/lifecycle.ts` (`handleCtrlZ`), `utils/foreground-child.ts`.

use std::io;

/// The notice shown where suspend is not available (the host starts the Node UI on Windows).
#[cfg(not(unix))]
pub const WINDOWS_NOTICE: &str = "Suspend to background is not supported on Windows";

#[cfg(unix)]
extern "C" fn ignore_signal(_signal: libc::c_int) {}

/// While alive, SIGINT does nothing to this process; dropping it puts the previous action back.
pub struct SigintHold {
    #[cfg(unix)]
    previous: Option<libc::sigaction>,
}

impl SigintHold {
    pub fn new() -> Self {
        #[cfg(unix)]
        {
            // SAFETY: both `sigaction` structs are zero-initialised plain data (a valid empty action), `sigemptyset`
            // gets a pointer to the live mask, and `sigaction` gets valid pointers for the new and the previous
            // action. The handler is an `extern "C"` function that does nothing, which is async-signal-safe; without
            // `SA_SIGINFO` it is called with the one argument it takes.
            let previous = unsafe {
                let mut action: libc::sigaction = std::mem::zeroed();
                action.sa_sigaction =
                    ignore_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
                libc::sigemptyset(&mut action.sa_mask);
                action.sa_flags = libc::SA_RESTART;
                let mut previous: libc::sigaction = std::mem::zeroed();
                (libc::sigaction(libc::SIGINT, &action, &mut previous) == 0).then_some(previous)
            };
            Self { previous }
        }
        #[cfg(not(unix))]
        Self {}
    }
}

impl Default for SigintHold {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for SigintHold {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(previous) = self.previous.as_ref() {
            // SAFETY: `previous` is the complete action `sigaction` returned for SIGINT (handler, mask and flags), so
            // restoring it gives back exactly what was installed, including an `SA_SIGINFO` handler.
            unsafe {
                libc::sigaction(libc::SIGINT, previous, std::ptr::null_mut());
            }
        }
    }
}

/// Stops the process group until the shell continues it. The caller restores and re-enters the terminal around it.
pub fn stop_self() -> io::Result<()> {
    #[cfg(unix)]
    {
        // A Ctrl+C typed in the shell while suspended must not end the session on resume.
        let _hold = SigintHold::new();
        // SAFETY: `kill` with pid 0 (the caller's process group) and a valid signal number has no memory-safety
        // preconditions. SIGTSTP stops this process and `kill` returns once the shell continues the group with
        // SIGCONT.
        let result = unsafe { libc::kill(0, libc::SIGTSTP) };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(unix))]
    Err(io::Error::new(io::ErrorKind::Unsupported, WINDOWS_NOTICE))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(unix))]
    #[test]
    fn suspend_is_a_unix_feature() {
        assert!(stop_self().is_err_and(|error| error.to_string() == WINDOWS_NOTICE));
    }

    /// The hold swaps SIGINT's action and gives the previous one back whole. Only this test touches SIGINT.
    #[cfg(unix)]
    #[test]
    fn sigint_hold_installs_a_handler_and_restores_the_previous_action() {
        // SAFETY: `sigaction` with a null new action only reads the current one into a valid struct.
        let current = || unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            libc::sigaction(libc::SIGINT, std::ptr::null(), &mut action);
            action.sa_sigaction
        };
        let before = current();
        {
            let hold = SigintHold::new();
            assert!(hold.previous.is_some());
            let held = current();
            assert_ne!(
                held,
                libc::SIG_IGN,
                "a handler, so a child keeps the default"
            );
            assert_ne!(held, libc::SIG_DFL);
            // A SIGINT now reaches the no-op handler instead of ending the test process.
            // SAFETY: raising a signal whose handler does nothing.
            assert_eq!(unsafe { libc::raise(libc::SIGINT) }, 0);
        }
        assert_eq!(current(), before);
    }
}
