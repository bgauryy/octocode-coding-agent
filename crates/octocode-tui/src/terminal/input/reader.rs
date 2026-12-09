//! The terminal reader: one thread waits on the terminal and a control pipe, reads what the terminal sent and passes
//! the bytes on. End of input or a read error is reported once, and the thread ends: it never reads a dead terminal
//! again (crossterm 0.29 retries a read that returned 0 or failed forever, at full CPU, which left orphaned clients
//! spinning after their terminal closed).
//!
//! `pause` returns once the thread has stopped reading, so a program the terminal is handed
//! to (`$EDITOR`, a shell after Ctrl+Z) gets every key; `resume` starts reading again. The wait is `select`, which
//! macOS supports for `/dev/tty` (its `poll` reports POLLNVAL there), with `poll` for descriptors past `FD_SETSIZE`.

use std::io;
use std::sync::mpsc as std_mpsc;
use std::time::Duration;

use tokio::sync::mpsc;

/// What the reader reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReaderEvent {
    /// Bytes the terminal sent.
    Bytes(Vec<u8>),
    /// The terminal is gone: end of input, or why reading failed.
    Closed(String),
}

/// How long `pause` and `resume` wait for the thread to acknowledge.
const ACK_TIMEOUT: Duration = Duration::from_millis(500);

/// The reader thread's handle; dropping it ends the thread.
#[derive(Debug)]
pub struct Reader {
    #[cfg(unix)]
    control: std::os::fd::OwnedFd,
    acks: std_mpsc::Receiver<()>,
}

#[cfg(unix)]
mod sys {
    use std::io;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};

    /// A pipe: (read end, write end), both close-on-exec.
    pub fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
        let mut fds = [0; 2];
        // SAFETY: `fds` has room for the two descriptors `pipe` writes.
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `pipe` returned two new descriptors that nothing else owns.
        let (read, write) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
        for fd in [&read, &write] {
            // SAFETY: `fcntl` on a descriptor this function owns.
            unsafe {
                libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC);
            }
        }
        Ok((read, write))
    }

    /// Reads into `buffer`: the count, 0 at end of input.
    pub fn read(fd: RawFd, buffer: &mut [u8]) -> io::Result<usize> {
        // SAFETY: `buffer` is valid for writes of its length for the duration of the call.
        let count = unsafe { libc::read(fd, buffer.as_mut_ptr().cast(), buffer.len()) };
        usize::try_from(count).map_err(|_| io::Error::last_os_error())
    }

    pub fn write(fd: RawFd, bytes: &[u8]) -> io::Result<usize> {
        // SAFETY: `bytes` is valid for reads of its length for the duration of the call.
        let count = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
        usize::try_from(count).map_err(|_| io::Error::last_os_error())
    }

    /// Waits until `control` or (when given) `input` can be read, or reports end or error there; which of them.
    pub fn wait(control: RawFd, input: Option<RawFd>) -> io::Result<(bool, bool)> {
        let limit = libc::FD_SETSIZE as RawFd;
        if control < limit && input.is_none_or(|fd| fd < limit) {
            // SAFETY: a zeroed `fd_set` is a valid empty set, both descriptors are below FD_SETSIZE, and `select`
            // gets a valid set pointer and null for the sets and timeout it does not use.
            unsafe {
                let mut set: libc::fd_set = std::mem::zeroed();
                libc::FD_ZERO(&mut set);
                libc::FD_SET(control, &mut set);
                let mut top = control;
                if let Some(fd) = input {
                    libc::FD_SET(fd, &mut set);
                    top = top.max(fd);
                }
                let ready = libc::select(
                    top + 1,
                    &mut set,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                );
                if ready < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok((
                    libc::FD_ISSET(control, &set),
                    input.is_some_and(|fd| libc::FD_ISSET(fd, &set)),
                ))
            }
        } else {
            let mut fds = vec![libc::pollfd {
                fd: control,
                events: libc::POLLIN,
                revents: 0,
            }];
            if let Some(fd) = input {
                fds.push(libc::pollfd {
                    fd,
                    events: libc::POLLIN,
                    revents: 0,
                });
            }
            let count = libc::nfds_t::try_from(fds.len()).unwrap_or(1);
            // SAFETY: `fds` holds `count` valid `pollfd`s for the duration of the call.
            if unsafe { libc::poll(fds.as_mut_ptr(), count, -1) } < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok((
                fds[0].revents != 0,
                fds.get(1).is_some_and(|fd| fd.revents != 0),
            ))
        }
    }

    pub fn is_tty(fd: RawFd) -> bool {
        // SAFETY: `isatty` reads no memory.
        unsafe { libc::isatty(fd) == 1 }
    }

    /// Waits up to `timeout_ms` for `fd` to become readable.
    pub fn poll_readable(fd: RawFd, timeout_ms: i32) -> bool {
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one valid pollfd for the duration of the call.
        unsafe { libc::poll(&mut pfd, 1, timeout_ms) > 0 && pfd.revents != 0 }
    }

    /// The terminal to read: stdin when it is one, else the controlling terminal.
    pub fn open_terminal() -> io::Result<(RawFd, Option<OwnedFd>)> {
        let stdin = io::stdin().as_raw_fd();
        if is_tty(stdin) {
            return Ok((stdin, None));
        }
        let file = std::fs::OpenOptions::new().read(true).open("/dev/tty")?;
        let fd = OwnedFd::from(file);
        Ok((fd.as_raw_fd(), Some(fd)))
    }
}

