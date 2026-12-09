//! The NDJSON transport to the host bridge: the socketpair end the bridge passes as `--ipc-fd 3` (`crates/octocode-tui/WIRE.md` 1).
//! Every line becomes an `Action::Host` or, when it does not decode, an `Action::DecodeFailed` (never dropped); EOF
//! becomes `Action::Disconnected`.

use anyhow::Result;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::mpsc;

use crate::protocol::{ClientFrame, decode_host_line, encode_client_frame};
use crate::store::Action;

/// Converts one host line to an action.
pub fn line_action(line: &str) -> Option<Action> {
    if line.trim().is_empty() {
        return None;
    }
    Some(match decode_host_line(line) {
        Ok(frame) => Action::Host(frame),
        Err(error) => Action::DecodeFailed(error),
    })
}

/// Parses the value of `--ipc-fd`.
pub fn parse_fd(value: &str) -> Result<i32> {
    value
        .parse::<i32>()
        .map_err(|_| anyhow::anyhow!("--ipc-fd expects a file descriptor number, not `{value}`"))
}

/// Adopts the inherited fd `fd` and starts the reader and writer tasks over it; one stream carries both directions.
/// The fd must be a Unix stream socket (Node's extra `pipe` stdio is a socketpair end) and not the terminal's stdin,
/// stdout or stderr. It gets `FD_CLOEXEC` before anything reads it, so `$EDITOR` and every other child the client
/// spawns never inherits the host's channel. Call it before anything spawns a process, inside the tokio runtime.
#[cfg(unix)]
pub fn connect_fd(fd: i32, actions: mpsc::Sender<Action>) -> Result<mpsc::Sender<ClientFrame>> {
    let stream = UnixStream::from_std(adopt_fd(fd)?)?;
    Ok(start(stream, actions))
}

#[cfg(not(unix))]
pub fn connect_fd(_fd: i32, _actions: mpsc::Sender<Action>) -> Result<mpsc::Sender<ClientFrame>> {
    anyhow::bail!("--ipc-fd needs a Unix system")
}

/// Checks `fd`, marks it close-on-exec and takes ownership of it.
#[cfg(unix)]
fn adopt_fd(fd: i32) -> Result<std::os::unix::net::UnixStream> {
    use std::io::Error;
    use std::os::fd::FromRawFd;

    if (0..=2).contains(&fd) {
        anyhow::bail!("--ipc-fd {fd} is the terminal's; the host passes its channel as fd 3");
    }
    // SAFETY: `stat` is a plain C struct for which all-zero bytes are a valid value; `fstat` only writes into it.
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: `fstat` reads no memory of ours and writes only `stat`; an fd that is not open returns -1.
    if unsafe { libc::fstat(fd, &mut stat) } != 0 {
        anyhow::bail!("--ipc-fd {fd}: {}", Error::last_os_error());
    }
    if stat.st_mode & libc::S_IFMT != libc::S_IFSOCK {
        anyhow::bail!("--ipc-fd {fd} is not a socket");
    }
    let mut kind: libc::c_int = 0;
    let mut length = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
    // SAFETY: `kind` and `length` are valid for writes and `length` holds the size of `kind`.
    let read = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_TYPE,
            (&raw mut kind).cast(),
            &mut length,
        )
    };
    if read != 0 {
        anyhow::bail!("--ipc-fd {fd}: {}", Error::last_os_error());
    }
    if kind != libc::SOCK_STREAM {
        anyhow::bail!("--ipc-fd {fd} is not a stream socket");
    }
    // SAFETY: `sockaddr_storage` is a plain C struct for which all-zero bytes are a valid value.
    let mut address: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
    let mut length = std::mem::size_of::<libc::sockaddr_storage>() as libc::socklen_t;
    // SAFETY: `address` is valid for `length` bytes of writes; `getsockname` writes at most that many.
    if unsafe { libc::getsockname(fd, (&raw mut address).cast(), &mut length) } != 0 {
        anyhow::bail!("--ipc-fd {fd}: {}", Error::last_os_error());
    }
    if libc::c_int::from(address.ss_family) != libc::AF_UNIX {
        anyhow::bail!("--ipc-fd {fd} is not a Unix socket");
    }
    // SAFETY: `fcntl` with `F_GETFD` reads the descriptor flags of an fd we just checked is open.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    // SAFETY: `fcntl` with `F_SETFD` only changes the descriptor flags of the same fd.
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
        anyhow::bail!("--ipc-fd {fd}: {}", Error::last_os_error());
    }
    // SAFETY: the host passed this fd to this process alone and nothing else here owns it; the stream closes it.
    let stream = unsafe { std::os::unix::net::UnixStream::from_raw_fd(fd) };
    stream.set_nonblocking(true)?;
    Ok(stream)
}

