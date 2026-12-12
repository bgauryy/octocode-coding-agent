//! The effect runner: performs the effects that do not need the terminal (sending frames, the file index) on
//! tokio and reports results back as actions. Terminal effects (clipboard OSC 52, `$EDITOR`, suspend, title,
//! progress, bell, notifications, mouse modes, quit) are performed by the event loop in `app.rs`, which owns the
//! terminal.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tokio::sync::mpsc;

use crate::protocol::ClientFrame;
use crate::store::{Action, Effect};

/// Runs non-terminal effects.
pub struct EffectRunner {
    /// Frames to the host (socket or demo); `None` when disconnected.
    pub host: Option<mpsc::Sender<ClientFrame>>,
    // A burst can fill the writer channel while the UI handles a batch. Reserve space in
    // select! instead of blocking input, spawning a task per frame or dropping user intents.
    pending: VecDeque<ClientFrame>,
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
            pending: VecDeque::new(),
            actions,
            cancel: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Cancel-safe: the oldest frame stays queued until we hold a writer slot.
    pub async fn flush_one(&mut self) -> Result<(), &'static str> {
        let Some(host) = self.host.as_ref().filter(|_| !self.pending.is_empty()) else {
            return std::future::pending().await;
        };
        let Ok(permit) = host.reserve().await else {
            self.pending.clear();
            return Err("the host stopped reading");
        };
        if let Some(frame) = self.pending.pop_front() {
            permit.send(frame);
        }
        Ok(())
    }

    /// Performs `effect`; returns terminal effects and any send that cannot be queued.
    pub fn run(&mut self, effect: Effect) -> Option<Effect> {
        if effect.needs_terminal() || matches!(effect, Effect::CopyToClipboard(_)) {
            return Some(effect);
        }
        match effect {
            Effect::Send(frame) => {
                if let Some(host) = &self.host {
                    let frame = if self.pending.is_empty() {
                        match host.try_send(frame) {
                            Ok(()) => return None,
                            Err(mpsc::error::TrySendError::Full(frame)) => frame,
                            Err(mpsc::error::TrySendError::Closed(frame)) => {
                                return Some(Effect::Send(frame));
                            }
                        }
                    } else {
                        frame
                    };
                    if self.pending.len() >= host.max_capacity() {
                        // Capacity may have returned during this batch, before select! runs again.
                        let Ok(permit) = host.try_reserve() else {
                            return Some(Effect::Send(frame));
                        };
                        if let Some(oldest) = self.pending.pop_front() {
                            permit.send(oldest);
                        }
                    }
                    self.pending.push_back(frame);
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

    #[tokio::test]
    async fn a_full_host_channel_keeps_the_submission_in_order_across_cancelled_waits() {
        use crate::store::{EditorAction, Store, SubmitKind, reduce};
        let (actions, _rx) = mpsc::channel(1);
        let (host, mut reader) = mpsc::channel(2);
        let mut runner = EffectRunner::new(Some(host), actions);
        let mut store = Store::new();
        for _ in 0..2 {
            assert!(
                runner
                    .run(Effect::Send(ClientFrame::KeypressActivity))
                    .is_none()
            );
        }
        reduce(
            &mut store,
            Action::Editor(EditorAction::SetText("hello".into())),
        );
        for effect in reduce(&mut store, Action::Submit(SubmitKind::Default)) {
            assert!(runner.run(effect).is_none());
        }
        tokio::select! {
            biased;
            _ = runner.flush_one() => panic!("no writer slot yet"),
            () = std::future::ready(()) => {}
        }
        assert!(
            runner
                .run(Effect::Send(ClientFrame::KeypressActivity))
                .is_none()
        );
        assert!(
            runner
                .run(Effect::Send(ClientFrame::KeypressActivity))
                .is_some()
        );
        reader.recv().await.unwrap();
        runner.flush_one().await.unwrap();
        assert!(matches!(
            reader.recv().await,
            Some(ClientFrame::KeypressActivity)
        ));
        runner.flush_one().await.unwrap();
        assert!(
            matches!(reader.recv().await, Some(ClientFrame::Submit { text, .. }) if text == "hello")
        );
        assert!(matches!(
            reader.recv().await,
            Some(ClientFrame::KeypressActivity)
        ));
        assert!(reader.try_recv().is_err());
    }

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