/// Control bytes.
const PAUSE: u8 = b'p';
const RESUME: u8 = b'r';

#[cfg(unix)]
fn handle_control(
    control: std::os::fd::RawFd,
    paused: &mut bool,
    acks: &std_mpsc::Sender<()>,
) -> bool {
    let mut commands = [0u8; 16];
    match sys::read(control, &mut commands) {
        // The handle was dropped.
        Ok(0) => false,
        Ok(count) => {
            for command in &commands[..count] {
                match *command {
                    PAUSE => *paused = true,
                    RESUME => *paused = false,
                    _ => {}
                }
                let _ = acks.send(());
            }
            true
        }
        Err(error) if error.kind() == io::ErrorKind::Interrupted => true,
        Err(_) => false,
    }
}

#[cfg(unix)]
fn run(
    input: std::os::fd::RawFd,
    _owned: Option<std::os::fd::OwnedFd>,
    control: std::os::fd::OwnedFd,
    acks: std_mpsc::Sender<()>,
    events: mpsc::Sender<ReaderEvent>,
) {
    use std::os::fd::AsRawFd;
    let control = control.as_raw_fd();
    let mut paused = false;
    let mut buffer = vec![0u8; 4096];
    let closed = |why: String| {
        let _ = events.blocking_send(ReaderEvent::Closed(why));
    };
    loop {
        let (control_ready, input_ready) = match sys::wait(control, (!paused).then_some(input)) {
            Ok(ready) => ready,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return closed(format!("waiting for input failed: {error}")),
        };
        if control_ready {
            if !handle_control(control, &mut paused, &acks) {
                return;
            }
            // A pause wins over input that arrived with it.
            continue;
        }
        if !input_ready || paused {
            continue;
        }
        match sys::read(input, &mut buffer) {
            Ok(0) => return closed("the terminal closed its input".to_string()),
            Ok(count) => {
                let mut event = ReaderEvent::Bytes(buffer[..count].to_vec());
                loop {
                    match events.try_send(event) {
                        Ok(()) => break,
                        Err(mpsc::error::TrySendError::Closed(_)) => return,
                        Err(mpsc::error::TrySendError::Full(unsent)) => {
                            event = unsent;
                            // Backpressure without blocking control commands (`pause` / drop).
                            if sys::poll_readable(control, 5)
                                && !handle_control(control, &mut paused, &acks)
                            {
                                return;
                            }
                        }
                    }
                }
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
                ) => {}
            Err(error) => return closed(format!("reading the terminal failed: {error}")),
        }
    }
}

impl Reader {
    /// Starts reading the terminal (stdin, or `/dev/tty` when stdin is not one). Fails when there is no terminal.
    pub fn spawn(events: mpsc::Sender<ReaderEvent>) -> io::Result<Self> {
        #[cfg(unix)]
        {
            let (input, owned) = sys::open_terminal()?;
            Self::spawn_on(input, owned, events)
        }
        #[cfg(not(unix))]
        {
            let _ = events;
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "the Rust terminal UI reads the terminal on Unix only",
            ))
        }
    }

    /// Starts reading `input`, which stays open while `owned` (when given) lives in the thread.
    #[cfg(unix)]
    pub fn spawn_on(
        input: std::os::fd::RawFd,
        owned: Option<std::os::fd::OwnedFd>,
        events: mpsc::Sender<ReaderEvent>,
    ) -> io::Result<Self> {
        let (control_read, control_write) = sys::pipe()?;
        let (ack_tx, acks) = std_mpsc::channel();
        std::thread::Builder::new()
            .name("terminal-input".to_string())
            .spawn(move || run(input, owned, control_read, ack_tx, events))?;
        Ok(Self {
            control: control_write,
            acks,
        })
    }

    fn command(&self, command: u8) {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            // Stale acknowledgements from an earlier timeout.
            while self.acks.try_recv().is_ok() {}
            if sys::write(self.control.as_raw_fd(), &[command]).is_ok() {
                let _ = self.acks.recv_timeout(ACK_TIMEOUT);
            }
        }
        #[cfg(not(unix))]
        let _ = command;
    }

    /// Stops reading; returns once the thread will read no more (or after `ACK_TIMEOUT` when it ended).
    pub fn pause(&self) {
        self.command(PAUSE);
    }

    /// Reads again after `pause`.
    pub fn resume(&self) {
        self.command(RESUME);
    }
}

