//! PTY idle-bytes and streaming-fps regression test.
//!
//! Spawns the real `octocode-tui` binary on a pseudo-terminal connected via `--ipc-fd 3`:
//! 1. Idle check: after initial startup draw settles, asserts 0 bytes are written to the PTY over
//!    idle windows (both focused and unfocused).
//! 2. Streaming FPS check: feeds a rapid burst of `message.delta` frames over IPC for ~1 second
//!    and counts synchronized-update frames (`CSI ?2026h`) written to the PTY, asserting the frame
//!    rate stays bounded (<= 45 fps, matching `STREAM_INTERVAL = 25ms`).
#![cfg(unix)]

#[cfg(test)]
mod pty_idle_and_fps {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::net::UnixStream;
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    const SYNC_BEGIN: &[u8] = b"\x1b[?2026h";

    struct Harness {
        child: Child,
        master: std::fs::File,
        ipc: UnixStream,
    }

    impl Drop for Harness {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    impl Harness {
        fn start() -> Self {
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

            let (host_ipc, client_ipc) = UnixStream::pair().expect("UnixStream::pair");
            let client_raw = client_ipc.as_raw_fd();

            let bin = env!("CARGO_BIN_EXE_octocode-tui");
            let mut cmd = Command::new(bin);
            cmd.args(["--ipc-fd", "3"])
                .env("TERM", "xterm-256color")
                .env("TERM_PROGRAM", "vscode")
                .env_remove("TMUX")
                .env_remove("STY")
                .env_remove("ZELLIJ")
                .stdin(stdio(&slave))
                .stdout(stdio(&slave))
                .stderr(stdio(&slave));
            // SAFETY: only async-signal-safe `dup2` and `fcntl` calls before `exec`.
            unsafe {
                cmd.pre_exec(move || {
                    if client_raw != 3 && libc::dup2(client_raw, 3) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    let flags = libc::fcntl(3, libc::F_GETFD);
                    if flags < 0 || libc::fcntl(3, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            let child = cmd
                .spawn()
                .unwrap_or_else(|error| panic!("spawn octocode-tui: {error}"));
            drop(client_ipc);
            drop(slave);
            host_ipc
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("set_read_timeout");
            Self {
                child,
                master: std::fs::File::from(master),
                ipc: host_ipc,
            }
        }

        fn send_pty(&mut self, bytes: &[u8]) {
            self.master
                .write_all(bytes)
                .unwrap_or_else(|error| panic!("pty write: {error}"));
        }

        fn send_ipc_line(&mut self, line: &str) {
            self.ipc
                .write_all(line.as_bytes())
                .and_then(|()| self.ipc.write_all(b"\n"))
                .and_then(|()| self.ipc.flush())
                .unwrap_or_else(|error| panic!("ipc write: {error}"));
        }

        /// Reads everything the client writes to the PTY within `window`.
        fn read_pty_for(&mut self, window: Duration) -> Vec<u8> {
            let deadline = Instant::now() + window;
            let mut out = Vec::new();
            let mut buffer = [0u8; 65536];
            while let Some(left) = deadline.checked_duration_since(Instant::now()) {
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
                    Ok(read) => out.extend_from_slice(&buffer[..read]),
                }
            }
            out
        }

        /// Drains PTY output until `quiet` elapses with no new bytes, bounded by `max_wait`.
        fn drain_until_quiet(&mut self, quiet: Duration, max_wait: Duration) -> Vec<u8> {
            let mut total = Vec::new();
            let start = Instant::now();
            while start.elapsed() < max_wait {
                let chunk = self.read_pty_for(quiet);
                if chunk.is_empty() {
                    break;
                }
                total.extend_from_slice(&chunk);
            }
            total
        }
    }

    fn count_frames(bytes: &[u8]) -> usize {
        bytes
            .windows(SYNC_BEGIN.len())
            .filter(|window| *window == SYNC_BEGIN)
            .count()
    }

    /// Starts the client, answers its probes and loads an idle two-message session; returns once it has drawn.
    fn boot_idle_session() -> Harness {
        let mut harness = Harness::start();

        // Answer the client's startup DECRQM 2026 + DA1 probe so synchronized output (`CSI ?2026h`) is active
        // and startup finishes immediately without waiting for the probe timeout.
        harness.send_pty(b"\x1b[?2026;2$y\x1b[?62;22c");

        // Wait for the client's initial `hello` frame over IPC.
        let mut reader = BufReader::new(harness.ipc.try_clone().expect("clone ipc"));
        let mut hello = String::new();
        reader.read_line(&mut hello).expect("read client hello");
        assert!(
            hello.contains("\"hello\""),
            "expected client hello frame, got {hello:?}"
        );

        // Send an idle session snapshot (no running animations).
        let cwd = std::env::current_dir()
            .map(|p| p.display().to_string())
            .unwrap_or_default();
        harness.send_ipc_line(&format!(
            r#"{{"type":"host.meta","protocol":2,"version":"0.1.0","cwd":"{cwd}","sessionId":"s1","sessionName":"pty-test","settings":{{"reducedMotion":false,"hover":true}},"startup":{{"reason":"startup","hasMessages":true}},"permissionMode":"workspace"}}"#
        ));
        harness.send_ipc_line(
            r#"{"type":"snapshot","protocolVersion":1,"cursor":{"sessionId":"s1","epoch":"e1","sequence":0},"at":0.0,"snapshot":{"sessionId":"s1","streaming":false,"steering":[],"followUp":[],"receipts":[],"capabilities":["prompt"],"messages":[{"id":"m1","role":"user","complete":true,"order":0,"timestamp":1.0,"text":"hello","content":[{"id":"b1","type":"text","text":"hello"}]},{"id":"m2","role":"assistant","complete":true,"order":1,"status":"completed","timestamp":2.0,"text":"world","content":[{"id":"b2","type":"text","text":"world"}]}],"tools":[],"activities":[],"phase":{"state":"idle"}}}"#,
        );

        let initial = harness.drain_until_quiet(Duration::from_millis(400), Duration::from_secs(4));
        assert!(
            !initial.is_empty(),
            "client drew nothing after initial snapshot"
        );
        harness
    }

    #[test]
    fn pty_idle_writes_zero_bytes_and_streaming_fps_stays_bounded() {
        let mut harness = boot_idle_session();

        // (a) Focused idle check: 0 bytes written over 1.5s.
        let idle_focused = harness.read_pty_for(Duration::from_millis(1500));
        assert_eq!(
            idle_focused.len(),
            0,
            "expected 0 PTY bytes while idle (focused), got {} bytes: {:?}",
            idle_focused.len(),
            String::from_utf8_lossy(&idle_focused)
        );

        // Unfocused idle check: send focus-out, let settle, then assert 0 bytes over 1.0s.
        harness.send_pty(b"\x1b[O");
        let _ = harness.drain_until_quiet(Duration::from_millis(250), Duration::from_secs(1));
        let idle_unfocused = harness.read_pty_for(Duration::from_secs(1));
        assert_eq!(
            idle_unfocused.len(),
            0,
            "expected 0 PTY bytes while idle (unfocused), got {} bytes",
            idle_unfocused.len()
        );

        // (b) Streaming FPS check: send rapid message.delta burst for ~1.0s and count CSI ?2026h frames.
        harness.send_pty(b"\x1b[I");
        let _ = harness.drain_until_quiet(Duration::from_millis(150), Duration::from_millis(500));

        harness.send_ipc_line(
            r#"{"type":"event","protocolVersion":1,"cursor":{"sessionId":"s1","epoch":"e1","sequence":1},"at":0.0,"event":{"type":"run.started","runId":"r1"}}"#,
        );
        harness.send_ipc_line(
            r#"{"type":"event","protocolVersion":1,"cursor":{"sessionId":"s1","epoch":"e1","sequence":2},"at":0.0,"event":{"type":"message.started","message":{"id":"m3","role":"assistant","text":"","complete":false,"order":2,"status":"streaming","content":[{"id":"c3","type":"text","text":""}]}}}"#,
        );
        let _ = harness.read_pty_for(Duration::from_millis(50));

        let burst_start = Instant::now();
        let burst_duration = Duration::from_secs(1);
        let mut seq = 3u64;
        let mut utf16_len = 0usize;
        let mut stream_bytes = Vec::new();
        while burst_start.elapsed() < burst_duration {
            let chunk = "tok ";
            harness.send_ipc_line(&format!(
                r#"{{"type":"event","protocolVersion":1,"cursor":{{"sessionId":"s1","epoch":"e1","sequence":{seq}}},"at":0.0,"event":{{"type":"message.delta","messageId":"m3","delta":"{chunk}","block":{{"index":0,"length":{utf16_len}}}}}}}"#
            ));
            seq += 1;
            utf16_len += chunk.len();
            stream_bytes.extend_from_slice(&harness.read_pty_for(Duration::from_millis(2)));
        }
        let elapsed = burst_start.elapsed();
        let frames = count_frames(&stream_bytes);
        let fps = frames as f64 / elapsed.as_secs_f64();
        let deltas_sent = seq - 3;
        eprintln!(
            "PTY idle focused: {} bytes, idle unfocused: {} bytes | streaming: {} deltas in {:.2}s -> {} frames ({:.1} fps, {} bytes)",
            idle_focused.len(),
            idle_unfocused.len(),
            deltas_sent,
            elapsed.as_secs_f64(),
            frames,
            fps,
            stream_bytes.len()
        );
        assert!(
            frames >= 5,
            "expected streaming to render frames, got only {frames} frames"
        );
        assert!(
            fps <= 45.0,
            "streaming frame rate exceeded 45 fps cap: {fps:.1} fps ({frames} frames in {elapsed:?})"
        );
    }

    /// While a run shows its spinner the client draws at the decoration rate: at most 12 frames a second focused
    /// (a spinner step and a clock turn each second), and at most 3 a second once the terminal loses focus.
    #[test]
    fn a_working_run_draws_at_the_decoration_rate_and_slows_when_unfocused() {
        let mut harness = boot_idle_session();
        harness.send_ipc_line(
            r#"{"type":"event","protocolVersion":1,"cursor":{"sessionId":"s1","epoch":"e1","sequence":1},"at":0.0,"event":{"type":"run.started","runId":"r1"}}"#,
        );
        let _ = harness.drain_until_quiet(Duration::from_millis(100), Duration::from_millis(600));

        let window = Duration::from_secs(3);
        let focused = count_frames(&harness.read_pty_for(window));
        let focused_fps = focused as f64 / window.as_secs_f64();
        assert!(
            focused >= 3,
            "a working run must animate, drew {focused} frames in {window:?}"
        );
        assert!(
            focused_fps <= 12.0,
            "focused working fps {focused_fps:.1} is over 12"
        );

        harness.send_pty(b"\x1b[O");
        let _ = harness.drain_until_quiet(Duration::from_millis(600), Duration::from_secs(2));
        let unfocused = count_frames(&harness.read_pty_for(window));
        let unfocused_fps = unfocused as f64 / window.as_secs_f64();
        assert!(
            unfocused_fps <= 3.0,
            "unfocused working fps {unfocused_fps:.1} is over 3 ({unfocused} frames in {window:?})"
        );
        assert!(
            unfocused < focused,
            "losing focus must slow the spinner: {unfocused} vs {focused} frames"
        );
    }
}
