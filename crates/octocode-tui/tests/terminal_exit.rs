//! The client ends when its terminal goes away or a signal asks it to, even when nothing reads its output: an
//! orphaned `octocode-tui --demo` whose tmux server died once spun at full CPU for an hour and ignored SIGTERM.
//! Each test runs the real binary on a pseudo-terminal it owns and kills it with SIGKILL if it outlives the test.
#![cfg(unix)]

#[cfg(test)]
mod pty {

    use std::io::Read;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::process::{Child, Command, Stdio};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    /// One test at a time: a pty made while another test spawns its client would leak into that client.
    static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// A pseudo-terminal pair: (master, slave), both close-on-exec, so no child holds the master open.
    fn pty() -> (OwnedFd, OwnedFd) {
        let mut master = 0;
        let mut slave = 0;
        let mut size = libc::winsize {
            ws_row: 24,
            ws_col: 80,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: `openpty` writes two descriptors into the given ints; name and termios may be null, `size` is valid.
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
        unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) }
    }

    /// Starts `octocode-tui --demo` with the pty's slave as stdin, stdout and stderr (not its controlling terminal, so
    /// closing the master sends no SIGHUP: the client must notice the end of input itself).
    fn demo(slave: &OwnedFd) -> Child {
        let stdio =
            |fd: &OwnedFd| Stdio::from(fd.try_clone().unwrap_or_else(|error| panic!("{error}")));
        Command::new(env!("CARGO_BIN_EXE_octocode-tui"))
            .arg("--demo")
            .env("TERM", "xterm-256color")
            .env_remove("TMUX")
            .env_remove("STY")
            .env_remove("ZELLIJ")
            .stdin(stdio(slave))
            .stdout(stdio(slave))
            .stderr(stdio(slave))
            .spawn()
            .unwrap_or_else(|error| panic!("{error}"))
    }

    /// Reads the master in the background (the client's output) and counts the bytes, until `stop` is set; the thread then
    /// closes its copy of the master.
    fn drain(
        master: &OwnedFd,
        stop: &Arc<AtomicBool>,
    ) -> (Arc<AtomicUsize>, std::thread::JoinHandle<()>) {
        let read = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&read);
        let stop = Arc::clone(stop);
        let mut file =
            std::fs::File::from(master.try_clone().unwrap_or_else(|error| panic!("{error}")));
        let thread = std::thread::spawn(move || {
            let mut buffer = [0u8; 4096];
            while !stop.load(Ordering::Relaxed) {
                let mut poll = libc::pollfd {
                    fd: file.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                // SAFETY: one valid pollfd for the duration of the call.
                if unsafe { libc::poll(&mut poll, 1, 20) } <= 0 {
                    continue;
                }
                match file.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        count.fetch_add(read, Ordering::Relaxed);
                    }
                }
            }
        });
        (read, thread)
    }

    /// Waits up to `limit` for `child` to exit; kills it (SIGKILL) and fails when it does not.
    fn exits_within(child: &mut Child, limit: Duration) -> std::process::ExitStatus {
        let deadline = Instant::now() + limit;
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                return status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("the client did not exit within {limit:?}");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn wait_for_output(read: &AtomicUsize) {
        let deadline = Instant::now() + Duration::from_secs(20);
        // Mode entry + OSC colour queries write ~224 bytes before the probe times out and the first demo frame (~2.7 KB)
        // draws; wait for the rendered frame and a quiet settle window before sampling idle bytes.
        while read.load(Ordering::Relaxed) < 1_000 {
            assert!(Instant::now() < deadline, "the client drew nothing");
            std::thread::sleep(Duration::from_millis(20));
        }
        let mut last = read.load(Ordering::Relaxed);
        loop {
            std::thread::sleep(Duration::from_millis(150));
            let now = read.load(Ordering::Relaxed);
            if now == last {
                break;
            }
            assert!(Instant::now() < deadline, "the client did not settle");
            last = now;
        }
    }

    #[test]
    fn the_client_exits_when_its_terminal_goes_away() {
        let _serial = SERIAL
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (master, slave) = pty();
        let mut child = demo(&slave);
        drop(slave);
        let stop = Arc::new(AtomicBool::new(false));
        let (read, reader) = drain(&master, &stop);
        wait_for_output(&read);
        assert!(child.try_wait().ok().flatten().is_none(), "still running");
        // The terminal goes away (a tmux server dies): end of input on the client's stdin, errors on its stdout.
        stop.store(true, Ordering::Relaxed);
        let _ = reader.join();
        drop(master);
        let status = exits_within(&mut child, Duration::from_secs(5));
        assert_eq!(
            status.code(),
            Some(129),
            "the terminal went away: {status:?}"
        );
    }

    /// A stop from outside (`kill -STOP`, a debugger) and the continue after it: the shell may have drawn on the screen
    /// and reset the line discipline meanwhile, so the client re-enters its modes and repaints in full.
    #[test]
    fn an_outside_stop_and_continue_repaints_the_screen() {
        let _serial = SERIAL
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (master, slave) = pty();
        let mut child = demo(&slave);
        drop(slave);
        let stop = Arc::new(AtomicBool::new(false));
        let (read, reader) = drain(&master, &stop);
        wait_for_output(&read);
        let idle = read.load(Ordering::Relaxed);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(read.load(Ordering::Relaxed), idle, "the demo idles");
        let pid = i32::try_from(child.id()).unwrap_or_else(|error| panic!("{error}"));
        // SAFETY: `kill` with the child's pid and a valid signal has no memory-safety preconditions.
        assert_eq!(unsafe { libc::kill(pid, libc::SIGSTOP) }, 0);
        std::thread::sleep(Duration::from_millis(100));
        // SAFETY: as above.
        assert_eq!(unsafe { libc::kill(pid, libc::SIGCONT) }, 0);
        let deadline = Instant::now() + Duration::from_secs(5);
        while read.load(Ordering::Relaxed) < idle + 200 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let repainted = read.load(Ordering::Relaxed) - idle;
        let _ = child.kill();
        let _ = child.wait();
        stop.store(true, Ordering::Relaxed);
        let _ = reader.join();
        assert!(
            repainted >= 200,
            "only {repainted} bytes after the continue"
        );
    }

    #[test]
    fn sigterm_ends_the_client_even_when_its_output_is_stuck() {
        let _serial = SERIAL
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (master, slave) = pty();
        let mut child = demo(&slave);
        drop(slave);
        let stop = Arc::new(AtomicBool::new(false));
        let (read, reader) = drain(&master, &stop);
        wait_for_output(&read);
        // Stop reading: the terminal's buffer fills and every later write blocks (a paused pane, a stalled link). The
        // master stays open, so input never ends. Typed keys keep the client drawing into the full buffer.
        stop.store(true, Ordering::Relaxed);
        let _ = reader.join();
        for _ in 0..200 {
            // SAFETY: writing a valid one-byte buffer to the open master.
            unsafe { libc::write(master.as_raw_fd(), b"x".as_ptr().cast(), 1) };
        }
        std::thread::sleep(Duration::from_millis(300));
        let pid = i32::try_from(child.id()).unwrap_or_else(|error| panic!("{error}"));
        // SAFETY: `kill` with the child's pid and a valid signal has no memory-safety preconditions.
        assert_eq!(unsafe { libc::kill(pid, libc::SIGTERM) }, 0);
        // The exit backstop gives it 3 s; well inside this limit it is gone, with SIGTERM's code.
        let status = exits_within(&mut child, Duration::from_secs(8));
        assert_eq!(status.code(), Some(143), "{status:?}");
        drop(master);
    }
}
