//! The exit backstop: SIGTERM, SIGHUP and SIGINT, the end of terminal input, and any quit end the process within
//! `GRACE`, even when the event loop is stuck. The loop hears the signal itself (its own handlers), restores the
//! terminal and exits; this thread, which shares nothing with the loop, starts the grace period, and when it runs out
//! restores the terminal best-effort (at most `RESTORE_BUDGET`, straight to the descriptor) and ends the process.
//!
//! A SIGINT while another program owns the terminal (`suspend::SigintHold`) never reaches
//! this handler. The exit code after a signal is 128 plus its number.

use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::time::Duration;

/// How long a quit may take before the process is ended: room for the exit drain (1 s) and the exit transcript.
pub const GRACE: Duration = Duration::from_secs(3);
/// How long the forced restore may write.
const RESTORE_BUDGET: Duration = Duration::from_millis(250);

static STARTED: AtomicBool = AtomicBool::new(false);
/// The host process this one started (`launcher.rs`), and the extra time a quit gives it to dispose.
static HOST_PID: AtomicI32 = AtomicI32::new(0);
static HOST_EXTRA_MS: AtomicU64 = AtomicU64::new(0);

/// Records the host this process started: a quit gets `extra` more time for it, and ending the process kills it.
pub fn set_host(pid: i32, extra: Duration) {
    HOST_PID.store(pid, Ordering::Release);
    HOST_EXTRA_MS.store(
        u64::try_from(extra.as_millis()).unwrap_or(u64::MAX),
        Ordering::Release,
    );
}

/// Forgets `pid` before the child is reaped so `force_exit` cannot signal a recycled PID.
pub fn clear_host(pid: i32) {
    if HOST_PID
        .compare_exchange(pid, 0, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        HOST_EXTRA_MS.store(0, Ordering::Release);
    }
}

/// Listens for SIGTERM, SIGHUP and SIGINT on a thread of its own: each starts the grace period.
#[cfg(unix)]
pub fn install() -> std::io::Result<()> {
    use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
    let mut signals = signal_hook::iterator::Signals::new([SIGTERM, SIGHUP, SIGINT])?;
    std::thread::Builder::new()
        .name("exit-signals".to_string())
        .spawn(move || {
            for signal in signals.forever() {
                begin(128 + signal, GRACE);
            }
        })?;
    Ok(())
}

#[cfg(not(unix))]
pub fn install() -> std::io::Result<()> {
    Ok(())
}

/// The process is ending: from now it has `grace` to exit by itself (once; later calls change nothing).
pub fn begin(code: i32, grace: Duration) {
    if STARTED.swap(true, Ordering::AcqRel) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("exit-deadline".to_string())
        .spawn(move || {
            std::thread::sleep(
                grace + Duration::from_millis(HOST_EXTRA_MS.load(Ordering::Acquire)),
            );
            force_exit(code);
        });
    if spawned.is_err() {
        force_exit(code);
    }
}

/// Restores the terminal within `RESTORE_BUDGET` and ends the process now.
fn force_exit(code: i32) -> ! {
    let (done_tx, done) = std::sync::mpsc::channel();
    let restoring = std::thread::Builder::new()
        .name("exit-restore".to_string())
        .spawn(move || {
            super::restore_terminal_direct();
            let _ = done_tx.send(());
        });
    if restoring.is_ok() {
        let _ = done.recv_timeout(RESTORE_BUDGET);
    }
    // No host outlives a process that is ending by force.
    #[cfg(unix)]
    {
        let host = HOST_PID.load(Ordering::Acquire);
        if host > 0 {
            // SAFETY: `kill` to the pid of the child this process started.
            unsafe { libc::kill(host, libc::SIGKILL) };
        }
    }
    // `_exit`: no destructors or atexit handlers, which could wait on the stuck loop's locks.
    #[cfg(unix)]
    // SAFETY: `_exit` ends the process; it has no preconditions.
    unsafe {
        libc::_exit(code)
    }
    #[cfg(not(unix))]
    std::process::exit(code)
}
