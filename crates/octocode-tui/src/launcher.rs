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
use crate::crash_log;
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

/// Spec for spawning the Node host lazily after the TUI has drawn its first frame and the user first requests a host service.
#[derive(Clone)]
pub struct LazyHostSpec {
    pub node: PathBuf,
    pub cli: PathBuf,
    pub argv: Vec<String>,
    #[cfg(unix)]
    pub spawned: Arc<Mutex<Option<SpawnedHost>>>,
}

impl std::fmt::Debug for LazyHostSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LazyHostSpec")
            .field("node", &self.node)
            .field("cli", &self.cli)
            .field("argv", &self.argv)
            .finish()
    }
}

#[cfg(unix)]
pub struct SpawnedHost {
    host: Host,
    started: std::time::SystemTime,
    out: Tail,
    err: Tail,
}

#[cfg(unix)]
impl LazyHostSpec {
    /// Spawns the Node host over a fresh Unix socketpair, returning our end's raw fd for `ipc::connect_fd`.
    pub fn spawn_now(&self) -> Result<i32, String> {
        let (ours, theirs) = socketpair().map_err(|error| error.to_string())?;
        let (host, started, out, err) = spawn_host_process(
            &self.node, &self.cli, &self.argv, &ours, theirs,
        )
        .map_err(|error| {
            format!(
                "octocode: cannot start {}: {}",
                self.node.display(),
                spawn_hint(&error)
            )
        })?;
        let mut slot = self
            .spawned
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *slot = Some(SpawnedHost {
            host,
            started,
            out,
            err,
        });
        Ok(ours.into_raw_fd())
    }
}

#[cfg(unix)]
fn spawn_hint(error: &std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::NotFound {
        format!("not found. Install Node.js 24.15 or newer, or set {NODE_ENV} to its path")
    } else {
        error.to_string()
    }
}

#[cfg(unix)]
fn spawn_host_process(
    node: &PathBuf,
    cli: &PathBuf,
    argv: &[String],
    ours: &OwnedFd,
    theirs: OwnedFd,
) -> std::io::Result<(Host, std::time::SystemTime, Tail, Tail)> {
    let mut command = Command::new(node);
    command
        .arg(cli)
        .args(argv)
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
    let channel = Channel::of(ours).map_err(std::io::Error::other)?;
    let started = std::time::SystemTime::now();
    let mut child = command.spawn()?;
    // Only the host holds its end now: its death is the channel's end of file.
    drop(theirs);
    let out = Tail::spawn(child.stdout.take());
    let err = Tail::spawn(child.stderr.take());
    let host = Host::watch(child, channel).map_err(std::io::Error::other)?;
    Ok((host, started, out, err))
}

#[cfg(unix)]
async fn terminal_session(argv: Vec<String>, node: PathBuf, cli: PathBuf) -> Result<i32> {
    let cwd = std::env::current_dir().unwrap_or_default();
    let screen = route::screen(&argv, &cwd, env);
    let debug_log = env("OCTOCODE_TUI_DEBUG_LOG")
        .filter(|path| !path.trim().is_empty())
        .map(PathBuf::from);

    if route::is_lazy_start(&argv, env) {
        let spawned = Arc::new(Mutex::new(None));
        let lazy_spec = LazyHostSpec {
            node,
            cli,
            argv: argv.clone(),
            spawned: Arc::clone(&spawned),
        };
        let args = Args {
            ipc_fd: None,
            pre_session: false,
            open_settings: false,
            settings_local: false,
            lazy_host: Some(lazy_spec),
            owns_host: true,
            images: screen.images,
            inline: screen.inline,
            initial_theme_name: screen.theme_name,
            initial_model: screen.model_hint,
            initial_thinking: screen.thinking_hint,
            debug_log,
            ..Args::default()
        };
        let client = crate::app::run(args).await;
        let taken = spawned
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(SpawnedHost {
            host,
            started,
            out,
            err,
        }) = taken
        {
            let status = host.stop();
            record_abnormal_end(
                status,
                host.was_forced(),
                client.as_ref().ok().copied(),
                started,
                &err,
            );
            let client_code = match client {
                Ok(code) => code,
                Err(error) => {
                    eprintln!("octocode: {error:#}");
                    1
                }
            };
            return Ok(report(client_code, status, &out, &err));
        }
        return match client {
            Ok(code) => Ok(code),
            Err(error) => {
                eprintln!("octocode: {error:#}");
                Ok(1)
            }
        };
    }

    let (ours, theirs) = socketpair()?;
    let (host, started, out, err) = match spawn_host_process(&node, &cli, &argv, &ours, theirs) {
        Ok(started) => started,
        Err(error) => {
            eprintln!(
                "octocode: cannot start {}: {}",
                node.display(),
                spawn_hint(&error)
            );
            return Ok(1);
        }
    };

    let args = Args {
        ipc_fd: Some(ours.into_raw_fd().to_string()),
        pre_session: true,
        open_settings: route::opens_settings(&argv),
        settings_local: route::opens_settings_local(&argv),
        lazy_host: None,
        owns_host: true,
        images: screen.images,
        inline: screen.inline,
        initial_theme_name: screen.theme_name,
        initial_model: screen.model_hint,
        initial_thinking: screen.thinking_hint,
        debug_log,
        ..Args::default()
    };
    // The terminal is restored when this returns, on every path the client has.
    let client = crate::app::run(args).await;
    let status = host.stop();
    record_abnormal_end(
        status,
        host.was_forced(),
        client.as_ref().ok().copied(),
        started,
        &err,
    );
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

/// A second descriptor for our end of the channel, kept to shut it down whatever the client's tasks still hold,
/// and closed automatically once both `Host` and `host-wait` release their `Arc`.
#[derive(Clone)]
struct Channel(Arc<OwnedFd>);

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
        // SAFETY: `copy` is a freshly duplicated descriptor owned solely by this `OwnedFd`.
        let owned = unsafe { OwnedFd::from_raw_fd(copy) };
        Ok(Self(Arc::new(owned)))
    }

    /// Shuts down both directions of the socket so the host reads end of file at once.
    fn shut(&self) {
        // SAFETY: `self.0` is a live `OwnedFd` for our socketpair end; an error (already shut) changes nothing.
        unsafe { libc::shutdown(std::os::fd::AsRawFd::as_raw_fd(&*self.0), libc::SHUT_RDWR) };
    }
}