/// Starts the reader and writer tasks over `stream`. Returns the bounded frame sender.
fn start(stream: UnixStream, actions: mpsc::Sender<Action>) -> mpsc::Sender<ClientFrame> {
    let (read_half, mut write_half) = stream.into_split();
    let (frames_tx, mut frames_rx) = mpsc::channel::<ClientFrame>(1024);

    let reader_actions = actions.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(read_half).lines();
        let reason = loop {
            match lines.next_line().await {
                Ok(Some(line)) => {
                    if let Some(action) = line_action(&line)
                        && reader_actions.send(action).await.is_err()
                    {
                        return;
                    }
                }
                Ok(None) => break "the host closed the connection".to_string(),
                Err(error) => break error.to_string(),
            }
        };
        let _ = reader_actions.send(Action::Disconnected { reason }).await;
    });

    tokio::spawn(async move {
        while let Some(frame) = frames_rx.recv().await {
            let line = match encode_client_frame(&frame) {
                Ok(line) => line,
                Err(error) => {
                    let _ = actions
                        .send(Action::Notice {
                            level: crate::store::NoticeLevel::Error,
                            text: format!("Could not encode a frame for the host: {error}"),
                        })
                        .await;
                    continue;
                }
            };
            if write_half.write_all(line.as_bytes()).await.is_err()
                || write_half.flush().await.is_err()
            {
                break;
            }
        }
        // The sender is gone (the client is quitting) or the host stopped reading: close our side cleanly.
        let _ = write_half.shutdown().await;
    });

    frames_tx
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use std::os::fd::{AsRawFd, IntoRawFd};
    use std::time::Duration;

    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    use super::*;
    use crate::protocol::HostFrame;

    fn descriptor_flags(fd: i32) -> i32 {
        // SAFETY: `F_GETFD` only reads the flags of `fd`.
        unsafe { libc::fcntl(fd, libc::F_GETFD) }
    }

    /// The end the host passes: inheritable, as Node leaves the child's fd 3 (std opens it close-on-exec).
    fn inherited_end() -> (std::os::unix::net::UnixStream, i32) {
        let (host, client) = std::os::unix::net::UnixStream::pair().unwrap();
        let fd = client.into_raw_fd();
        // SAFETY: `F_SETFD` only changes the flags of `fd`, which this test owns.
        unsafe { libc::fcntl(fd, libc::F_SETFD, descriptor_flags(fd) & !libc::FD_CLOEXEC) };
        assert_eq!(descriptor_flags(fd) & libc::FD_CLOEXEC, 0);
        (host, fd)
    }

    fn child_sees(fd: i32) -> String {
        let probe = format!("[ -e /dev/fd/{fd} ] && echo open || echo closed");
        let output = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(&probe)
            .output()
            .unwrap();
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    #[tokio::test]
    async fn the_inherited_socket_carries_frames_both_ways() {
        let (host, fd) = inherited_end();
        let (actions_tx, mut actions_rx) = mpsc::channel(64);
        let frames = connect_fd(fd, actions_tx).unwrap();
        assert_ne!(descriptor_flags(fd) & libc::FD_CLOEXEC, 0);

        host.set_nonblocking(true).unwrap();
        let host = UnixStream::from_std(host).unwrap();
        let (read, mut write) = host.into_split();
        let mut lines = BufReader::new(read).lines();

        frames
            .send(ClientFrame::Resync {
                reason: "test".to_string(),
            })
            .await
            .unwrap();
        let line = lines.next_line().await.unwrap().unwrap();
        assert_eq!(line, r#"{"type":"resync","reason":"test"}"#);

        write
            .write_all(b"\n{\"type\":\"ui.dismiss\",\"id\":\"u1\"}\nnot json\n")
            .await
            .unwrap();
        let first = actions_rx.recv().await.unwrap();
        assert!(matches!(first, Action::Host(HostFrame::UiDismiss(frame)) if frame.id == "u1"));
        assert!(matches!(
            actions_rx.recv().await.unwrap(),
            Action::DecodeFailed(_)
        ));

        // The host closing its end is reported, not swallowed.
        drop(write);
        drop(lines);
        let closed = tokio::time::timeout(Duration::from_secs(5), actions_rx.recv())
            .await
            .unwrap();
        assert!(matches!(closed, Some(Action::Disconnected { .. })));
    }

    #[test]
    fn refuses_the_terminal_a_pipe_and_a_closed_fd() {
        for fd in 0..=2 {
            assert!(adopt_fd(fd).is_err());
        }
        let (reader, writer) = std::io::pipe().unwrap();
        let error = adopt_fd(reader.as_raw_fd()).unwrap_err().to_string();
        assert!(error.contains("not a socket"), "{error}");
        drop(writer);
        // A datagram pair has no line framing.
        let (datagram, _other) = std::os::unix::net::UnixDatagram::pair().unwrap();
        let error = adopt_fd(datagram.as_raw_fd()).unwrap_err().to_string();
        assert!(error.contains("not a stream socket"), "{error}");
        // An fd number nothing has open.
        assert!(adopt_fd(1 << 30).is_err());
        assert!(parse_fd("three").is_err());
        assert_eq!(parse_fd("3").unwrap(), 3);
    }

    #[test]
    fn a_spawned_child_never_inherits_the_channel() {
        let (_host, fd) = inherited_end();
        assert_eq!(child_sees(fd), "open");
        let stream = adopt_fd(fd).unwrap();
        // The descriptor stays open here; a child (as `$EDITOR` would be) finds it closed.
        assert_eq!(child_sees(fd), "closed");
        assert_eq!(stream.as_raw_fd(), fd);
    }

    #[tokio::test]
    async fn bounded_action_channel_applies_backpressure_under_host_flood() {
        let (host, fd) = inherited_end();
        let (actions_tx, mut actions_rx) = mpsc::channel(4);
        let _frames = connect_fd(fd, actions_tx).unwrap();
        let mut host = UnixStream::from_std({
            host.set_nonblocking(true).unwrap();
            host
        })
        .unwrap();
        // Send 32 frames while the receiver is paused; queue length must never exceed capacity (4).
        let line = "{\"type\":\"response\",\"id\":\"flood\",\"ok\":true,\"data\":{}}\n";
        for _ in 0..32 {
            host.write_all(line.as_bytes()).await.unwrap();
        }
        host.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            actions_rx.len() <= 4,
            "bounded channel exceeded capacity: {}",
            actions_rx.len()
        );
        // Draining receives all 32 frames cleanly once the consumer resumes.
        let mut count = 0;
        while count < 32 {
            let action = tokio::time::timeout(Duration::from_secs(2), actions_rx.recv())
                .await
                .expect("timed out draining flooded frames")
                .expect("channel closed early");
            assert!(matches!(action, Action::Host(HostFrame::Response(_))));
            count += 1;
        }
        assert_eq!(count, 32);
    }
}
