//! One run of the runtime (`AgentSessionLoop`): a host-backed run, whose host keeps the canonical messages and serves
//! each step through the turn, tool, event and model ports, while the sequencer in `host_turns` runs the loop. A run the
//! host did not make host-backed (`set_host_turns` and `set_host_run`) settles at once with an error.

use crate::cache_ledger::CacheLedger;
use crate::host_ports::HostPorts;
use crate::queues::TurnQueues;
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stagger::PrefixStagger;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::{HostTurns, ModelRef};
use octocode_core_contracts::messages::TokenUsage;
use octocode_core_contracts::rpc::{LoopTexts, PrefixStaggerConfig};
use octocode_core_tools::shell_semaphore::ShellSemaphore;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The error of a run started without the host's turns: the runtime keeps no messages of its own.
pub const NOT_HOST_BACKED: &str = "A run needs hostTurns and its host ports: the runtime only sequences a run whose host keeps the messages.";

/// What a host-backed run needs from its TypeScript host: the port channel and the model it streams.
#[derive(Clone)]
pub struct HostRun {
    pub ports: HostPorts,
    pub run_id: String,
    /// The model of a `model.stream` call.
    pub model: ModelRef,
    pub thinking: Option<String>,
}

/// Shared infrastructure resources reused across 1..=256 concurrent runs.
#[derive(Clone)]
pub struct SharedRuntimeResources {
    pub stagger: PrefixStagger,
    pub shell_semaphore: ShellSemaphore,
}

/// Summary returned when an `AgentSessionLoop` settles.
#[derive(Clone, Debug)]
pub struct SessionLoopSummary {
    pub text: String,
    pub usage: TokenUsage,
    pub requests: u32,
    pub exposed: bool,
    pub cancelled: bool,
    pub error: Option<String>,
    pub session_file: Option<String>,
    /// Dollars the model requests cost, summed over the requests that reported a cost (a host-backed run reports one).
    pub cost: Option<f64>,
}

pub(crate) fn is_truncated_stop_reason(stop_reason: &str) -> bool {
    matches!(
        stop_reason,
        "length" | "max_tokens" | "MAX_TOKENS" | "max_output_tokens"
    )
}

/// One run: its identity, queues and the host it is sequenced over.
#[derive(Clone)]
pub struct AgentSessionLoop {
    session_id: String,
    /// The provider prompt-cache key the run's requests share with its siblings (the stagger key).
    prompt_cache_key: Option<String>,
    queues: TurnQueues,
    prefix_stagger: Option<PrefixStaggerConfig>,
    texts: LoopTexts,
    shared: SharedRuntimeResources,
    host_run: Option<HostRun>,
    /// What the provider reported about the prompt cache after each reply; the pool reads it while the run lives.
    cache_ledger: Option<Arc<Mutex<CacheLedger>>>,
    host_turns: Option<HostTurns>,
    /// Process-launching tool calls take a permit of `shared.shell_semaphore` (on unless the pool turns it off).
    process_limit: bool,
}

impl AgentSessionLoop {
    #[must_use]
    pub fn new(
        session_id: String,
        prompt_cache_key: Option<String>,
        queues: TurnQueues,
        shared: SharedRuntimeResources,
    ) -> Self {
        Self {
            session_id,
            prompt_cache_key,
            queues,
            prefix_stagger: None,
            texts: LoopTexts::default(),
            shared,
            host_run: None,
            cache_ledger: None,
            host_turns: None,
            process_limit: true,
        }
    }

    /// Whether the run's process-launching tool calls wait for the shared shell limit; the main session's run does
    /// not, so children's commands never hold back the interactive session.
    pub const fn set_process_limit(&mut self, on: bool) {
        self.process_limit = on;
    }

    /// The host's turns of the run (needs `set_host_run`): the host keeps the canonical messages and serves each step;
    /// the loop only sequences them.
    pub fn set_host_turns(&mut self, turns: Option<HostTurns>) {
        self.host_turns = turns;
    }

    /// Ties the run to its TypeScript host: the ports the run is sequenced over.
    pub fn set_host_run(&mut self, host_run: Option<HostRun>) {
        self.host_run = host_run;
    }

    /// Has the loop record each reply's cache facts in `ledger` (shared with the pool).
    pub fn set_cache_ledger(&mut self, ledger: Option<Arc<Mutex<CacheLedger>>>) {
        self.cache_ledger = ledger;
    }

    /// Waits for a sibling's cache entry on the first turn; `None` (the default) never waits.
    pub fn set_prefix_stagger(&mut self, stagger: Option<PrefixStaggerConfig>) {
        self.prefix_stagger = stagger;
    }

    /// Model-visible texts the host rendered; a field left unset keeps a short literal.
    pub fn set_texts(&mut self, texts: LoopTexts) {
        self.texts = texts;
    }

    #[must_use]
    pub const fn queues(&self) -> &TurnQueues {
        &self.queues
    }

    /// Runs the host's turns until the run settles: the assistant stops without tool calls and the queues are empty, the
    /// host ends it, or `cancel` fires. A run that is not host-backed settles at once with [`NOT_HOST_BACKED`].
    pub async fn run_until_settled<F>(
        &mut self,
        cancel: &Cancellation,
        on_event: F,
    ) -> SessionLoopSummary
    where
        F: FnMut(AgentLoopEvent) + Send,
    {
        self.clone().run_owned(cancel, on_event).await
    }

    /// A pool entry is single use. Move its input into the turn so the whole
    /// initial prompt is not held a second time for the lifetime of the run.
    pub(crate) async fn run_owned<F>(
        self,
        cancel: &Cancellation,
        mut on_event: F,
    ) -> SessionLoopSummary
    where
        F: FnMut(AgentLoopEvent) + Send,
    {
        let (Some(turns), Some(host)) = (self.host_turns, self.host_run) else {
            on_event(AgentLoopEvent::AgentSettled {
                session_id: self.session_id,
                turns: 0,
                usage: TokenUsage::default(),
                error: Some(NOT_HOST_BACKED.to_owned()),
            });
            return SessionLoopSummary {
                text: String::new(),
                usage: TokenUsage::default(),
                requests: 0,
                exposed: false,
                cancelled: cancel.is_cancelled(),
                error: Some(NOT_HOST_BACKED.to_owned()),
                session_file: None,
                cost: None,
            };
        };
        crate::host_turns::run(
            crate::host_turns::HostTurnsInput {
                ports: host.ports,
                run_id: host.run_id,
                session_id: self.session_id,
                model: host.model,
                thinking: host.thinking,
                texts: self.texts,
                turns,
                queues: self.queues,
                ledger: self.cache_ledger,
                stagger: self.prefix_stagger.map(|cfg| crate::host_turns::Stagger {
                    gate: self.shared.stagger,
                    key: self.prompt_cache_key,
                    ttl: Duration::from_millis(cfg.ttl_ms),
                    max_wait: Duration::from_millis(cfg.max_wait_ms),
                }),
                processes: self.process_limit.then_some(self.shared.shell_semaphore),
            },
            cancel,
            on_event,
        )
        .await
    }
}
