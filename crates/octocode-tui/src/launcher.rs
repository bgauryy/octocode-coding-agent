//! The process owner. `octocode-tui` is what the user starts: it decides whether the start is a terminal session,
//! and for one it creates the host's channel (a socketpair, the host's fd 3), starts Node on it, and runs the terminal
//! UI in this process over the other end (`WIRE.md` 1). Everything else (print, RPC, ACP, commands, help, version,
//! piped input) is Node's alone: this process replaces itself with Node (`exec`), so nothing stays in between.
//!
//! The terminal belongs to this process from the first byte to the last: Node gets no stdin, and its stdout and
//! stderr are read here (`Tail`) and printed after the terminal is restored, so a crash message or the resume line is
//! never drawn over the UI. Node runs in a process group of its own, so terminal signals reach this process only. When
//! the UI ends, the channel is shut, Node is given time to dispose, and then it is stopped (TERM, then KILL) and
//! reaped: no host outlives this process.

mod route;
mod tail;

use std::os::fd::{FromRawFd, IntoRawFd, OwnedFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};

use crate::app::Args;
use crate::store::HOST_ENDED_EXIT_CODE;
use crate::terminal::exit;
use route::{CLI_ENV, NODE_ENV, Route};
use tail::Tail;

/// The fd the host reads frames from.
const HOST_FD: i32 = 3;
/// The environment variable that tells the host which fd carries the channel.
const HOST_FD_ENV: &str = "OCTOCODE_TERMINAL_HOST_FD";
/// Set on a Node that was started by this launcher without a terminal UI, so the Node entry never hands over again.
const LAUNCHED_ENV: &str = "OCTOCODE_NATIVE_LAUNCHER";
/// How long the host may take to dispose after the channel is shut before it is told to stop.
const HOST_DISPOSE: Duration = Duration::from_secs(3);
/// How long it may take to stop after that before it is killed.
const HOST_TERM: Duration = Duration::from_secs(1);
/// The channel stays shut-able this long after the host ended, so a leftover holder of the fd cannot keep it open.
const EOF_WAIT: Duration = Duration::from_millis(500);

/// A client invocation the host's side passes (`--ipc-fd`, `--demo`) runs the terminal UI itself.
pub fn is_client_invocation(argv: &[String]) -> bool {
    argv.iter()
        .any(|word| word == "--ipc-fd" || word == "--demo")
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

fn is_terminal() -> bool {
    // SAFETY: `isatty` reads nothing of ours.
    unsafe { libc::isatty(0) == 1 && libc::isatty(1) == 1 }
}

/// Runs the start `argv` asks for; returns the process's exit code.
pub async fn run(argv: Vec<String>) -> Result<i32> {
    if matches!(argv.as_slice(), [only] if only == "--version" || only == "-v") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(0);
    }
    let no_input = env("OCTOCODE_NO_INPUT").is_some_and(|value| !value.is_empty());
    let route = route::route(&argv, is_terminal(), no_input);
    let node = PathBuf::from(
        env(NODE_ENV)
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "node".into()),
    );
    let exe = std::env::current_exe().context("cannot find this program")?;
    let Some(cli) = route::find_cli(env, &exe) else {
        eprintln!(
            "octocode: cannot find the Node entry (dist/bundle/cli.js). Build it with `yarn build`, or set {CLI_ENV}."
        );
        return Ok(1);
    };
    match route {
        Route::Node => {
            let error = Command::new(&node)
                .arg(&cli)
                .args(&argv)
                .env(LAUNCHED_ENV, "1")
                .exec();
            eprintln!(
                "octocode: cannot start {}: {}",
                node.display(),
                spawn_hint(&error)
            );
            Ok(127)
        }
        Route::Terminal => terminal_session(argv, node, cli).await,
    }
}

fn spawn_hint(error: &std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::NotFound {
        format!("not found. Install Node.js 24.15 or newer, or set {NODE_ENV} to its path")
    } else {
        error.to_string()
    }
}

