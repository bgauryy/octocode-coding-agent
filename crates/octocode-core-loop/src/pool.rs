//! High-density parallel run pool (`AgentPool`) multiplexing `1..=256` concurrent host-backed `AgentSessionLoop`
//! instances onto a single process with a shared `PrefixStagger` and `ShellSemaphore`.

use crate::cache_ledger::CacheLedger;
use crate::host_ports::HostPorts;
use crate::queues::TurnQueues;
use crate::session_loop::{AgentSessionLoop, HostRun, NOT_HOST_BACKED, SharedRuntimeResources};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stagger::PrefixStagger;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::ModelRef;
use octocode_core_contracts::messages::{ModelEndpointConfig, QueueDrainMode};
use octocode_core_contracts::rpc::{
    CacheFacts, PoolCommand, PoolEvent, ProgressPhase, RunLane, StartRunRequest,
};
use octocode_core_tools::bash_tool::ShellSemaphore;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{Semaphore, mpsc};

/// The model a `model.stream` call runs: the host's own name for it when the request has one, else what the endpoint
/// says.
fn host_model_of(req_model: Option<ModelRef>, endpoint: &ModelEndpointConfig) -> ModelRef {
    req_model.unwrap_or_else(|| ModelRef {
        provider: endpoint.provider.clone(),
        id: endpoint.model.clone(),
        api: serde_json::to_value(endpoint.api)
            .ok()
            .and_then(|api| api.as_str().map(str::to_owned))
            .unwrap_or_default(),
    })
}

/// What the pool keeps for a run until it settles: its stop handle and its message queues.
#[derive(Clone)]
struct ActiveRun {
    cancel: Cancellation,
    queues: TurnQueues,
    /// The run's cache ledger, readable while it lives.
    cache: Arc<Mutex<CacheLedger>>,
}

/// The run's ledger facts to save when it settles; `None` when it never made a request and continued no earlier one.
fn settled_cache(ledger: &Arc<Mutex<CacheLedger>>) -> Option<CacheFacts> {
    ledger.lock().ok().and_then(|ledger| ledger.settled_facts())
}

type ActiveRuns = Arc<Mutex<BTreeMap<String, ActiveRun>>>;

/// Counts a run while it holds one of the pool's concurrency permits; dropping it gives the count back.
struct RunningGuard(Arc<AtomicUsize>);

impl RunningGuard {
    fn enter(count: &Arc<AtomicUsize>) -> Self {
        count.fetch_add(1, Ordering::SeqCst);
        Self(Arc::clone(count))
    }
}

impl Drop for RunningGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Multiplexed parallel subagent runtime (`1..=256` slots).
pub struct AgentPool {
    max_concurrency: usize,
    run_semaphore: Arc<Semaphore>,
    shared: SharedRuntimeResources,
    active: ActiveRuns,
    /// Runs that hold a concurrency permit now: at most `max_concurrency`. `active` also holds runs still waiting for one.
    running: Arc<AtomicUsize>,
    events_tx: mpsc::UnboundedSender<PoolEvent>,
    host_ports: HostPorts,
}

impl AgentPool {
    pub fn new(
        max_concurrency: usize,
        shell_concurrency: usize,
        events_tx: mpsc::UnboundedSender<PoolEvent>,
    ) -> Result<Self, String> {
        let clamped_runs = max_concurrency.clamp(1, 256);
        let shared = SharedRuntimeResources {
            stagger: PrefixStagger::new(),
            shell_semaphore: ShellSemaphore::new(shell_concurrency.max(1)),
        };
        Ok(Self {
            max_concurrency: clamped_runs,
            run_semaphore: Arc::new(Semaphore::new(clamped_runs)),
            shared,
            active: Arc::new(Mutex::new(BTreeMap::new())),
            running: Arc::new(AtomicUsize::new(0)),
            host_ports: HostPorts::new(events_tx.clone()),
            events_tx,
        })
    }

    /// The host port channel; runs call TypeScript services through it.
    #[must_use]
    pub fn host_ports(&self) -> HostPorts {
        self.host_ports.clone()
    }

    #[must_use]
    pub const fn max_concurrency(&self) -> usize {
        self.max_concurrency
    }

    #[must_use]
    pub fn shell_concurrency(&self) -> usize {
        self.shared.shell_semaphore.max_permits()
    }

    #[must_use]
    pub fn active_runs(&self) -> usize {
        self.active.lock().map_or(0, |m| m.len())
    }

    /// How many runs hold a concurrency permit: never above `max_concurrency`, unlike `active_runs`, which also
    /// counts the runs queued for a permit.
    #[must_use]
    pub fn running_runs(&self) -> usize {
        self.running.load(Ordering::SeqCst)
    }

    /// The cache ledger entry of a run that has not settled: what its replies reported so far, or the earlier run's
    /// facts it continues. `None` for an unknown or finished run, or one with no reply and no earlier facts.
    #[must_use]
    pub fn cache_facts(&self, run_id: &str) -> Option<CacheFacts> {
        let cache = self
            .active
            .lock()
            .ok()
            .and_then(|map| map.get(run_id).map(|entry| Arc::clone(&entry.cache)))?;
        settled_cache(&cache)
    }

