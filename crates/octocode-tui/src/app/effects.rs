//! The effect runner: performs the effects that do not need the terminal (sending frames, the file index) on
//! tokio and reports results back as actions. Terminal effects (clipboard OSC 52, `$EDITOR`, suspend, title,
//! progress, bell, notifications, mouse modes, quit) are performed by the event loop in `app.rs`, which owns the
//! terminal.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tokio::sync::mpsc;

use crate::protocol::ClientFrame;
use crate::store::{Action, Effect};

/// Runs non-terminal effects.
pub struct EffectRunner {
    /// Frames to the host (socket or demo); `None` when disconnected.
    pub host: Option<mpsc::Sender<ClientFrame>>,
    pub actions: mpsc::Sender<Action>,
    /// Set when the runner goes away (the client is quitting): a running file walk stops instead of holding the exit.
    cancel: Arc<AtomicBool>,
}

impl Drop for EffectRunner {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Relaxed);
    }
}

impl EffectRunner {
    pub fn new(host: Option<mpsc::Sender<ClientFrame>>, actions: mpsc::Sender<Action>) -> Self {
        Self {
            host,
            actions,
            cancel: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Performs `effect`; returns it back when it needs the terminal.
    pub fn run(&mut self, effect: Effect) -> Option<Effect> {
        if effect.needs_terminal() || matches!(effect, Effect::CopyToClipboard(_)) {
            return Some(effect);
        }
        match effect {
            Effect::Send(frame) => {
                if let Some(host) = &self.host {
                    match host.try_send(frame) {
                        Ok(()) | Err(mpsc::error::TrySendError::Full(_)) => {}
                        Err(mpsc::error::TrySendError::Closed(_)) => {
                            self.host = None;
                        }
                    }
                }
            }
            Effect::IndexFiles { root } => {
                let actions = self.actions.clone();
                let cancel = self.cancel.clone();
                tokio::task::spawn_blocking(move || {
                    let progress = actions.clone();
                    let counted = root.clone();
                    let files = crate::files::index_workspace_files_with(
                        &root,
                        crate::files::INDEX_CAP,
                        &cancel,
                        move |count| {
                            let _ = progress.try_send(Action::FilesProgress {
                                root: counted.clone(),
                                count,
                            });
                        },
                    );
                    let _ = actions.blocking_send(Action::FilesIndexed { root, files });
                });
            }
            Effect::PasteClipboard(context) => {
                // The clipboard read, PNG encode and temp-file write can take long (a large image, a slow pasteboard
                // owner): never on the event loop.
                let actions = self.actions.clone();
                tokio::task::spawn_blocking(move || {
                    for action in crate::ui::editor::clipboard_paste(&context) {
                        let _ = actions.blocking_send(action);
                    }
                });
            }
            other => return Some(other),
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dropping_the_runner_cancels_a_running_walk() {
        let (actions, _rx) = mpsc::channel(16);
        let runner = EffectRunner::new(None, actions);
        let cancel = runner.cancel.clone();
        assert!(!cancel.load(Ordering::Relaxed));
        drop(runner);
        assert!(cancel.load(Ordering::Relaxed), "quitting stops the walk");
    }
}
