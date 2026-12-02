//! High-density parallel subagent pool (`AgentPool`) multiplexing `1..=256`
//! concurrent `AgentSessionLoop` instances onto a single process with shared
//! connection pooling, `PrefixStagger`, `ProviderCooldownGate`, and `ShellSemaphore`.

use crate::host_ports::HostPorts;
use crate::queues::TurnQueues;
use crate::session_loop::{AgentSessionLoop, HostRun, SharedRuntimeResources};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stagger::{PrefixStagger, ProviderCooldownGate};
use octocode_core_ai::stream::build_http_client;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::ModelRef;
use octocode_core_contracts::messages::{ModelEndpointConfig, QueueDrainMode, ToolDeclaration};
use octocode_core_contracts::rpc::{
    ModelTransportKind, PoolCommand, PoolEvent, ProgressPhase, StartRunRequest, ToolRunner,
};
use octocode_core_session::transcript::SessionWriter;
use octocode_core_tools::bash_tool::ShellSemaphore;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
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
}

type ActiveRuns = Arc<Mutex<BTreeMap<String, ActiveRun>>>;

/// Multiplexed parallel subagent runtime (`1..=256` slots).
pub struct AgentPool {
    max_concurrency: usize,
    run_semaphore: Arc<Semaphore>,
    shared: SharedRuntimeResources,
    active: ActiveRuns,
    events_tx: mpsc::UnboundedSender<PoolEvent>,
    host_ports: HostPorts,
}

impl AgentPool {
    pub fn new(
        max_concurrency: usize,
        shell_concurrency: usize,
        http_override: Option<reqwest::Client>,
        events_tx: mpsc::UnboundedSender<PoolEvent>,
    ) -> Result<Self, String> {
        let http = match http_override {
            Some(client) => client,
            None => build_http_client()?,
        };
        let clamped_runs = max_concurrency.clamp(1, 256);
        let shared = SharedRuntimeResources {
            http,
            stagger: PrefixStagger::new(),
            cooldown: ProviderCooldownGate::new(),
            shell_semaphore: ShellSemaphore::new(shell_concurrency.max(1)),
        };
        Ok(Self {
            max_concurrency: clamped_runs,
            run_semaphore: Arc::new(Semaphore::new(clamped_runs)),
            shared,
            active: Arc::new(Mutex::new(BTreeMap::new())),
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
            PoolCommand::Steer { run_id, content } => {
                if let Some(queues) = self.queues_of(&run_id) {
                    queues.push_steer(content);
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
        });
    }

    /// Why the pool refuses `req`, if it does. The host sends the prompt assembled for the child's real tool set and
    /// that tool set; the pool never supplies either, so a request without them is a host bug, not a run to guess at.
    fn refusal(req: &StartRunRequest) -> Option<String> {
        let agent = &req.lease.agent_id;
        if req.tools.is_empty() {
            return Some(format!(
                "Subagent {agent} was started without tools: the host must send the child's tool declarations."
            ));
        }
        if req.system_prompt.trim().is_empty() {
            return Some(format!(
                "Subagent {agent} was started without a system prompt: the host must send the prompt it assembled."
            ));
        }
        // The pool gate runs no user hook, so a run with hooks on needs a process of its own, unless every tool is a
        // host tool: the host's own pipeline then runs the hooks.
        let all_tools_host = req.tools.iter().all(|tool| tool.runner == ToolRunner::Host);
        if !matches!(req.lease.hooks.as_str(), "" | "off") && !all_tools_host {
            return Some(format!(
                "Subagent {agent} runs hooks ({}); a pool runs none.",
                req.lease.hooks
            ));
        }
        None
    }

    fn spawn_run(&self, req: StartRunRequest) {
        let run_id = req.run_id.clone();
        if let Some(error) = Self::refusal(&req) {
            self.refuse(run_id, error);
            return;
        }
        let cancel = Cancellation::new();
        let queues = TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All);
        if let Ok(mut map) = self.active.lock() {
            map.insert(
                run_id.clone(),
                ActiveRun {
                    cancel: cancel.clone(),
                    queues: queues.clone(),
                },
            );
        }

        let sem = Arc::clone(&self.run_semaphore);
        let shared = self.shared.clone();
        let events_tx = self.events_tx.clone();
        let active_runs = Arc::clone(&self.active);
        let host_ports = self.host_ports.clone();
        let guard_host_ports = self.host_ports.clone();

        let guard_events_tx = events_tx.clone();
        let guard_active_runs = Arc::clone(&active_runs);
        let guard_run_id = run_id.clone();
        let body = tokio::spawn(async move {
            let permit = tokio::select! {
                biased;
                () = cancel.cancelled() => None,
                res = sem.acquire_owned() => res.ok(),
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
                });
                return;
            };

            let writer = req.session_dir.as_ref().and_then(|dir| {
                let sid = req.session_id.as_deref().unwrap_or(&req.lease.agent_id);
                SessionWriter::open_or_create(
                    Path::new(dir),
                    sid,
                    &req.lease.cwd,
                    None,
                    req.goal.as_deref(),
                )
                .ok()
            });

            let host_tools: BTreeSet<String> = req
                .tools
                .iter()
                .filter(|tool| tool.runner == ToolRunner::Host)
                .map(|tool| tool.declaration.name.clone())
                .collect();
            let tools: Vec<ToolDeclaration> =
                req.tools.into_iter().map(|tool| tool.declaration).collect();
            let host_run = (!host_tools.is_empty()
                || req.model_transport == ModelTransportKind::Host)
                .then(|| HostRun {
                    ports: host_ports.clone(),
                    run_id: run_id.clone(),
                    host_tools,
                    model_transport: req.model_transport,
                    model: host_model_of(req.host_model.clone(), &req.endpoint),
                    thinking: req.thinking.clone(),
                });

            let mut session_loop = AgentSessionLoop::new(
                req.session_id
                    .clone()
                    .unwrap_or_else(|| req.lease.agent_id.clone()),
                req.lease,
                req.system_prompt,
                req.endpoint,
                tools,
                req.initial_messages,
                queues,
                true,
                req.max_requests,
                writer,
                shared,
                None,
            );

            session_loop.set_auto_compact_tokens(req.auto_compact_tokens);
            session_loop.set_prefix_stagger(req.prefix_stagger);
            session_loop.set_texts(req.texts);
            session_loop.set_host_run(host_run);
            session_loop.set_history_messages(req.history_messages);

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
                });
            }
        });
    }
}
