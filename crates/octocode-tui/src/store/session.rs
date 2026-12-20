//! `SessionSlice`: the session as the host publishes it — ids, cursor, run, phase, status, model, usage,
//! dialogs, host meta, footer data and the command catalog.
//!
//! Written only by `store/wire.rs`.

use std::sync::Arc;

use crate::protocol::{
    ActivityLight, Awaiting, Capability, CommandEntry, Cursor, HostFooter, HostMeta, Model,
    ModelOption, Phase, SessionStatus, StartupModel, Usage,
};

/// Transport state.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Link {
    #[default]
    Connecting,
    Connected,
    Disconnected(String),
    /// `--demo`: no host; a scripted sample answers.
    Demo,
}

/// The session slice.
#[derive(Debug, Clone, Default)]
pub struct SessionSlice {
    pub link: Link,
    pub session_id: String,
    /// The cursor of the last applied frame; `None` until a snapshot, and after a resync request.
    pub cursor: Option<Cursor>,
    /// A resync was requested and no snapshot has arrived since.
    pub resyncing: bool,
    /// Frame kinds that failed to decode since a frame of that kind last applied, each with whether its fault
    /// notice was shown. A kind in the set asks for no resync again: the one it asked for is spent.
    pub decode_faults: std::collections::BTreeMap<String, bool>,
    pub streaming: bool,
    /// When the last host frame of any kind arrived; `None` before the first. A run with no frame for a while reads
    /// as a busy host (`host.tick` keeps the beat while a run is active).
    pub host_heard: Option<std::time::Instant>,
    /// The active run; `abort` needs it.
    pub run_id: Option<String>,
    pub phase: Option<Phase>,
    /// While the phase is not terminal: when its job started (ms since the epoch).
    pub job_started_at: Option<f64>,
    /// When the live session entered `Waiting`/`Resuming` after settling (`None` on fresh snapshots, which fall back to `job_started_at`).
    pub wait_started_at: Option<std::time::Instant>,
    pub status: SessionStatus,
    pub status_detail: Option<String>,
    pub status_until: Option<f64>,
    /// With `Retrying`: which retry it is (host-composed).
    pub status_retry: Option<crate::protocol::SessionRetry>,
    /// The blocking dialog the run waits on.
    pub awaiting: Option<Awaiting>,
    pub model: Option<Model>,
    pub models: Vec<ModelOption>,
    /// The model a new chat starts with (snapshot and `session.models`), for the model picker's startup line.
    pub startup_model: Option<StartupModel>,
    pub usage: Option<Usage>,
    pub capabilities: Vec<Capability>,
    pub meta: HostMeta,
    pub footer: HostFooter,
    pub commands: Vec<CommandEntry>,
    /// Workspace files for the `@` popup (relative paths, sorted).
    pub files: Arc<Vec<String>>,
    /// Whether the index builds and how old it is (`Action::RefreshFiles`, `FilesIndexed`).
    pub files_status: crate::files::FilesStatus,
    /// The session whose prompts the editor history holds: a snapshot of another one replaces them.
    pub history_session: Option<String>,
}

/// Silence from the host, during a run, that reads as a busy host (its beat is about a second).
pub const HOST_QUIET: std::time::Duration = std::time::Duration::from_secs(2);

impl SessionSlice {
    /// The session's activity light, the one place it is decided: the application snapshot's facts through the same
    /// rule as `activity` of `packages/projections` (the footer, the tab progress and the working row read it).
    pub fn light(&self) -> ActivityLight {
        use crate::protocol::{LightTone as Tone, UiState as State};
        let light = |tone: Tone, state: State, label: &str| ActivityLight {
            tone,
            state,
            label: label.to_string(),
        };
        if self.awaiting.is_some() || matches!(self.phase, Some(Phase::Blocked(_))) {
            return light(Tone::Waiting, State::Waiting, "needs you");
        }
        match self.status {
            SessionStatus::Compacting => return light(Tone::Working, State::Running, "compacting"),
            SessionStatus::Retrying => return light(Tone::Working, State::Running, "retrying"),
            SessionStatus::Stalled => return light(Tone::Working, State::Running, "not answering"),
            SessionStatus::Idle | SessionStatus::Other(_) => {}
        }
        if self.streaming || matches!(self.phase, Some(Phase::Working(_))) {
            return light(Tone::Working, State::Running, "working");
        }
        match &self.phase {
            Some(Phase::Waiting(_)) => light(Tone::Working, State::Running, "background"),
            Some(Phase::Resuming(_)) => light(Tone::Working, State::Running, "resuming"),
            Some(Phase::Scheduled(_)) => light(Tone::Idle, State::Pending, "scheduled"),
            Some(Phase::Failed(_)) => light(Tone::Error, State::Failed, "failed"),
            Some(Phase::Stopped(_)) => light(Tone::Error, State::Stopped, "stopped"),
            Some(Phase::Done(_)) => light(Tone::Idle, State::Done, "done"),
            _ => light(Tone::Idle, State::Pending, "idle"),
        }
    }