async fn terminal_session(argv: Vec<String>, node: PathBuf, cli: PathBuf) -> Result<i32> {
    let cwd = std::env::current_dir().unwrap_or_default();
    let screen = route::screen(&argv, &cwd, env);
    let (ours, theirs) = socketpair()?;
    let mut command = Command::new(&node);
    command
        .arg(&cli)
        .args(&argv)
        .env(HOST_FD_ENV, HOST_FD.to_string())
        .env_remove(LAUNCHED_ENV)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let theirs_fd = std::os::fd::AsRawFd::as_raw_fd(&theirs);
    // SAFETY: the closure runs between fork and exec and calls only async-signal-safe functions (`dup2`, `fcntl`).
    unsafe {
        command.pre_exec(move || {
            if theirs_fd == HOST_FD {
                let flags = libc::fcntl(HOST_FD, libc::F_GETFD);
                if flags < 0 || libc::fcntl(HOST_FD, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            } else if libc::dup2(theirs_fd, HOST_FD) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let channel = Channel::of(&ours)?;
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            eprintln!(
                "octocode: cannot start {}: {}",
                node.display(),
                spawn_hint(&error)
            );
            return Ok(1);
        }
    };
    // Only the host holds its end now: its death is the channel's end of file.
    drop(theirs);
    let out = Tail::spawn(child.stdout.take());
    let err = Tail::spawn(child.stderr.take());
    let host = Host::watch(child, channel)?;
    exit::set_host(host.pid, HOST_DISPOSE + HOST_TERM + Duration::from_secs(1));

    let args = Args {
        ipc_fd: Some(ours.into_raw_fd().to_string()),
        pre_session: true,
        owns_host: true,
        images: screen.images,
        inline: screen.inline,
        debug_log: env("OCTOCODE_TUI_DEBUG_LOG")
            .filter(|path| !path.trim().is_empty())
            .map(PathBuf::from),
        ..Args::default()
    };
    // The terminal is restored when this returns, on every path the client has.
    let client = crate::app::run(args).await;
    let status = host.stop();
    let client_code = match client {
        Ok(code) => code,
        Err(error) => {
            eprintln!("octocode: {error:#}");
            1
        }
    };
    Ok(report(client_code, status, &out, &err))
}

/// A socketpair whose ends are both close-on-exec: the host's end gets its fd 3 in the child (`dup2` clears the flag).
fn socketpair() -> Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0 as libc::c_int; 2];
    // SAFETY: `socketpair` writes two descriptors into `fds`.
    if unsafe { libc::socketpair(libc::AF_UNIX, libc::SOCK_STREAM, 0, fds.as_mut_ptr()) } != 0 {
        anyhow::bail!("socketpair: {}", std::io::Error::last_os_error());
    }
    for fd in fds {
        // SAFETY: `fcntl` on a descriptor `socketpair` just returned.
        unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    // SAFETY: `socketpair` returned two new descriptors that nothing else owns.
    Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

/// A second descriptor for our end of the channel, kept to shut it down whatever the client's tasks still hold.
#[derive(Clone, Copy)]
struct Channel(i32);

impl Channel {
    fn of(fd: &OwnedFd) -> Result<Self> {
        // SAFETY: `fcntl` duplicates a descriptor we own; `F_DUPFD_CLOEXEC` marks the copy close-on-exec.
        let copy = unsafe {
            libc::fcntl(
                std::os::fd::AsRawFd::as_raw_fd(fd),
                libc::F_DUPFD_CLOEXEC,
                10,
            )
        };
        if copy < 0 {
            anyhow::bail!("dup: {}", std::io::Error::last_os_error());
        }
        Ok(Self(copy))
    }

    /// The host reads the end of file at once. The descriptor stays open for the life of the process.
    fn shut(self) {
        // SAFETY: `shutdown` on a socket descriptor; an error (already shut) changes nothing.
        unsafe { libc::shutdown(self.0, libc::SHUT_RDWR) };
    }
}

type Ended = Arc<(Mutex<Option<ExitStatus>>, Condvar)>;

/// The running host: reaped by a thread of its own, stopped and waited for by `stop`.
struct Host {
    pid: i32,
    channel: Channel,
    ended: Ended,
}

impl Host {
    fn watch(mut child: Child, channel: Channel) -> Result<Self> {
        let pid = i32::try_from(child.id()).context("pid out of range")?;
        let ended: Ended = Arc::new((Mutex::new(None), Condvar::new()));
        let slot = Arc::clone(&ended);
        std::thread::Builder::new()
            .name("host-wait".into())
            .spawn(move || {
                let status = child
                    .wait()
                    .unwrap_or_else(|_| ExitStatus::from_raw(1 << 8));
                // A holder of the fd left behind (a grandchild) must not keep the client waiting for a host that is gone.
                std::thread::sleep(EOF_WAIT);
                channel.shut();
                let (value, signal) = &*slot;
                *value
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(status);
                signal.notify_all();
            })?;
        Ok(Self {
            pid,
            channel,
            ended,
        })
    }

    fn wait(&self, limit: Duration) -> Option<ExitStatus> {
        let (value, signal) = &*self.ended;
        let deadline = Instant::now() + limit;
        let mut guard = value
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        loop {
            if let Some(status) = *guard {
                return Some(status);
            }
            let left = deadline.checked_duration_since(Instant::now())?;
            guard = signal
                .wait_timeout(guard, left)
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .0;
        }
    }

    fn signal(&self, signal: i32) {
        // SAFETY: `kill` to the pid of our own child, which is not reaped until its status was stored.
        unsafe { libc::kill(self.pid, signal) };
    }

    /// Shuts the channel, gives the host time to dispose, then stops it (TERM, KILL). Returns how it ended.
    fn stop(&self) -> ExitStatus {
        self.channel.shut();
        if let Some(status) = self.wait(HOST_DISPOSE) {
            return status;
        }
        self.signal(libc::SIGTERM);
        if let Some(status) = self.wait(HOST_TERM) {
            return status;
        }
        self.signal(libc::SIGKILL);
        self.wait(Duration::from_secs(10))
            .unwrap_or_else(|| ExitStatus::from_raw(libc::SIGKILL))
    }
}

impl Drop for Host {
    /// A panic or early return past `stop` still leaves no host behind.
    fn drop(&mut self) {
        let (value, _) = &*self.ended;
        let done = value
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some();
        if !done {
            self.signal(libc::SIGKILL);
        }
    }
}

/// The exit code and what to say after the terminal is restored.
fn report(client_code: i32, host: ExitStatus, out: &Tail, err: &Tail) -> i32 {
    let host_code = host
        .code()
        .or_else(|| host.signal().map(|signal| 128 + signal));
    let stdout = out.finish();
    let stderr = err.finish();
    let clean = host_code == Some(0);
    let _ = std::io::Write::write_all(&mut std::io::stdout(), &stdout);
    if !clean && !stderr.is_empty() {
        let _ = std::io::Write::write_all(&mut std::io::stderr(), &stderr);
        if !stderr.ends_with(b"\n") {
            eprintln!();
        }
    }
    if client_code == HOST_ENDED_EXIT_CODE {
        // The host ended under the client: its status is the run's.
        if !clean {
            match host.code() {
                Some(code) => eprintln!("octocode: the host exited with code {code}"),
                None => eprintln!(
                    "octocode: the host was stopped by signal {}",
                    host.signal().unwrap_or(0)
                ),
            }
        }
        return host_code.unwrap_or(1);
    }
    if !clean {
        eprintln!(
            "octocode: the host did not end cleanly ({})",
            describe(host)
        );
    }
    client_code
}

fn describe(status: ExitStatus) -> String {
    match (status.code(), status.signal()) {
        (Some(code), _) => format!("exit code {code}"),
        (None, Some(signal)) => format!("signal {signal}"),
        _ => "unknown status".to_string(),
    }
}
