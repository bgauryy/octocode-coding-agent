//! The terminal UI binary is the process: it starts Node as its host over fd 3, owns the terminal, propagates the
//! host's exit code, restores the terminal when the host crashes, and leaves no host behind.
//!
//! The host here is a small Node script (`OCTOCODE_CLI`) that answers the client's hello with a recorded `host.meta`
//! and then follows its mode: `typed` (exit 0 on the client's first `keypress-activity`, which a typed key sends), `crash` (write to stderr, exit 3
//! on the same frame), `hang` (ignore everything, record its pid, survive until killed).
#![cfg(unix)]

#[cfg(test)]
mod pty {
    use std::io::{Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    const HOST: &str = r#"
const fs = require("node:fs");
const net = require("node:net");
const [mode, out, metaFile] = process.argv.slice(2);
fs.writeFileSync(out + ".pid", String(process.pid));
const meta = fs.readFileSync(metaFile, "utf8").split("\n")[0];
const socket = new net.Socket({ fd: Number(process.env.OCTOCODE_TERMINAL_HOST_FD), readable: true, writable: true });
let buffer = "";
socket.setEncoding("utf8");
socket.on("data", (chunk) => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf("\n")) !== -1) {
    const frame = JSON.parse(buffer.slice(0, at));
    fs.appendFileSync(out + ".frames", frame.type + "\n");
    buffer = buffer.slice(at + 1);
    if (frame.type === "hello") {
      fs.writeFileSync(out + ".stdin", String(require("node:tty").isatty(0)));
      socket.write(meta + "\n");
    } else if (mode === "hang") {
      // Nothing answers; the process outlives its channel until it is stopped.
    } else if (frame.type === "keypress-activity" && mode === "typed") {
      fs.writeFileSync(out, "typed");
      process.exit(0);
    } else if (frame.type === "keypress-activity" && mode === "crash") {
      process.stderr.write("boom: host crashed\n");
      process.exit(3);
    } else if (frame.type === "keypress-activity" && mode === "kill") {
      process.stderr.write("native abort: out of memory\n");
      process.kill(process.pid, "SIGKILL");
    }
  }
});
if (mode === "hang") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
"#;

    struct Run {
        child: Child,
        master: std::fs::File,
        dir: PathBuf,
        /// Everything the terminal showed, from the start.
        log: Vec<u8>,
    }

    impl Drop for Run {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn meta_file() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/wire/host.ndjson")
    }

    impl Run {
        fn start(mode: &str, name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("octocode-launch-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap_or_else(|error| panic!("{error}"));
            let host = dir.join("host.cjs");
            std::fs::write(&host, HOST).unwrap_or_else(|error| panic!("{error}"));
            let mut master = 0;
            let mut slave = 0;
            let mut size = libc::winsize {
                ws_row: 40,
                ws_col: 120,
                ws_xpixel: 0,
                ws_ypixel: 0,
            };
            // SAFETY: `openpty` writes two descriptors into the given ints; name and termios may be null.
            let opened = unsafe {
                libc::openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    &mut size,
                )
            };
            assert_eq!(opened, 0, "openpty: {}", std::io::Error::last_os_error());
            for fd in [master, slave] {
                // SAFETY: `fcntl` on a descriptor `openpty` just returned.
                unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
            }
            // SAFETY: `openpty` returned two new descriptors that nothing else owns.
            let (master, slave) =
                unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
            let stdio = |fd: &OwnedFd| {
                Stdio::from(fd.try_clone().unwrap_or_else(|error| panic!("{error}")))
            };
            let child = Command::new(env!("CARGO_BIN_EXE_octocode-tui"))
                .arg(mode)
                .arg(dir.join("out"))
                .arg(meta_file())
                .env("OCTOCODE_CLI", &host)
                .env("OCTOCODE_NODE", "node")
                .env("OCTOCODE_HOME", dir.join("home"))
                .env("TERM", "xterm-256color")
                .env_remove("OCTOCODE_NO_INPUT")
                .env_remove("TMUX")
                .current_dir(&dir)
                .stdin(stdio(&slave))
                .stdout(stdio(&slave))
                .stderr(stdio(&slave))
                .spawn()
                .unwrap_or_else(|error| panic!("{error}"));
            Self {
                child,
                master: std::fs::File::from(master),
                dir,
                log: Vec::new(),
            }
        }

        fn send(&mut self, bytes: &[u8]) {
            self.master
                .write_all(bytes)
                .unwrap_or_else(|error| panic!("{error}"));
        }

        /// Everything written until `done` holds for the bytes so far, or `window` passes.
        fn read_until(&mut self, window: Duration, done: impl Fn(&[u8]) -> bool) -> Vec<u8> {
            let deadline = Instant::now() + window;
            let mut out = Vec::new();
            let mut buffer = [0u8; 65536];
            while !done(&out) {
                let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                let mut poll = libc::pollfd {
                    fd: self.master.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                let wait = i32::try_from(left.as_millis().max(1)).unwrap_or(i32::MAX);
                // SAFETY: one valid pollfd for the duration of the call.
                if unsafe { libc::poll(&mut poll, 1, wait) } <= 0 {
                    continue;
                }
                match self.master.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        out.extend_from_slice(&buffer[..read]);
                        self.log.extend_from_slice(&buffer[..read]);
                    }
                }
            }
            out
        }

        fn wait_exit(&mut self, window: Duration) -> Option<std::process::ExitStatus> {
            let deadline = Instant::now() + window;
            loop {
                if let Ok(Some(status)) = self.child.try_wait() {
                    return Some(status);
                }
                if Instant::now() >= deadline {
                    return None;
                }
                // A terminal nobody reads fills and blocks the client's writes: keep it drained.
                self.read_until(Duration::from_millis(20), |_| false);
            }
        }

        /// The frame types (and submitted text) the host received, one per line.
        fn frames(&self) -> String {
            std::fs::read_to_string(self.dir.join("out.frames")).unwrap_or_default()
        }

        fn host_pid(&self) -> i32 {
            let path = self.dir.join("out.pid");
            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline {
                if let Ok(text) = std::fs::read_to_string(&path) {
                    return text
                        .trim()
                        .parse()
                        .unwrap_or_else(|error| panic!("{error}"));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            panic!("the host never started");
        }

        /// The alternate-screen switch and the first footer may arrive in a single PTY read.
        fn wait_for_editor(&mut self) {
            let ready = |bytes: &[u8]| {
                if !contains(bytes, b"\x1b[?1049h") {
                    return false;
                }
                // On a blank screen a cursor move can stand in for the space in "no model".
                let size = |value| std::num::NonZeroU16::new(value).expect("nonzero PTY dimension");
                let mut vt = vt100::Parser::new(size(40), size(120), 0);
                vt.process(bytes);
                let screen = vt.screen().contents();
                screen.contains("no model") || screen.contains("/model")
            };
            let first = self.read_until(Duration::from_secs(15), ready);
            assert!(
                ready(&first),
                "first frame missing editor/footer: {first:?}"
            );
        }

        /// Types into the client once its first frame is drawn (the screen switch is the sign).
        fn wait_drawn(&mut self) -> Vec<u8> {
            let drawn = self.read_until(Duration::from_secs(15), |bytes| {
                contains(bytes, b"\x1b[?1049h")
            });
            assert!(
                contains(&drawn, b"\x1b[?1049h"),
                "no first frame: {drawn:?}"
            );
            // The host's meta arrives after hello; give the input line a moment.
            drawn
        }
    }

    fn contains(haystack: &[u8], needle: &[u8]) -> bool {
        haystack
            .windows(needle.len())
            .any(|window| window == needle)
    }

    fn alive(pid: i32) -> bool {
        // SAFETY: signal 0 only checks the pid.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    fn type_keys(run: &mut Run, text: &str) {
        // The host has greeted once it saw the client's first frames; keys typed before the editor is up are lost, so
        // the key is typed again until the host hears it.
        let deadline = Instant::now() + Duration::from_secs(30);
        while !run.frames().contains("terminal.size") && Instant::now() < deadline {
            run.read_until(Duration::from_millis(50), |_| false);
        }
        while !run.frames().contains("keypress-activity") && Instant::now() < deadline {
            run.read_until(Duration::from_millis(400), |_| false);
            run.send(text.as_bytes());
        }
    }

    #[test]
    fn starts_types_and_exits_with_the_hosts_code() {
        let mut run = Run::start("typed", "ok");
        run.wait_drawn();
        type_keys(&mut run, "x");
        let status = run.wait_exit(Duration::from_secs(15)).unwrap_or_else(|| {
            panic!(
                "the launcher exits with its host; the host saw {:?}",
                run.frames()
            )
        });
        assert_eq!(status.code(), Some(0));
        let seen =
            std::fs::read_to_string(run.dir.join("out")).expect("the host heard the typed keys");
        assert_eq!(seen, "typed");
        // The host got no tty on stdin: the terminal stayed with the launcher.
        assert_eq!(
            std::fs::read_to_string(run.dir.join("out.stdin")).unwrap_or_default(),
            "false"
        );
        let pid = run.host_pid();
        assert!(!alive(pid), "the host outlived the launcher");
    }

    #[test]
    fn a_host_crash_shows_the_error_after_the_terminal_is_restored() {
        let mut run = Run::start("crash", "crash");
        run.wait_drawn();
        type_keys(&mut run, "x");
        run.read_until(Duration::from_secs(15), |bytes| {
            contains(bytes, b"boom: host crashed")
        });
        let status = run
            .wait_exit(Duration::from_secs(15))
            .expect("the launcher exits when its host crashes");
        run.read_until(Duration::from_millis(500), |_| false);
        let tail = run.log.clone();
        assert_eq!(status.code(), Some(3), "the host's exit code is the run's");
        let leave = tail.windows(8).position(|window| window == b"\x1b[?1049l");
        let message = tail
            .windows(18)
            .position(|window| window == b"boom: host crashed");
        let (Some(leave), Some(message)) = (leave, message) else {
            panic!("expected the alternate screen to end before the host's message: {tail:?}");
        };
        assert!(leave < message, "the message was drawn over the UI");
        assert!(contains(&tail, b"the host exited with code 3"));
        // Mouse tracking and bracketed paste are off again.
        assert!(contains(&tail, b"\x1b[?2004l"));
        assert!(!alive(run.host_pid()));
    }

    #[test]
    fn a_host_killed_by_a_signal_leaves_a_record_in_the_crash_log() {
        let mut run = Run::start("kill", "kill");
        run.wait_drawn();
        type_keys(&mut run, "x");
        run.wait_exit(Duration::from_secs(15))
            .expect("the launcher exits when its host is killed");
        let text = std::fs::read_to_string(run.dir.join("home/crashes.json"))
            .expect("the launcher wrote the crash log");
        let records: Vec<serde_json::Value> = serde_json::from_str(&text).expect("a JSON array");
        assert_eq!(records.len(), 1, "{text}");
        let record = &records[0];
        assert_eq!(record["kind"], "host_exit");
        assert_eq!(record["signal"], 9);
        assert_eq!(record["notified"], false);
        let cwd = std::fs::canonicalize(record["cwd"].as_str().unwrap_or_default()).expect("cwd");
        assert_eq!(cwd, std::fs::canonicalize(&run.dir).expect("dir"));
        assert!(
            record["stderrTail"]
                .as_str()
                .is_some_and(|tail| tail.contains("native abort: out of memory")),
            "{text}"
        );
        assert!(
            record["sessionId"].is_string(),
            "the session is named: {text}"
        );
    }

    #[test]
    fn a_clean_exit_leaves_no_crash_record() {
        let mut run = Run::start("typed", "clean");
        run.wait_drawn();
        type_keys(&mut run, "x");
        run.wait_exit(Duration::from_secs(15)).expect("exit");
        assert!(!run.dir.join("home/crashes.json").exists());
    }

    #[test]
    fn a_hung_host_is_stopped_when_the_user_quits() {
        let mut run = Run::start("hang", "hang");
        run.wait_drawn();
        let pid = run.host_pid();
        // Ctrl-C twice is the client's quit, once the host has greeted.
        let deadline = Instant::now() + Duration::from_secs(30);
        while !run.frames().contains("terminal.size") && Instant::now() < deadline {
            run.read_until(Duration::from_millis(50), |_| false);
        }
        run.read_until(Duration::from_millis(1500), |_| false);
        // Ctrl-C twice within a second is the client's quit; a press the screen spends on a notice or layer does not
        // count, so the user presses again until the program ends, as here.
        let quit_deadline = Instant::now() + Duration::from_secs(20);
        // Once the client leaves the alternate screen it no longer reads input.
        // A further write can race PTY close while the launcher reaps the host.
        let restored = |bytes: &[u8]| contains(bytes, b"\x1b[?1049l");
        let before_quit = run.log.len();
        while !restored(&run.log[before_quit..]) && Instant::now() < quit_deadline {
            run.send(b"\x03");
            run.read_until(Duration::from_millis(400), restored);
        }
        assert!(
            restored(&run.log[before_quit..]),
            "quit restores the terminal"
        );
        run.wait_exit(Duration::from_secs(15))
            .expect("the launcher ends after quit");
        let deadline = Instant::now() + Duration::from_secs(5);
        while alive(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(
            !alive(pid),
            "the host survived the launcher (a TERM-ignoring host is killed)"
        );
    }

    #[test]
    fn lazy_start_draws_first_frame_then_warms_host_on_start_and_honors_on_demand() {
        let dir = std::env::temp_dir().join(format!("octocode-launch-lazy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap_or_else(|error| panic!("{error}"));
        let host = dir.join("host.cjs");
        let lazy_host_js = format!(
            r#"
const fs = require("node:fs");
const net = require("node:net");
const out = {:?};
const metaFile = {:?};
fs.writeFileSync(out + ".pid", String(process.pid));
const meta = fs.readFileSync(metaFile, "utf8").split(/\r?\n/)[0];
const socket = new net.Socket({{ fd: Number(process.env.OCTOCODE_TERMINAL_HOST_FD), readable: true, writable: true }});
let buffer = "";
socket.setEncoding("utf8");
socket.on("data", (chunk) => {{
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf("\x0a")) !== -1) {{
    const frame = JSON.parse(buffer.slice(0, at));
    fs.appendFileSync(out + ".frames", frame.type + "\x0a");
    buffer = buffer.slice(at + 1);
    if (frame.type === "hello") {{
      socket.write(meta + "\x0a");
    }} else if (frame.type === "submit") {{
      fs.writeFileSync(out, frame.text || "submitted");
      process.exit(0);
    }}
  }}
}});
"#,
            dir.join("out"),
            meta_file(),
        );
        std::fs::write(&host, lazy_host_js).unwrap_or_else(|error| panic!("{error}"));
        let spawn_pty = |extra_env: Option<(&str, &str)>, sub: &str| -> Run {
            let sub_dir = dir.join(sub);
            std::fs::create_dir_all(&sub_dir).unwrap_or_else(|error| panic!("{error}"));
            let mut master = 0;
            let mut slave = 0;
            let mut size = libc::winsize {
                ws_row: 40,
                ws_col: 120,
                ws_xpixel: 0,
                ws_ypixel: 0,
            };
            // SAFETY: `openpty` writes two descriptors into the given ints.
            let opened = unsafe {
                libc::openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    &mut size,
                )
            };
            assert_eq!(opened, 0);
            for fd in [master, slave] {
                // SAFETY: `openpty` returned valid descriptors; setting `FD_CLOEXEC` is safe.
                unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
            }
            // SAFETY: `openpty` returned two newly allocated descriptors owned by this test.
            let (master, slave) =
                unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
            let stdio = |fd: &OwnedFd| {
                Stdio::from(fd.try_clone().unwrap_or_else(|error| panic!("{error}")))
            };
            let mut cmd = Command::new(env!("CARGO_BIN_EXE_octocode-tui"));
            cmd.arg("--trust")
                .env("OCTOCODE_CLI", &host)
                .env("OCTOCODE_NODE", "node")
                .env("OCTOCODE_HOME", sub_dir.join("home"))
                .env("OCTOCODE_TUI_DEBUG_LOG", sub_dir.join("debug.log"))
                .env("TERM", "xterm-256color")
                .env_remove("OCTOCODE_NO_INPUT")
                .env_remove("OCTOCODE_LAZY_NODE")
                .env_remove("TMUX")
                .current_dir(&sub_dir)
                .stdin(stdio(&slave))
                .stdout(stdio(&slave))
                .stderr(stdio(&slave));
            if let Some((k, v)) = extra_env {
                cmd.env(k, v);
            }
            let child = cmd.spawn().unwrap_or_else(|error| panic!("{error}"));
            Run {
                child,
                master: std::fs::File::from(master),
                dir: sub_dir,
                log: Vec::new(),
            }
        };

        // 1. Default start: draws first frame in Rust before spawning Node, then immediately warms the host on start!
        let _ = std::fs::remove_file(dir.join("out.pid"));
        let _ = std::fs::remove_file(dir.join("out.frames"));
        let _ = std::fs::remove_file(dir.join("out"));
        let mut warm = spawn_pty(None, "warm");
        warm.wait_for_editor();
        let warm_deadline = Instant::now() + Duration::from_secs(10);
        while !dir.join("out.pid").exists() && Instant::now() < warm_deadline {
            let _ = warm.read_until(Duration::from_millis(50), |_| false);
        }
        assert!(
            dir.join("out.pid").exists(),
            "Default start must warm the host right after frame 0 so the model loads on start!"
        );
        warm.send(b"hi");
        warm.read_until(Duration::from_millis(80), |_| false);
        warm.send(b"\r");
        let warm_status = warm.wait_exit(Duration::from_secs(15)).expect("warm exit");
        assert_eq!(warm_status.code(), Some(0));
        let debug_log = std::fs::read_to_string(warm.dir.join("debug.log")).unwrap_or_default();
        let first_at = debug_log.find("startup.firstFrame");
        let spawned_at = debug_log.find("startup.nodeSpawned");
        assert!(
            matches!((first_at, spawned_at), (Some(f), Some(s)) if f < s),
            "startup.firstFrame must precede startup.nodeSpawned: {debug_log}"
        );

        // 2. Explicit `OCTOCODE_LAZY_NODE=on-demand`: holds Node until a service action.
        let _ = std::fs::remove_file(dir.join("out.pid"));
        let _ = std::fs::remove_file(dir.join("out.frames"));
        let _ = std::fs::remove_file(dir.join("out"));
        let mut run = spawn_pty(Some(("OCTOCODE_LAZY_NODE", "on-demand")), "ondemand");
        run.wait_for_editor();
        run.read_until(Duration::from_millis(300), |_| false);
        assert!(
            !dir.join("out.pid").exists(),
            "Node host spawned before service under OCTOCODE_LAZY_NODE=on-demand!"
        );
        run.send(b"hello");
        let typed = run.read_until(Duration::from_secs(2), |bytes| contains(bytes, b"hello"));
        assert!(
            contains(&typed, b"hello"),
            "editor did not render typed text; typed={:?}",
            String::from_utf8_lossy(&typed),
        );
        run.read_until(Duration::from_millis(80), |_| false);
        assert!(
            !dir.join("out.pid").exists(),
            "Node host spawned on plain editor keystrokes before submit!"
        );
        run.send(b"\r");
        let status = run.wait_exit(Duration::from_secs(15)).unwrap_or_else(|| {
            panic!(
                "the launcher did not exit after submit; pid={:?} frames={:?} out={:?}",
                std::fs::read_to_string(dir.join("out.pid")),
                std::fs::read_to_string(dir.join("out.frames")),
                std::fs::read_to_string(dir.join("out")),
            )
        });
        assert_eq!(status.code(), Some(0));
        let submitted = std::fs::read_to_string(dir.join("out")).expect("host received submit");
        assert_eq!(submitted, "hello");
        let frames = std::fs::read_to_string(dir.join("out.frames")).unwrap_or_default();
        assert!(
            frames.starts_with("hello\n"),
            "hello must arrive first: {frames:?}"
        );
        assert!(
            frames.contains("submit\n"),
            "submit must follow hello: {frames:?}"
        );
    }

    #[test]
    fn a_hangup_ends_the_launcher_and_its_host() {
        let mut run = Run::start("hang", "hup");
        run.wait_drawn();
        let pid = run.host_pid();
        // SAFETY: SIGHUP to the launcher we started.
        unsafe { libc::kill(i32::try_from(run.child.id()).unwrap_or(0), libc::SIGHUP) };
        assert!(
            run.wait_exit(Duration::from_secs(30)).is_some(),
            "SIGHUP did not end the launcher"
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while alive(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!alive(pid));
    }
}