    /// Whether the session still lists background work (agents, jobs or a resume): tools it started outlive the
    /// stream and keep running.
    pub fn lists_background_work(&self) -> bool {
        match &self.phase {
            Some(Phase::Waiting(waiting)) => {
                waiting.agents + waiting.bash + waiting.external + waiting.queued > 0
            }
            Some(Phase::Resuming(_)) => true,
            _ => false,
        }
    }

    /// How long the host has been silent at `now`, whole seconds, once the silence reads as a busy host (`HOST_QUIET`).
    pub fn host_quiet(&self, now: std::time::Instant) -> Option<std::time::Duration> {
        let quiet = now.saturating_duration_since(self.host_heard?);
        (quiet > HOST_QUIET).then(|| std::time::Duration::from_secs(quiet.as_secs()))
    }

    /// Whether the session only waits on background work (a `waiting` or `resuming` phase) while no reply streams, no
    /// foreground run, retry or compaction is under way and nothing needs the user: decoration then steps at the calm
    /// `glyphs::WAITING_STEP`.
    pub fn background_only(&self) -> bool {
        !self.streaming
            && self.awaiting.is_none()
            && matches!(self.status, SessionStatus::Idle | SessionStatus::Other(_))
            && matches!(self.phase, Some(Phase::Waiting(_) | Phase::Resuming(_)))
    }

    /// Whether the terminal's tab progress should show: `showTerminalProgress` is on and the light is `working`.
    pub fn terminal_progress(&self) -> bool {
        self.meta.settings.show_terminal_progress
            && self.light().tone == crate::protocol::LightTone::Working
    }

    /// Whether the host advertises `capability`.
    pub fn can(&self, capability: &Capability) -> bool {
        self.capabilities.contains(capability)
    }

    /// Whether the session is doing work the user may interrupt or wait on: a run, compaction, a retry, or a
    /// pending phase (agents, timers).
    pub fn is_busy(&self) -> bool {
        self.streaming
            || !matches!(self.status, SessionStatus::Idle)
            || self
                .phase
                .as_ref()
                .is_some_and(|phase| matches!(phase, Phase::Working(_) | Phase::Blocked(_)))
    }

    /// The working directory to show: `host.meta`'s, its one owner.
    pub fn cwd(&self) -> &str {
        &self.meta.cwd
    }

    /// The git branch (`host.footer`).
    pub fn branch(&self) -> Option<&str> {
        self.footer.branch.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn without_a_host_light_the_phase_decides() {
        let mut session = SessionSlice::default();
        assert_eq!(session.light().tone, crate::protocol::LightTone::Idle);
        session.streaming = true;
        assert_eq!(session.light().tone, crate::protocol::LightTone::Working);
        session.streaming = false;
        session.phase = Some(Phase::Failed(crate::protocol::PhaseFailed {
            error: "boom".to_string(),
            open: None,
            words: None,
        }));
        assert_eq!(session.light().tone, crate::protocol::LightTone::Error);
        session.status = SessionStatus::Compacting;
        assert_eq!(session.light().label, "compacting");
    }

    #[test]
    fn a_finished_run_reports_done_and_a_cancelled_one_stopped() {
        use crate::protocol::{NoFields, PhaseStopped, UiState};
        let mut session = SessionSlice {
            phase: Some(Phase::Done(NoFields {})),
            ..SessionSlice::default()
        };
        assert_eq!(session.light().state, UiState::Done);
        session.phase = Some(Phase::Stopped(PhaseStopped::default()));
        assert_eq!(session.light().state, UiState::Stopped);
    }
}
