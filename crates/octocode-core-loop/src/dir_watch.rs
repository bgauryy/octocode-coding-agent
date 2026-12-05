//! Native directory watching for change notices, filtered and settled in Rust.
//!
//! One `DirWatcher` per session root owns a `notify` watcher and a thread. The thread feeds every raw event to a
//! `WatchFilter` and hands the sink only what passes, once per path after it settles, so a build in a watched tree never
//! reaches the host. The watcher is created, changed and dropped on that thread: closing one can block on macOS.

use crate::watch_filter::{Passed, RawEvent, WatchFilter};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Receives the events that passed the filter.
pub type Sink = Arc<dyn Fn(Vec<Passed>) + Send + Sync>;

enum Command {
    Event(Event),
    Watch(PathBuf, bool, Sender<Result<(), String>>),
    Unwatch(PathBuf),
    Held(Vec<PathBuf>),
    Stop,
}

pub struct DirWatcher {
    commands: Sender<Command>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

impl DirWatcher {
    /// Starts the thread; `Err` when the platform watcher cannot be created.
    ///
    /// # Errors
    /// The native watcher or its thread could not start.
    pub fn start(root: PathBuf, settle_ms: u64, sink: Sink) -> Result<Self, String> {
        let (commands, inbox) = mpsc::channel::<Command>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        let feed = commands.clone();
        let thread = std::thread::Builder::new()
            .name("octocode-dir-watch".to_owned())
            .spawn(move || {
                let mut watcher: RecommendedWatcher =
                    match notify::recommended_watcher(move |event: notify::Result<Event>| {
                        if let Ok(event) = event {
                            let _ = feed.send(Command::Event(event));
                        }
                    }) {
                        Ok(watcher) => {
                            let _ = ready_tx.send(Ok(()));
                            watcher
                        }
                        Err(error) => {
                            let _ = ready_tx.send(Err(error.to_string()));
                            return;
                        }
                    };
                let mut filter = WatchFilter::new(&root, settle_ms);
                loop {
                    let wait = filter
                        .next_due()
                        .map(|due| Duration::from_millis(due.saturating_sub(now_ms()).max(1)));
                    let command = match wait {
                        Some(wait) => inbox.recv_timeout(wait),
                        None => inbox.recv().map_err(|_| RecvTimeoutError::Disconnected),
                    };
                    match command {
                        Ok(Command::Event(event)) => {
                            if matches!(event.kind, EventKind::Access(_)) {
                                continue;
                            }
                            let at_ms = now_ms();
                            for path in event.paths {
                                // The kind says what was seen then, the stat what is left now: a create already gone
                                // again is both, which tells a short-lived temp file from an edit.
                                let exists = path.exists();
                                if matches!(event.kind, EventKind::Create(_)) && !exists {
                                    filter.push(RawEvent {
                                        path: path.clone(),
                                        exists: true,
                                        at_ms,
                                    });
                                }
                                filter.push(RawEvent {
                                    path,
                                    exists,
                                    at_ms,
                                });
                            }
                        }
                        Ok(Command::Watch(dir, recursive, reply)) => {
                            let mode = if recursive {
                                RecursiveMode::Recursive
                            } else {
                                RecursiveMode::NonRecursive
                            };
                            let _ =
                                reply.send(watcher.watch(&dir, mode).map_err(|e| e.to_string()));
                        }
                        Ok(Command::Unwatch(dir)) => {
                            let _ = watcher.unwatch(&dir);
                        }
                        Ok(Command::Held(held)) => filter.set_held(held),
                        Ok(Command::Stop) | Err(RecvTimeoutError::Disconnected) => break,
                        Err(RecvTimeoutError::Timeout) => {}
                    }
                    let ready = filter.drain(now_ms());
                    if !ready.is_empty() {
                        sink(ready);
                    }
                }
                drop(watcher);
            })
            .map_err(|error| error.to_string())?;
        ready_rx
            .recv()
            .map_err(|error| error.to_string())
            .and_then(|started| started)?;
        Ok(Self {
            commands,
            thread: Mutex::new(Some(thread)),
        })
    }

    /// Watches `dir` (its entries, or every depth with `recursive`).
    ///
    /// # Errors
    /// The directory cannot be watched (for example, it does not exist).
    pub fn watch(&self, dir: PathBuf, recursive: bool) -> Result<(), String> {
        let (reply, answer) = mpsc::channel();
        self.commands
            .send(Command::Watch(dir, recursive, reply))
            .map_err(|error| error.to_string())?;
        answer.recv().map_err(|error| error.to_string())?
    }

    pub fn unwatch(&self, dir: PathBuf) {
        let _ = self.commands.send(Command::Unwatch(dir));
    }

    /// The files the session holds: their changes are never filtered as noise.
    pub fn set_held(&self, held: Vec<PathBuf>) {
        let _ = self.commands.send(Command::Held(held));
    }

    /// Stops the thread and closes the watchers; returns without waiting for them.
    pub fn stop(&self) {
        let _ = self.commands.send(Command::Stop);
        if let Ok(mut thread) = self.thread.lock() {
            thread.take();
        }
    }
}

impl Drop for DirWatcher {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
#[path = "dir_watch_tests.rs"]
mod tests;
