//! High-density parallel subagent pool (`AgentPool`) multiplexing `1..=256`
//! concurrent `AgentSessionLoop` instances onto a single process with shared
//! connection pooling, `PrefixStagger`, `ProviderCooldownGate`, and `ShellSemaphore`.

use crate::queues::TurnQueues;
use crate::session_loop::{
    AgentSessionLoop, HostGateCallback, HostGateFuture, HostGateReply, SharedRuntimeResources,
};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stagger::{PrefixStagger, ProviderCooldownGate};
use octocode_core_ai::stream::build_http_client;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::messages::{QueueDrainMode, ToolCall};
use octocode_core_contracts::rpc::{
    HostToolExecution, PoolCommand, PoolEvent, ProgressPhase, StartRunRequest,
};
use octocode_core_session::transcript::SessionWriter;
use octocode_core_tools::bash_tool::ShellSemaphore;
use octocode_core_tools::default_native_tool_declarations;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::sync::{Semaphore, mpsc, oneshot};
use uuid::Uuid;

struct PoolGateBridge {
    run_id: String,
    events_tx: mpsc::UnboundedSender<PoolEvent>,
    pending_gates: Arc<Mutex<BTreeMap<String, oneshot::Sender<HostGateReply>>>>,
    cancel: Cancellation,
}

impl HostGateCallback for PoolGateBridge {
    fn ask_host(
        &self,
        tool_call: ToolCall,
        _reason: String,
        execute_on_host: bool,
    ) -> HostGateFuture {
        let request_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        if let Ok(mut map) = self.pending_gates.lock() {
            map.insert(request_id.clone(), tx);
        }
        let _ = self.events_tx.send(PoolEvent::GateAsk {
            request_id: request_id.clone(),
            run_id: self.run_id.clone(),
            tool_call_id: tool_call.id,
            tool_name: tool_call.name,
            input: tool_call.arguments,
            execute_on_host,
        });
        let cancel = self.cancel.clone();
        let pending_gates = Arc::clone(&self.pending_gates);
        Box::pin(async move {
            tokio::select! {
                biased;
                () = cancel.cancelled() => {
                    if let Ok(mut map) = pending_gates.lock() {
                        map.remove(&request_id);
                    }
                    HostGateReply {
                        allowed: false,
                        reason: Some("Cancelled".to_owned()),
                        result: None,
                    }
                }
                res = rx => res.unwrap_or(HostGateReply {
                    allowed: false,
                    reason: Some("Host gate channel closed".to_owned()),
                    result: None,
                }),
            }
        })
    }
}

/// Multiplexed parallel subagent runtime (`1..=256` slots).
pub struct AgentPool {
    max_concurrency: usize,
    run_semaphore: Arc<Semaphore>,
    shared: SharedRuntimeResources,
    active_cancels: Arc<Mutex<BTreeMap<String, Cancellation>>>,
    pending_gates: Arc<Mutex<BTreeMap<String, oneshot::Sender<HostGateReply>>>>,
    events_tx: mpsc::UnboundedSender<PoolEvent>,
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
            active_cancels: Arc::new(Mutex::new(BTreeMap::new())),
            pending_gates: Arc::new(Mutex::new(BTreeMap::new())),
            events_tx,
        })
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
        self.active_cancels.lock().map_or(0, |m| m.len())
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
                if let Ok(map) = self.active_cancels.lock()
                    && let Some(cancel) = map.get(&run_id)
                {
                    cancel.cancel();
                }
                true
            }
            PoolCommand::GateReply {
                request_id,
                allowed,
                reason,
                result,
            } => {
                self.resolve_gate_reply(&request_id, allowed, reason, result);
                true
            }
            PoolCommand::Shutdown => {
                if let Ok(map) = self.active_cancels.lock() {
                    for cancel in map.values() {
                        cancel.cancel();
                    }
                }
                false
            }
        }
    }

    fn resolve_gate_reply(
        &self,
        request_id: &str,
        allowed: bool,
        reason: Option<String>,
        result: Option<HostToolExecution>,
    ) {
        let sender = self
            .pending_gates
            .lock()
            .ok()
            .and_then(|mut m| m.remove(request_id));
        if let Some(tx) = sender {
            let _ = tx.send(HostGateReply {
                allowed,
                reason,
                result,
            });
        }
    }

    fn spawn_run(&self, req: StartRunRequest) {
        let run_id = req.run_id.clone();
        let cancel = Cancellation::new();
        if let Ok(mut map) = self.active_cancels.lock() {
            map.insert(run_id.clone(), cancel.clone());
        }

        let sem = Arc::clone(&self.run_semaphore);
        let shared = self.shared.clone();
        let events_tx = self.events_tx.clone();
        let active_cancels = Arc::clone(&self.active_cancels);
        let pending_gates = Arc::clone(&self.pending_gates);

        let guard_events_tx = events_tx.clone();
        let guard_active_cancels = Arc::clone(&active_cancels);
        let guard_run_id = run_id.clone();
        let body = tokio::spawn(async move {
            let permit = tokio::select! {
                biased;
                () = cancel.cancelled() => None,
                res = sem.acquire_owned() => res.ok(),
            };
            let Some(_permit) = permit else {
                if let Ok(mut map) = active_cancels.lock() {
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

            let tools = if req.tools.is_empty() {
                default_native_tool_declarations(req.lease.read_only)
            } else {
                req.tools
            };

            let gate_cb: Arc<dyn HostGateCallback> = Arc::new(PoolGateBridge {
                run_id: run_id.clone(),
                events_tx: events_tx.clone(),
                pending_gates,
                cancel: cancel.clone(),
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
                TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All),
                true,
                req.max_requests,
                writer,
                shared,
                Some(gate_cb),
            );

            let progress_tx = events_tx.clone();
            let progress_run_id = run_id.clone();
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
                    AgentLoopEvent::MessageEnd { message, .. } => {
                        let _ = progress_tx.send(PoolEvent::TranscriptTurn {
                            run_id: progress_run_id.clone(),
                            message,
                        });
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
                        tool_call_id,
                        tool_name,
                        is_error,
                        content,
                        details,
                    } => {
                        let _ = progress_tx.send(PoolEvent::Progress {
                            run_id: progress_run_id.clone(),
                            phase: if is_error {
                                ProgressPhase::Denied
                            } else {
                                ProgressPhase::ToolEnd
                            },
                            detail: None,
                            tool_name: Some(tool_name.clone()),
                            usage: None,
                        });
                        let _ = progress_tx.send(PoolEvent::TranscriptTurn {
                            run_id: progress_run_id.clone(),
                            message: octocode_core_contracts::messages::AgentMessage::ToolResult {
                                tool_call_id,
                                tool_name,
                                content,
                                is_error,
                                details,
                                timestamp: None,
                            },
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

            if let Ok(mut map) = active_cancels.lock() {
                map.remove(&run_id);
            }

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
                if let Ok(mut map) = guard_active_cancels.lock() {
                    map.remove(&guard_run_id);
                }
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