    /// Dispatch a single `PoolCommand`. Returns `false` when `PoolCommand::Shutdown` was received.
    pub fn handle_command(&self, cmd: PoolCommand) -> bool {
        match cmd {
            PoolCommand::Ping { id } => {
                let _ = self.events_tx.send(PoolEvent::Pong {
                    id,
                    active_runs: self.active_runs(),
                });
                true
            }
            PoolCommand::StartRun { run } => {
                self.spawn_run(*run);
                true
            }
            PoolCommand::CancelRun { run_id, .. } => {
                if let Ok(map) = self.active.lock()
                    && let Some(entry) = map.get(&run_id)
                {
                    entry.cancel.cancel();
                }
                true
            }
            PoolCommand::Steer {
                run_id,
                content,
                tool_choice,
            } => {
                if let Some(queues) = self.queues_of(&run_id) {
                    queues.push_steer_with_choice(content, tool_choice);
                }
                true
            }
            PoolCommand::FollowUp { run_id, content } => {
                if let Some(queues) = self.queues_of(&run_id) {
                    queues.push_follow_up(content);
                }
                true
            }
            PoolCommand::HostChunk(chunk) => {
                self.host_ports.handle_chunk(chunk);
                true
            }
            PoolCommand::HostReply(reply) => {
                self.host_ports.handle_reply(reply);
                true
            }
            PoolCommand::Shutdown => {
                if let Ok(map) = self.active.lock() {
                    for entry in map.values() {
                        entry.cancel.cancel();
                    }
                }
                false
            }
        }
    }

    /// The message queues of a run that has not settled; `None` for an unknown or finished run.
    fn queues_of(&self, run_id: &str) -> Option<TurnQueues> {
        self.active
            .lock()
            .ok()
            .and_then(|map| map.get(run_id).map(|entry| entry.queues.clone()))
    }

    /// Settles `run_id` as failed before it started: nothing ran and nothing was sent to the model.
    fn refuse(&self, run_id: String, error: String) {
        let _ = self.events_tx.send(PoolEvent::RunSettled {
            run_id,
            text: String::new(),
            outcome: None,
            usage: octocode_core_contracts::messages::TokenUsage::default(),
            error: Some(error),
            requests: 0,
            exposed: false,
            cancelled: false,
            session_file: None,
            cache: None,
        });
    }

    /// Why the pool refuses `req`, if it does: every run is host-backed (the host keeps its messages and builds every
    /// request from its own context, prompt and tools), so a request without `host_turns` is a host bug.
    fn refusal(req: &StartRunRequest) -> Option<String> {
        req.host_turns
            .is_none()
            .then(|| format!("Run {} was refused. {NOT_HOST_BACKED}", req.run_id))
    }

    fn spawn_run(&self, req: StartRunRequest) {
        let run_id = req.run_id.clone();
        if let Some(error) = Self::refusal(&req) {
            self.refuse(run_id, error);
            return;
        }
        let cancel = Cancellation::new();
        let queues = TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All);
        let model = host_model_of(req.host_model.clone(), &req.endpoint);
        let mut ledger = CacheLedger::new(
            &model.provider,
            &model.id,
            req.endpoint.prompt_cache_key.as_deref(),
            req.cache.as_ref().and_then(|cache| cache.lifetime_ms),
        );
        if let Some(prior) = req.cache.as_ref().and_then(|cache| cache.prior.clone()) {
            ledger.continue_from(prior);
        }
        let cache = Arc::new(Mutex::new(ledger));
        if let Ok(mut map) = self.active.lock() {
            map.insert(
                run_id.clone(),
                ActiveRun {
                    cancel: cancel.clone(),
                    queues: queues.clone(),
                    cache: Arc::clone(&cache),
                },
            );
        }

        let sem = Arc::clone(&self.run_semaphore);
        let shared = self.shared.clone();
        let events_tx = self.events_tx.clone();
        let active_runs = Arc::clone(&self.active);
        let running = Arc::clone(&self.running);
        let host_ports = self.host_ports.clone();
        let guard_host_ports = self.host_ports.clone();

