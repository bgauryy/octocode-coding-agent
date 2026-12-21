//! Native directory watching for change notices, filtered and settled in Rust.
//!
//! One `DirWatcher` per session root owns a `notify` watcher and a thread. The thread feeds every raw event to a
//! `WatchFilter` and hands the sink only what passes, once per path after it settles, so a build in a watched tree never
//! reaches the host. The watcher is created, changed and dropped on that thread: closing one can block on macOS.

use crate::watch_filter::{Passed, RawEvent, WatchFilter};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The host calls registration synchronously. A stuck filesystem must not hold its event
/// loop indefinitely. The change-notice pool retries unsuccessful watches on refresh.
const WATCH_WAIT: Duration = Duration::from_secs(1);
/// Maximum queued raw watcher commands so FSEvents storms (`git checkout`, `yarn install`) stay bounded in RAM.
const COMMAND_QUEUE_CAPACITY: usize = 4096;

/// Receives the events that passed the filter.
pub type Sink = Arc<dyn Fn(Vec<Passed>) + Send + Sync>;

enum Command {
    Event(Event),
    Watch(PathBuf, bool, SyncSender<Result<(), String>>),
    Unwatch(PathBuf),
    Held(Vec<PathBuf>),
    Stop,
}

pub struct DirWatcher {
    commands: SyncSender<Command>,
    registering: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

/// macOS adds the path before starting its stream. A failed start can therefore leave a
/// registration behind, just like a successful watch whose caller already timed out.
fn finish_watch(
    result: Result<(), String>,
    busy: &AtomicBool,
    reply: SyncSender<Result<(), String>>,
    undo: impl FnOnce(),
) {
    if result.is_err() {
        undo();
        busy.store(false, Ordering::Release);
        let _ = reply.send(result);
    } else {
        // The rendezvous lets us distinguish a committed watch from a late success.
        busy.store(false, Ordering::Release);
        if reply.send(result).is_err() {
            undo();
        }
    }
}

impl DirWatcher {
    /// Starts the thread; `Err` when the platform watcher cannot be created.
    ///
    /// # Errors
    /// The native watcher or its thread could not start.
    pub fn start(root: PathBuf, settle_ms: u64, sink: Sink) -> Result<Self, String> {
        let (commands, inbox) = mpsc::sync_channel::<Command>(COMMAND_QUEUE_CAPACITY);
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(0);
        let registering = Arc::new(AtomicBool::new(false));
        let stopped = Arc::new(AtomicBool::new(false));
        let busy = Arc::clone(&registering);
        let worker_stopped = Arc::clone(&stopped);
        let feed = commands.clone();
        let thread = std::thread::Builder::new()
            .name("octocode-dir-watch".to_owned())
            .spawn(move || {
                let mut watcher: RecommendedWatcher =
                    match notify::recommended_watcher(move |event: notify::Result<Event>| {
                        if let Ok(event) = event {
                            // Never block OS FSEvents callback threads if the bounded queue fills during a storm.
                            let _ = feed.try_send(Command::Event(event));
                        }
                    }) {
                        Ok(watcher) => {
                            if ready_tx.send(Ok(())).is_err() {
                                return;
                            }
                            watcher
                        }
                        Err(error) => {
                            let _ = ready_tx.send(Err(error.to_string()));
                            return;
                        }
                    };
                let mut filter = WatchFilter::new(&root, settle_ms);
                loop {
                    if worker_stopped.load(Ordering::Acquire) {
                        break;
                    }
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
                            let result = watcher.watch(&dir, mode).map_err(|e| e.to_string());
                            finish_watch(result, &busy, reply, || {
                                let _ = watcher.unwatch(&dir);
                            });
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
            .recv_timeout(WATCH_WAIT)
            .map_err(|error| error.to_string())
            .and_then(|started| started)?;
        Ok(Self {
            commands,
            registering,
            stopped,
            thread: Mutex::new(Some(thread)),
        })
    }

    /// Watches `dir` (its entries, or every depth with `recursive`).
    ///
    /// # Errors
    /// The directory cannot be watched (for example, it does not exist).
    pub fn watch(&self, dir: PathBuf, recursive: bool) -> Result<(), String> {
        self.watch_with_timeout(dir, recursive, WATCH_WAIT)
    }

    fn watch_with_timeout(
        &self,
        dir: PathBuf,
        recursive: bool,
        wait: Duration,
    ) -> Result<(), String> {
        // One refresh can register dozens of roots. Once one times out, don't wait
        // behind the same blocked worker for every remaining directory.
        if self.registering.swap(true, Ordering::AcqRel) {
            return Err("directory watcher is still registering a path".into());
        }
        let (reply, answer) = mpsc::sync_channel(0);
        if let Err(error) = self.commands.send(Command::Watch(dir, recursive, reply)) {
            self.registering.store(false, Ordering::Release);
            return Err(error.to_string());
        }
        answer
            .recv_timeout(wait)
            .map_err(|error| error.to_string())?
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
        self.stopped.store(true, Ordering::Release);
        let _ = self.commands.try_send(Command::Stop);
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
