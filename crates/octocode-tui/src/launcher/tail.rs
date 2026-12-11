//! The last bytes a host wrote to a pipe. The terminal is the UI's while it runs, so the host's stdout and stderr are
//! read here and printed once the terminal is restored; only the end is kept, so a chatty host cannot grow memory.

use std::io::Read;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The most bytes kept per stream.
const KEEP: usize = 64 * 1024;
/// How long `finish` waits for a reader whose pipe a leftover process still holds.
const DRAIN_WAIT: Duration = Duration::from_millis(300);

#[derive(Default)]
struct State {
    bytes: Vec<u8>,
    done: bool,
}

pub struct Tail(Arc<(Mutex<State>, std::sync::Condvar)>);

impl Tail {
    pub fn spawn<R: Read + Send + 'static>(pipe: Option<R>) -> Self {
        let shared: Arc<(Mutex<State>, std::sync::Condvar)> = Arc::default();
        let writer = Arc::clone(&shared);
        let Some(mut pipe) = pipe else {
            writer
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .done = true;
            return Self(shared);
        };
        let spawned = std::thread::Builder::new()
            .name("host-output".into())
            .spawn(move || {
                let mut buffer = [0u8; 8192];
                loop {
                    let read = match pipe.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(read) => read,
                    };
                    let mut state = writer
                        .0
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    state.bytes.extend_from_slice(&buffer[..read]);
                    if state.bytes.len() > KEEP * 2 {
                        let cut = state.bytes.len() - KEEP;
                        state.bytes.drain(..cut);
                    }
                }
                let mut state = writer
                    .0
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                state.done = true;
                writer.1.notify_all();
            });
        if spawned.is_err() {
            shared
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .done = true;
        }
        Self(shared)
    }

    /// What was written, the last `KEEP` bytes at most, once the pipe closed (or `DRAIN_WAIT` passed).
    pub fn finish(&self) -> Vec<u8> {
        let (state, signal) = &*self.0;
        let guard = state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (guard, _) = signal
            .wait_timeout_while(guard, DRAIN_WAIT, |state| !state.done)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let start = guard.bytes.len().saturating_sub(KEEP);
        guard.bytes[start..].to_vec()
    }
}