/// Whether `fd` is a terminal.
#[cfg(unix)]
pub fn is_terminal(fd: std::os::fd::RawFd) -> bool {
    sys::is_tty(fd)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::fd::AsRawFd;
    use std::time::Instant;

    fn next(rx: &mut mpsc::Receiver<ReaderEvent>) -> Option<ReaderEvent> {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            match rx.try_recv() {
                Ok(event) => return Some(event),
                Err(mpsc::error::TryRecvError::Empty) => {
                    std::thread::sleep(Duration::from_millis(2));
                }
                Err(mpsc::error::TryRecvError::Disconnected) => return None,
            }
        }
        None
    }

    #[test]
    fn input_is_passed_on_and_end_of_input_is_reported_once() {
        let (read, write) = sys::pipe().unwrap_or_else(|error| panic!("{error}"));
        let (tx, mut rx) = mpsc::channel(64);
        let reader = Reader::spawn_on(read.as_raw_fd(), Some(read), tx)
            .unwrap_or_else(|error| panic!("{error}"));
        assert!(sys::write(write.as_raw_fd(), b"ab").is_ok());
        assert_eq!(next(&mut rx), Some(ReaderEvent::Bytes(b"ab".to_vec())));
        // The writer goes away: the terminal is gone. One report, then the thread ends (the channel closes).
        drop(write);
        assert!(matches!(next(&mut rx), Some(ReaderEvent::Closed(_))));
        assert_eq!(
            next(&mut rx),
            None,
            "nothing after the end, and no spinning"
        );
        drop(reader);
    }

    #[test]
    fn a_paused_reader_leaves_input_for_another_program() {
        let (read, write) = sys::pipe().unwrap_or_else(|error| panic!("{error}"));
        let input = read.as_raw_fd();
        let (tx, mut rx) = mpsc::channel(64);
        let reader =
            Reader::spawn_on(input, Some(read), tx).unwrap_or_else(|error| panic!("{error}"));
        reader.pause();
        assert!(sys::write(write.as_raw_fd(), b"x").is_ok());
        std::thread::sleep(Duration::from_millis(50));
        assert!(rx.try_recv().is_err(), "a paused reader reads nothing");
        // The other program reads it.
        let mut buffer = [0u8; 4];
        assert_eq!(sys::read(input, &mut buffer).ok(), Some(1));
        reader.resume();
        assert!(sys::write(write.as_raw_fd(), b"y").is_ok());
        assert_eq!(next(&mut rx), Some(ReaderEvent::Bytes(b"y".to_vec())));
    }

    #[test]
    fn bounded_input_applies_backpressure_without_deadlocking_pause() {
        let (read, write) = sys::pipe().unwrap_or_else(|error| panic!("{error}"));
        let (tx, mut rx) = mpsc::channel(2);
        let reader = Reader::spawn_on(read.as_raw_fd(), Some(read), tx)
            .unwrap_or_else(|error| panic!("{error}"));
        // Fill the bounded queue (capacity 2) plus one in-flight read waiting on backpressure.
        for byte in [b"1", b"2", b"3"] {
            assert!(sys::write(write.as_raw_fd(), byte).is_ok());
            std::thread::sleep(Duration::from_millis(10));
        }
        // `pause` must complete promptly even while the bounded channel is full.
        let started = Instant::now();
        reader.pause();
        assert!(
            started.elapsed() < Duration::from_millis(250),
            "pause blocked while input channel was full: {:?}",
            started.elapsed()
        );
        // Drain what arrived and resume.
        let mut received = Vec::new();
        while let Ok(ReaderEvent::Bytes(bytes)) = rx.try_recv() {
            received.extend(bytes);
        }
        assert!(
            received.len() >= 2,
            "expected buffered bytes, got {received:?}"
        );
        reader.resume();
        drop(write);
        drop(reader);
    }
}
