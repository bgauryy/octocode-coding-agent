//! Interactive/headless NDJSON session server (`octocode-core rpc`) driving the
//! Rust `AgentSessionLoop` for the Node TUI (`packages/tui` + `coding-agent`),
//! `/web` projections, and SDK callers.

use crate::queues::TurnQueues;
use crate::session_loop::{
    AgentSessionLoop, HostGateCallback, HostGateFuture, HostGateReply, SharedRuntimeResources,
};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stagger::{PrefixStagger, ProviderCooldownGate};
use octocode_core_ai::stream::build_http_client;
use octocode_core_contracts::messages::ToolCall;
use octocode_core_contracts::rpc::{
    HostRpcCommand, HostRpcEvent, InitSessionRequest, RunCapabilityLease,
};
use octocode_core_session::transcript::SessionWriter;
use octocode_core_tools::bash_tool::ShellSemaphore;
use octocode_core_tools::default_native_tool_declarations;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

struct RpcApprovalBridge {
    events_tx: mpsc::UnboundedSender<HostRpcEvent>,
    pending: Arc<Mutex<BTreeMap<String, oneshot::Sender<HostGateReply>>>>,
    active_turn_cancel: Arc<Mutex<Option<Cancellation>>>,
}

impl HostGateCallback for RpcApprovalBridge {
    fn ask_host(
        &self,
        tool_call: ToolCall,
        reason: String,
        execute_on_host: bool,
    ) -> HostGateFuture {
        let request_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        if let Ok(mut map) = self.pending.lock() {
            map.insert(request_id.clone(), tx);
        }
        let _ = self.events_tx.send(HostRpcEvent::ApprovalAsk {
            request_id: request_id.clone(),
            tool_call_id: tool_call.id,
            tool_name: tool_call.name,
            input: tool_call.arguments,
            reason,
            execute_on_host,
        });
        let cancel = self
            .active_turn_cancel
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
            .unwrap_or_default();
        let pending = Arc::clone(&self.pending);
        Box::pin(async move {
            tokio::select! {
                biased;
                () = cancel.cancelled() => {
                    if let Ok(mut map) = pending.lock() {
                        map.remove(&request_id);
                    }
                    HostGateReply {
                        allowed: false,
                        reason: Some("Aborted".to_owned()),
                        result: None,
                    }
                }
                res = rx => res.unwrap_or(HostGateReply {
                    allowed: false,
                    reason: Some("Approval channel closed".to_owned()),
                    result: None,
                }),
            }
        })
    }
}

/// Stateful host RPC session controller bridging `HostRpcCommand` <-> `HostRpcEvent`.
pub struct RpcSessionController {
    shared: SharedRuntimeResources,
    events_tx: mpsc::UnboundedSender<HostRpcEvent>,
    prompt_tx: Option<mpsc::UnboundedSender<String>>,
    queues: Option<TurnQueues>,
    active_turn_cancel: Arc<Mutex<Option<Cancellation>>>,
    pending_approvals: Arc<Mutex<BTreeMap<String, oneshot::Sender<HostGateReply>>>>,
}

impl RpcSessionController {
    pub fn new(
        shell_concurrency: usize,
        http_override: Option<reqwest::Client>,
        events_tx: mpsc::UnboundedSender<HostRpcEvent>,
    ) -> Result<Self, String> {
        let http = match http_override {
            Some(c) => c,
            None => build_http_client()?,
        };
        Ok(Self {
            shared: SharedRuntimeResources {
                http,
                stagger: PrefixStagger::new(),
                cooldown: ProviderCooldownGate::new(),
                shell_semaphore: ShellSemaphore::new(shell_concurrency.max(1)),
            },
            events_tx,
            prompt_tx: None,
            queues: None,
            active_turn_cancel: Arc::new(Mutex::new(None)),
            pending_approvals: Arc::new(Mutex::new(BTreeMap::new())),
        })
    }