/// Blocks until `child_id` has exited without reaping it (`WNOWAIT`), keeping its PID reserved in the OS
/// until `Child::wait` runs under the `ended` lock. Returns `false` only if `waitid` is rejected.
fn wait_until_exited(child_id: u32) -> bool {
    loop {
        // SAFETY: `siginfo_t` is a plain C data struct for which an all-zero bit pattern is valid.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        // SAFETY: `waitid` with `WEXITED | WNOWAIT` inspects our child `child_id` and writes into `info`
        // without reaping the zombie or invalidating `Child::wait`.
        let rc = unsafe {
            libc::waitid(
                libc::P_PID,
                child_id as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if rc == 0 {
            return true;
        }
        match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::EINTR) => continue,
            Some(libc::ECHILD) => return true,
            _ => return false,
        }
    }
}

type Ended = Arc<(Mutex<Option<ExitStatus>>, Condvar)>;

/// The running host: reaped by a thread of its own, stopped and waited for by `stop`.
struct Host {
    pid: i32,
    channel: Channel,
    ended: Ended,
    /// This process stopped the host (TERM or KILL after it would not dispose): its signal death is not a crash.
    forced: std::sync::atomic::AtomicBool,
}

impl Host {
    fn watch(child: Child, channel: Channel) -> Result<Self> {
        let child_id = child.id();
        let pid = i32::try_from(child_id).context("pid out of range")?;
        let ended: Ended = Arc::new((Mutex::new(None), Condvar::new()));
        let slot = Arc::clone(&ended);
        let wait_channel = channel.clone();
        let child_cell = Arc::new(Mutex::new(Some(child)));
        let wait_child = Arc::clone(&child_cell);
        exit::set_host(pid, HOST_DISPOSE + HOST_TERM + Duration::from_secs(1));
        let spawned = std::thread::Builder::new()
            .name("host-wait".into())
            .spawn(move || {
                let Some(mut child) = wait_child
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take()
                else {
                    return;
                };
                if wait_until_exited(child_id) {
                    exit::clear_host(pid);
                    // A holder of the fd left behind (a grandchild) must not keep the client waiting for a host that is gone.
                    std::thread::sleep(EOF_WAIT);
                    wait_channel.shut();
                    let (value, signal) = &*slot;
                    {
                        let mut guard = value
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        exit::clear_host(pid);
                        let status = child
                            .wait()
                            .unwrap_or_else(|_| ExitStatus::from_raw(1 << 8));
                        *guard = Some(status);
                    }
                    signal.notify_all();
                } else {
                    let status = child
                        .wait()
                        .unwrap_or_else(|_| ExitStatus::from_raw(1 << 8));
                    exit::clear_host(pid);
                    {
                        let (value, signal) = &*slot;
                        *value
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(status);
                        signal.notify_all();
                    }
                    std::thread::sleep(EOF_WAIT);
                    wait_channel.shut();
                }
            });
        if let Err(error) = spawned {
            exit::clear_host(pid);
            if let Some(mut child) = child_cell
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                let _ = child.kill();
                let _ = child.wait();
            }
            return Err(error.into());
        }
        Ok(Self {
            pid,
            channel,
            ended,
            forced: std::sync::atomic::AtomicBool::new(false),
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
        let (value, _) = &*self.ended;
        let guard = value
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.is_some() {
            return;
        }
        self.forced
            .store(true, std::sync::atomic::Ordering::Relaxed);
        // SAFETY: `self.ended` is locked and `None`, and `host-wait` reaps `self.pid` via `child.wait()` under
        // this same lock immediately before storing `Some`, so `self.pid` cannot have been reaped or recycled.
        unsafe { libc::kill(self.pid, signal) };
    }

    fn was_forced(&self) -> bool {
        self.forced.load(std::sync::atomic::Ordering::Relaxed)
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
        self.signal(libc::SIGKILL);
    }
}

/// Whether a host's end is one to record: it died under the user (a signal this process did not send), or it ended
/// by its own non-zero code while the client was showing a session. A host that wrote its own crash record since it started
/// already told the story, and one that stopped before any session (a routine configuration error, said on stderr)
/// crashed nothing.
fn is_abnormal_end(
    status: ExitStatus,
    forced: bool,
    client_code: Option<i32>,
    had_session: bool,
    host_wrote_record: bool,
) -> bool {
    if host_wrote_record {
        return false;
    }
    let died = status.signal().is_some() && !forced;
    let ended_under_user =
        had_session && client_code == Some(HOST_ENDED_EXIT_CODE) && !status.success();
    died || ended_under_user
}

/// A host that died under the user (a signal, an abort, a native crash: nothing in JavaScript could write it down)
/// leaves a record in the crash log for the next start (see `is_abnormal_end`).
fn record_abnormal_end(
    status: ExitStatus,
    forced: bool,
    client_code: Option<i32>,
    started: std::time::SystemTime,
    err: &Tail,
) {
    let Some(path) = crash_log::default_path() else {
        return;
    };
    let session_id = crash_log::remembered_session();
    if !is_abnormal_end(
        status,
        forced,
        client_code,
        session_id.is_some(),
        crash_log::has_host_crash_since(&path, started),
    ) {
        return;
    }
    let exit = crash_log::HostExit {
        code: status.code(),
        signal: status.signal(),
        session_id,
        stderr: err.finish(),
        cwd: std::env::current_dir()
            .map(|dir| dir.display().to_string())
            .unwrap_or_default(),
    };
    if let Err(error) = crash_log::append(
        &path,
        crash_log::host_exit_record(&exit, std::time::SystemTime::now()),
    ) {
        eprintln!(
            "octocode: the crash log {} could not be written: {error}",
            path.display()
        );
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

#[cfg(test)]
mod abnormal_end_tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    fn code(code: i32) -> ExitStatus {
        ExitStatus::from_raw(code << 8)
    }

    #[test]
    fn a_host_that_wrote_its_own_record_or_never_had_a_session_is_not_recorded_again() {
        let signal = ExitStatus::from_raw(libc::SIGSEGV);
        assert!(is_abnormal_end(signal, false, Some(1), true, false));
        // The host's own fresh crash record already says it.
        assert!(!is_abnormal_end(signal, false, Some(1), true, true));
        assert!(!is_abnormal_end(
            code(1),
            false,
            Some(HOST_ENDED_EXIT_CODE),
            true,
            true
        ));
        // A routine configuration error before any session is not a crash.
        assert!(!is_abnormal_end(
            code(1),
            false,
            Some(HOST_ENDED_EXIT_CODE),
            false,
            false
        ));
        assert!(is_abnormal_end(
            code(1),
            false,
            Some(HOST_ENDED_EXIT_CODE),
            true,
            false
        ));
    }

    #[test]
    fn a_render_panic_record_does_not_hide_a_host_killed_by_a_signal() {
        let dir = std::env::temp_dir().join(format!("octocode-abnormal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("crashes.json");
        let started = std::time::SystemTime::now() - std::time::Duration::from_secs(1);
        let now = std::time::SystemTime::now();
        let signal = ExitStatus::from_raw(libc::SIGKILL);
        let abnormal = |path: &std::path::Path| {
            is_abnormal_end(
                signal,
                false,
                Some(1),
                true,
                crash_log::has_host_crash_since(path, started),
            )
        };
        let recovered = crash_log::recovered_record("tui-render", "panic", None, "/w", now);
        crash_log::append(&path, recovered).unwrap();
        assert!(abnormal(&path));
        let mut crash = crash_log::recovered_record("host", "boom", None, "/w", now);
        crash["kind"] = serde_json::json!("uncaught_exception");
        crash_log::append(&path, crash).unwrap();
        assert!(!abnormal(&path));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn host_watch_guards_reap_under_lock_and_releases_duplicated_channel_fd() {
        let (ours, theirs) = socketpair().unwrap();
        drop(theirs);
        let channel = Channel::of(&ours).unwrap();
        let weak_fd = Arc::downgrade(&channel.0);
        let child = Command::new("sh").args(["-c", "exit 7"]).spawn().unwrap();
        let host = Host::watch(child, channel).unwrap();
        let status = host.wait(Duration::from_secs(5));
        assert_eq!(status.and_then(|s| s.code()), Some(7));
        assert!(!host.was_forced());
        // Signaling after exit is a locked no-op and never marks the host forced or targets a reaped PID.
        host.signal(libc::SIGKILL);
        assert!(!host.was_forced());
        drop(host);
        assert!(
            weak_fd.upgrade().is_none(),
            "duplicated Channel OwnedFd must be dropped once Host and host-wait finish"
        );
    }
}
