//! A drag that starts with the click focusing the terminal keeps its motion in VS Code's terminal (xterm.js).
//!
//! xterm.js binds a press's drag listener on mousedown and drops it whenever the application writes a tracking mode
//! without drag (?1000h, or any ?1000/?1002/?1003 reset) while the button is held; the rest of that drag then reports
//! nothing. The click that focuses the terminal reports focus-in with its press, and the client re-asserts its modes on
//! focus-in. The test runs the real binary on a pseudo-terminal, plays that click as xterm.js sends it (focus-in and
//! press in one read, and in two), applies xterm.js's rule to the bytes the client writes, and counts the drag reports
//! xterm.js would still deliver. `OCTOCODE_TUI_DRAG_BIN` runs another build of the client (a before/after
//! comparison).
#![cfg(unix)]

#[cfg(test)]
mod pty {
    use std::io::{Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    const MOTIONS: usize = 40;

    /// Writes that make xterm.js drop a held press's drag listener.
    const DROPS_DRAG: [&[u8]; 4] = [
        b"\x1b[?1000h",
        b"\x1b[?1000l",
        b"\x1b[?1002l",
        b"\x1b[?1003l",
    ];

    struct Client {
        child: Child,
        master: std::fs::File,
    }

    impl Drop for Client {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    impl Client {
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
            let bin = std::env::var("OCTOCODE_TUI_DRAG_BIN")
                .unwrap_or_else(|_| env!("CARGO_BIN_EXE_octocode-tui").to_string());
            let child = Command::new(bin)
                .arg("--demo")
                .env("TERM", "xterm-256color")
                .env("TERM_PROGRAM", "vscode")
                .env_remove("TMUX")
                .env_remove("STY")
                .env_remove("ZELLIJ")
                .stdin(stdio(&slave))
                .stdout(stdio(&slave))
                .stderr(stdio(&slave))
                .spawn()
                .unwrap_or_else(|error| panic!("{error}"));
            Self {
                child,
                master: std::fs::File::from(master),
            }
        }

        fn send(&mut self, bytes: &[u8]) {
            self.master
                .write_all(bytes)
                .unwrap_or_else(|error| panic!("{error}"));
        }

        /// Everything the client writes within `window`.
        fn read_for(&mut self, window: Duration) -> Vec<u8> {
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
    }

    fn drops_drag(bytes: &[u8]) -> bool {
        DROPS_DRAG
            .iter()
            .any(|mode| bytes.windows(mode.len()).any(|window| window == *mode))
    }

    /// Plays one focusing click and drag; returns the drag reports xterm.js would deliver and the bytes drawn.
    fn focusing_drag(client: &mut Client, split: bool) -> (usize, usize) {
        client.send(b"\x1b[O");
        client.read_for(Duration::from_millis(300));
        if split {
            client.send(b"\x1b[I");
            client.read_for(Duration::from_millis(5));
            client.send(b"\x1b[<0;5;10M");
        } else {
            client.send(b"\x1b[I\x1b[<0;5;10M");
        }
        let mut listening = true;
        let mut delivered = 0;
        let mut drawn = 0;
        for step in 0..MOTIONS {
            let out = client.read_for(Duration::from_millis(12));
            drawn += out.len();
            listening &= !drops_drag(&out);
            if listening {
                let column = 6 + step;
                client.send(format!("\x1b[<32;{column};{}M", 10 + step / 20).as_bytes());
                delivered += 1;
            }
        }
        drawn += client.read_for(Duration::from_millis(100)).len();
        // Focus-out ends the gesture without a copy: the machine's clipboard stays as it was.
        client.send(b"\x1b[O");
        client.read_for(Duration::from_millis(200));
        (delivered, drawn)
    }

    #[test]
    fn a_drag_begun_by_the_focusing_click_keeps_its_motion() {
        let mut client = Client::start();
        assert!(
            !client.read_for(Duration::from_secs(3)).is_empty(),
            "the client drew nothing"
        );
        let mut kept = Vec::new();
        for split in [false, true, false, true] {
            let (delivered, drawn) = focusing_drag(&mut client, split);
            eprintln!(
                "focus-in {}: drag reports delivered {delivered}/{MOTIONS}, bytes drawn while dragging {drawn}",
                if split {
                    "before the press"
                } else {
                    "with the press"
                }
            );
            kept.push(delivered);
        }
        assert_eq!(kept, [MOTIONS; 4], "xterm.js would have dropped the drag");
    }

    /// A drag over the transcript shows its effect: the release answers with the copy's flash, whatever the terminal
    /// does with the bytes (no highlight and no flash was the user's report in VS Code).
    #[test]
    fn a_finished_drag_confirms_the_copy() {
        let mut client = Client::start();
        client.read_for(Duration::from_secs(3));
        client.send(b"\x1b[I");
        client.read_for(Duration::from_millis(200));
        // Bare movement first, as a real session sees it: hover tracking switches modes under the pointer.
        for step in 0..30 {
            client.send(format!("\x1b[<35;{};{}M", 3 + step, 4 + step % 6).as_bytes());
            client.read_for(Duration::from_millis(40));
        }
        client.send(b"\x1b[<0;3;6M");
        client.read_for(Duration::from_millis(50));
        let mut seen = Vec::new();
        for column in 4..60 {
            client.send(format!("\x1b[<32;{column};{}M", 6 + column / 20).as_bytes());
            seen.extend(client.read_for(Duration::from_millis(15)));
        }
        client.send(b"\x1b[<0;60;8m");
        seen.extend(client.read_for(Duration::from_millis(1500)));
        let text = String::from_utf8_lossy(&seen);
        assert!(
            text.contains("Copied")
                || text.contains("Copy failed")
                || text.contains("Clipboard failed"),
            "a finished drag said nothing: {} bytes drawn",
            seen.len()
        );
    }
}