    /// Process one `HostRpcCommand`. Returns `false` on `Shutdown`.
    pub fn handle_command(&mut self, cmd: HostRpcCommand) -> bool {
        match cmd {
            HostRpcCommand::InitSession { init } => {
                self.start_session_worker(*init);
                true
            }
            HostRpcCommand::Prompt { content } => {
                if let Some(tx) = &self.prompt_tx {
                    let _ = tx.send(content);
                } else {
                    let _ = self.events_tx.send(HostRpcEvent::Error {
                        message: "Session not initialized; send `init_session` first.".to_owned(),
                    });
                }
                true
            }
            HostRpcCommand::Steer { content } => {
                if let Some(q) = &self.queues {
                    q.push_steer(content);
                }
                true
            }
            HostRpcCommand::FollowUp { content } => {
                if let Some(q) = &self.queues {
                    q.push_follow_up(content);
                }
                true
            }
            HostRpcCommand::Abort => {
                if let Ok(guard) = self.active_turn_cancel.lock()
                    && let Some(cancel) = guard.as_ref()
                {
                    cancel.cancel();
                }
                true
            }
            HostRpcCommand::ApprovalReply {
                request_id,
                allowed,
                reason,
                result,
            } => {
                let tx = self
                    .pending_approvals
                    .lock()
                    .ok()
                    .and_then(|mut m| m.remove(&request_id));
                if let Some(sender) = tx {
                    let _ = sender.send(HostGateReply {
                        allowed,
                        reason,
                        result,
                    });
                }
                true
            }
            HostRpcCommand::Shutdown => {
                self.prompt_tx = None;
                if let Ok(guard) = self.active_turn_cancel.lock()
                    && let Some(cancel) = guard.as_ref()
                {
                    cancel.cancel();
                }
                false
            }
        }
    }

    fn start_session_worker(&mut self, init: InitSessionRequest) {
        let writer = match SessionWriter::open_or_create(
            Path::new(&init.session_dir),
            &init.session_id,
            &init.cwd,
            None,
            None,
        ) {
            Ok(w) => w,
            Err(err) => {
                let _ = self.events_tx.send(HostRpcEvent::Error { message: err });
                return;
            }
        };
        let session_file = writer.file_path().to_string_lossy().into_owned();
        let queues = TurnQueues::new(init.steering_mode, init.follow_up_mode);
        let (prompt_tx, mut prompt_rx) = mpsc::unbounded_channel::<String>();
        self.prompt_tx = Some(prompt_tx);
        self.queues = Some(queues.clone());

        let _ = self.events_tx.send(HostRpcEvent::SessionReady {
            session_id: init.session_id.clone(),
            session_file,
        });

        let lease = RunCapabilityLease {
            run_id: init.session_id.clone(),
            agent_id: String::new(),
            cwd: init.cwd.clone(),
            read_only: false,
            lean: false,
            hooks: "off".to_owned(),
            permission_mode: "full".to_owned(),
            permission_grants: vec![],
            local_research_preauthorized: true,
            allowed_scratch_roots: vec![],
            allowed_write_roots: vec![],
        };
        let tools = if init.tools.is_empty() {
            default_native_tool_declarations(false)
        } else {
            init.tools
        };

        let shared = self.shared.clone();
        let events_tx = self.events_tx.clone();
        let active_turn_cancel = Arc::clone(&self.active_turn_cancel);
        let pending_approvals = Arc::clone(&self.pending_approvals);

        tokio::spawn(async move {
            let gate_cb: Arc<dyn HostGateCallback> = Arc::new(RpcApprovalBridge {
                events_tx: events_tx.clone(),
                pending: pending_approvals,
                active_turn_cancel: Arc::clone(&active_turn_cancel),
            });
            let mut session_loop = AgentSessionLoop::new(
                init.session_id,
                lease,
                init.system_prompt,
                init.endpoint,
                tools,
                Vec::new(),
                queues,
                init.early_start,
                250,
                Some(writer),
                shared,
                Some(gate_cb),
            );

            while let Some(prompt_text) = prompt_rx.recv().await {
                let cancel = Cancellation::new();
                if let Ok(mut slot) = active_turn_cancel.lock() {
                    *slot = Some(cancel.clone());
                }
                session_loop.push_user_prompt(prompt_text, Some("typed"));
                let ev_tx = events_tx.clone();
                let _ = session_loop
                    .run_until_settled(&cancel, |event| {
                        let _ = ev_tx.send(HostRpcEvent::LoopEvent { event });
                    })
                    .await;
                if let Ok(mut slot) = active_turn_cancel.lock() {
                    *slot = None;
                }
            }
        });
    }
}