        let guard_events_tx = events_tx.clone();
        let guard_active_runs = Arc::clone(&active_runs);
        let guard_run_id = run_id.clone();
        let guard_cache = Arc::clone(&cache);
        let body = tokio::spawn(async move {
            // The main session's run is outside the limit: it takes no permit, so one that waits on the subagent it
            // started cannot starve it.
            let main_lane = req.lane == RunLane::Main;
            let permit = tokio::select! {
                biased;
                () = cancel.cancelled() => None,
                res = async {
                    if main_lane { Some(None) } else { sem.acquire_owned().await.ok().map(Some) }
                } => res,
            };
            let Some(_permit) = permit else {
                if let Ok(mut map) = active_runs.lock() {
                    map.remove(&run_id);
                }
                let _ = events_tx.send(PoolEvent::RunSettled {
                    run_id,
                    text: String::new(),
                    outcome: None,
                    usage: octocode_core_contracts::messages::TokenUsage::default(),
                    error: None,
                    requests: 0,
                    exposed: false,
                    cancelled: true,
                    session_file: None,
                    cache: settled_cache(&cache),
                });
                return;
            };

            let running_guard = (!main_lane).then(|| RunningGuard::enter(&running));
            // The host keeps the run's messages and writes its own session.
            let host_run = HostRun {
                ports: host_ports.clone(),
                run_id: run_id.clone(),
                model: host_model_of(req.host_model.clone(), &req.endpoint),
                thinking: req.thinking.clone(),
            };

            let mut session_loop = AgentSessionLoop::new(
                req.session_id
                    .clone()
                    .unwrap_or_else(|| req.lease.agent_id.clone()),
                req.endpoint.prompt_cache_key.clone(),
                queues,
                shared,
            );

            session_loop.set_prefix_stagger(req.prefix_stagger);
            session_loop.set_texts(req.texts);
            session_loop.set_host_run(Some(host_run));
            session_loop.set_host_turns(req.host_turns);
            session_loop.set_cache_ledger(Some(Arc::clone(&cache)));

            let progress_tx = events_tx.clone();
            let progress_run_id = run_id.clone();
            let mut responded_turn: Option<u32> = None;
            let summary = session_loop
                .run_until_settled(&cancel, |loop_ev| match loop_ev {
                    AgentLoopEvent::MessageStart { turn } => {
                        let _ = progress_tx.send(PoolEvent::Progress {
                            run_id: progress_run_id.clone(),
                            phase: ProgressPhase::Requesting,
                            detail: Some(format!("turn {turn}")),
                            tool_name: None,
                            usage: None,
                        });
                    }
                    AgentLoopEvent::MessageUpdate { turn, .. } => {
                        if responded_turn != Some(turn) {
                            responded_turn = Some(turn);
                            let _ = progress_tx.send(PoolEvent::Progress {
                                run_id: progress_run_id.clone(),
                                phase: ProgressPhase::Responding,
                                detail: None,
                                tool_name: None,
                                usage: None,
                            });
                        }
                    }
                    AgentLoopEvent::ToolExecutionStart { tool_name, .. } => {
                        let _ = progress_tx.send(PoolEvent::Progress {
                            run_id: progress_run_id.clone(),
                            phase: ProgressPhase::ToolStart,
                            detail: None,
                            tool_name: Some(tool_name),
                            usage: None,
                        });
                    }
                    AgentLoopEvent::ToolExecutionEnd {
                        tool_name, details, ..
                    } => {
                        let gate_denied = details
                            .as_ref()
                            .and_then(|d| d.get("gateDenied"))
                            .and_then(serde_json::Value::as_bool)
                            .unwrap_or(false);
                        let _ = progress_tx.send(PoolEvent::Progress {
                            run_id: progress_run_id.clone(),
                            phase: if gate_denied {
                                ProgressPhase::Denied
                            } else {
                                ProgressPhase::ToolEnd
                            },
                            detail: None,
                            tool_name: Some(tool_name),
                            usage: None,
                        });
                    }
                    AgentLoopEvent::TurnEnd { usage, .. } => {
                        let _ = progress_tx.send(PoolEvent::Progress {
                            run_id: progress_run_id.clone(),
                            phase: ProgressPhase::Responding,
                            detail: None,
                            tool_name: None,
                            usage: Some(usage),
                        });
                    }
                    _ => {}
                })
                .await;

            if let Ok(mut map) = active_runs.lock() {
                map.remove(&run_id);
            }
            host_ports.end_run(&run_id);
            drop(running_guard);

            let _ = events_tx.send(PoolEvent::RunSettled {
                run_id,
                text: summary.text,
                outcome: summary.outcome,
                usage: summary.usage,
                error: summary.error,
                requests: summary.requests,
                exposed: summary.exposed,
                cancelled: summary.cancelled,
                session_file: summary.session_file,
                cache: settled_cache(&cache),
            });
        });

        // A panic in the run task must still settle the run and release its cancel handle.
        tokio::spawn(async move {
            if let Err(err) = body.await {
                if let Ok(mut map) = guard_active_runs.lock() {
                    map.remove(&guard_run_id);
                }
                guard_host_ports.end_run(&guard_run_id);
                let _ = guard_events_tx.send(PoolEvent::RunSettled {
                    run_id: guard_run_id,
                    text: String::new(),
                    outcome: None,
                    usage: octocode_core_contracts::messages::TokenUsage::default(),
                    error: Some(format!("run task failed: {err}")),
                    requests: 0,
                    exposed: false,
                    cancelled: err.is_cancelled(),
                    session_file: None,
                    cache: settled_cache(&guard_cache),
                });
            }
        });
    }
}
