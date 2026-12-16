//! A fake host for host-backed runs: it answers every port call from a script, records what the loop asked and in
//! which order, and can delay or withhold any answer.

use crate::host_ports::HostPorts;
use crate::queues::TurnQueues;
use crate::session_loop::{AgentSessionLoop, HostRun, SessionLoopSummary, SharedRuntimeResources};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stagger::PrefixStagger;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::{
    HostCall, HostChunk, HostError, HostPort, HostReply, HostTurns, ModelRef,
};
use octocode_core_contracts::messages::QueueDrainMode;
use octocode_core_contracts::rpc::{LoopTexts, PoolEvent, PrefixStaggerConfig};
use octocode_core_tools::shell_semaphore::ShellSemaphore;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

/// What the fake host does for one call.
pub(crate) enum Act {
    Chunk(Value),
    Reply(Value),
    Fail(&'static str),
    /// Neither chunk nor reply: the call stays open.
    Silent,
    Later(u64, Box<Self>),
}

pub(crate) fn later(ms: u64, act: Act) -> Act {
    Act::Later(ms, Box::new(act))
}

pub(crate) type Handler<T> = Box<dyn FnMut(&HostCall) -> T + Send>;
pub(crate) type ModelHandler = Box<dyn FnMut(usize, &HostCall) -> Vec<Act> + Send>;
pub(crate) type CancelHandler = Box<dyn FnMut(&str) -> Vec<Act> + Send>;

pub(crate) struct Script {
    /// The nth `model.stream` call (from 0).
    pub model: ModelHandler,
    pub execute: Handler<Vec<Act>>,
    pub prepare: Handler<Vec<Act>>,
    pub begin: Handler<Value>,
    pub finish: Handler<Value>,
    /// The `turn.poll` reply.
    pub poll: Handler<Value>,
    pub event: Handler<Vec<Act>>,
    /// What a call that is cancelled answers, by its label.
    pub on_cancel: CancelHandler,
}

impl Default for Script {
    fn default() -> Self {
        Self {
            model: Box::new(|_, _| vec![Act::Reply(model_reply("done", &[], "stop"))]),
            execute: Box::new(|_| vec![Act::Reply(tool_ok("ok"))]),
            prepare: Box::new(|_| vec![Act::Reply(json!({ "run": "shared" }))]),
            begin: Box::new(|_| json!({ "proceed": true })),
            finish: Box::new(|_| json!({ "continue": true })),
            poll: Box::new(|_| json!({})),
            event: Box::new(|_| vec![Act::Reply(json!({}))]),
            on_cancel: Box::new(|_| Vec::new()),
        }
    }
}

pub(crate) fn tool_ok(text: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": false })
}

pub(crate) fn assistant_message(text: &str, calls: &[(&str, &str, Value)], stop: &str) -> Value {
    let mut content = vec![json!({ "type": "text", "text": text })];
    for (id, name, arguments) in calls {
        content.push(json!({ "type": "toolCall", "id": id, "name": name, "arguments": arguments }));
    }
    json!({
        "role": "assistant", "content": content, "stopReason": stop, "api": "faux", "provider": "faux",
        "model": "model-x", "timestamp": 1,
        "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 15 }
    })
}

/// A `model.stream` reply: the host's message and its normalized form.
pub(crate) fn model_reply(text: &str, calls: &[(&str, &str, Value)], stop: &str) -> Value {
    json!({
        "message": assistant_message(text, calls, stop),
        "normalized": {
            "text": text,
            "toolCalls": calls.iter().map(|(id, name, arguments)| json!({ "id": id, "name": name, "arguments": arguments })).collect::<Vec<_>>(),
            "stopReason": stop,
            "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 15 }
        }
    })
}

pub(crate) fn tool_use(calls: &[(&str, &str, Value)]) -> Value {
    model_reply("", calls, "toolUse")
}

/// A stream event as a `model.stream` chunk.
pub(crate) fn chunk(event: Value) -> Act {
    Act::Chunk(json!({ "event": event }))
}

#[derive(Clone, Default)]
pub(crate) struct Timeline {
    entries: Arc<Mutex<Vec<(Instant, String)>>>,
    calls: Arc<Mutex<Vec<HostCall>>>,
}

impl Timeline {
    fn push(&self, label: String) {
        self.entries.lock().unwrap().push((Instant::now(), label));
    }

    pub(crate) fn labels(&self) -> Vec<String> {
        self.entries
            .lock()
            .unwrap()
            .iter()
            .map(|(_, label)| label.clone())
            .collect()
    }

    /// Index of the first entry equal to `label`.
    pub(crate) fn at(&self, label: &str) -> usize {
        self.labels()
            .iter()
            .position(|seen| seen == label)
            .unwrap_or_else(|| panic!("{label} not in {:?}", self.labels()))
    }

    pub(crate) fn has(&self, label: &str) -> bool {
        self.labels().iter().any(|seen| seen == label)
    }

    pub(crate) fn count(&self, label: &str) -> usize {
        self.labels().iter().filter(|seen| *seen == label).count()
    }

    pub(crate) fn time_of(&self, label: &str) -> Instant {
        self.entries
            .lock()
            .unwrap()
            .iter()
            .find(|(_, seen)| seen == label)
            .map(|(at, _)| *at)
            .unwrap_or_else(|| panic!("{label} not seen"))
    }

    pub(crate) fn calls_of(&self, port: HostPort) -> Vec<HostCall> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| call.port == port)
            .cloned()
            .collect()
    }

    pub(crate) async fn wait_for(&self, label: &str) {
        for _ in 0..2500 {
            if self.has(label) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        panic!("{label} never happened: {:?}", self.labels());
    }
}

fn label_of(call: &HostCall) -> String {
    let p = &call.payload;
    let id = p["toolCallId"].as_str().unwrap_or("");
    match call.port {
        HostPort::Event => {
            let event = &p["event"];
            let kind = event["type"].as_str().unwrap_or("?");
            let suffix = match kind {
                "message_start" | "message_end" => {
                    // A tool result's `message_end` names its call: the host holds the message.
                    let role = event["message"]["role"]
                        .as_str()
                        .or_else(|| event["toolCallId"].as_str().map(|_| "toolResult"));
                    format!(":{}", role.unwrap_or("?"))
                }
                "tool_execution_start"
                | "tool_execution_end"
                | "tool_execution_update"
                | "tool_call_discarded" => {
                    format!(":{}", event["toolCallId"].as_str().unwrap_or(""))
                }
                _ => String::new(),
            };
            format!("ev:{kind}{suffix}")
        }
        HostPort::ToolPrepare => {
            format!(
                "prepare:{id}{}",
                if p["early"] == true { ":early" } else { "" }
            )
        }
        HostPort::ToolExecute => {
            format!(
                "exec:{id}{}",
                if p["early"] == true { ":early" } else { "" }
            )
        }
        HostPort::ModelStream => "model".to_owned(),
        HostPort::TurnBegin => format!("begin:{}", p["turn"]),
        HostPort::TurnFinish => format!("finish:{}", p["turn"]),
        other => other.wire_name().to_owned(),
    }
}

fn deliver(ports: &HostPorts, call_id: &str, label: &str, tl: &Timeline, act: Act) {
    match act {
        Act::Chunk(payload) => ports.handle_chunk(HostChunk {
            call_id: call_id.to_owned(),
            payload,
        }),
        Act::Reply(payload) => {
            tl.push(format!("reply:{label}"));
            ports.handle_reply(HostReply {
                call_id: call_id.to_owned(),
                result: Ok(payload),
            });
        }
        Act::Fail(message) => ports.handle_reply(HostReply {
            call_id: call_id.to_owned(),
            result: Err(HostError {
                message: message.to_owned(),
                kind: None,
            }),
        }),
        Act::Silent => {}
        Act::Later(ms, act) => {
            let (ports, call_id, label, tl) = (
                ports.clone(),
                call_id.to_owned(),
                label.to_owned(),
                tl.clone(),
            );
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                deliver(&ports, &call_id, &label, &tl, *act);
            });
        }
    }
}

pub(crate) struct Sim {
    pub ports: HostPorts,
    pub tl: Timeline,
    pub cancel: Cancellation,
    pub queues: TurnQueues,
    rx: Option<mpsc::Receiver<PoolEvent>>,
    script: Option<Script>,
    pub texts: LoopTexts,
    /// The gate the run's shared resources hold: a test acquires from it as a sibling of the run does.
    pub stagger: PrefixStagger,
    /// The wait for a sibling's cache entry the run is told to make, under `cache_key`.
    pub prefix_stagger: Option<PrefixStaggerConfig>,
    pub cache_key: Option<String>,
    /// The run's shell limit: process-launching calls hold one of these permits.
    pub shell_permits: usize,
    shells: Option<ShellSemaphore>,
}

impl Sim {
    pub(crate) fn new(script: Script) -> Self {
        Self::with_queues(script, QueueDrainMode::All, QueueDrainMode::All)
    }

    pub(crate) fn with_queues(
        script: Script,
        steering: QueueDrainMode,
        follow_up: QueueDrainMode,
    ) -> Self {
        let (tx, rx) = mpsc::channel(crate::pool::DEFAULT_EVENT_CAPACITY);
        Self {
            ports: HostPorts::new(tx),
            tl: Timeline::default(),
            cancel: Cancellation::new(),
            queues: TurnQueues::new(steering, follow_up),
            rx: Some(rx),
            script: Some(script),
            texts: LoopTexts::default(),
            stagger: PrefixStagger::new(),
            prefix_stagger: None,
            cache_key: None,
            shell_permits: 1,
            shells: None,
        }
    }

    /// Shell permits free now; the limit itself before the run started.
    pub(crate) fn shell_available(&self) -> usize {
        self.shells
            .as_ref()
            .map_or(self.shell_permits, ShellSemaphore::available)
    }

    fn spawn_host(&mut self) {
        let (Some(mut rx), Some(mut script)) = (self.rx.take(), self.script.take()) else {
            return;
        };
        let (ports, tl) = (self.ports.clone(), self.tl.clone());
        tokio::spawn(async move {
            let mut labels: BTreeMap<String, String> = BTreeMap::new();
            let mut models = 0_usize;
            while let Some(event) = rx.recv().await {
                match event {
                    PoolEvent::HostCall(call) => {
                        let label = label_of(&call);
                        tl.push(label.clone());
                        tl.calls.lock().unwrap().push(call.clone());
                        labels.insert(call.call_id.clone(), label.clone());
                        let acts = match call.port {
                            HostPort::ModelStream => {
                                models += 1;
                                (script.model)(models - 1, &call)
                            }
                            HostPort::ToolExecute => (script.execute)(&call),
                            HostPort::ToolPrepare => (script.prepare)(&call),
                            HostPort::TurnBegin => vec![Act::Reply((script.begin)(&call))],
                            HostPort::TurnFinish => vec![Act::Reply((script.finish)(&call))],
                            HostPort::TurnPoll => vec![Act::Reply((script.poll)(&call))],
                            HostPort::Event => (script.event)(&call),
                            _ => vec![Act::Reply(json!({}))],
                        };
                        for act in acts {
                            deliver(&ports, &call.call_id, &label, &tl, act);
                        }
                    }
                    PoolEvent::HostCancel(cancel) => {
                        let label = labels.get(&cancel.call_id).cloned().unwrap_or_default();
                        tl.push(format!("cancel:{label}"));
                        for act in (script.on_cancel)(&label) {
                            deliver(&ports, &cancel.call_id, &label, &tl, act);
                        }
                    }
                    _ => {}
                }
            }
        });
    }

    pub(crate) fn script_mut(&mut self) -> &mut Script {
        self.script.as_mut().expect("the run has not started")
    }

    pub(crate) fn host_turns(input: Vec<Value>) -> HostTurns {
        HostTurns {
            input,
            ..HostTurns::default()
        }
    }

    /// Runs the loop against the fake host and returns what it reported.
    pub(crate) async fn run(
        &mut self,
        turns: HostTurns,
    ) -> (SessionLoopSummary, Vec<AgentLoopEvent>) {
        self.spawn_host();
        let shells = ShellSemaphore::new(self.shell_permits);
        self.shells = Some(shells.clone());
        let shared = SharedRuntimeResources {
            stagger: self.stagger.clone(),
            shell_semaphore: shells,
        };
        let mut lp = AgentSessionLoop::new(
            "session-1".to_owned(),
            self.cache_key.clone(),
            self.queues.clone(),
            shared,
        );
        lp.set_texts(self.texts.clone());
        lp.set_prefix_stagger(self.prefix_stagger);
        lp.set_host_run(Some(HostRun {
            ports: self.ports.clone(),
            run_id: "run-1".to_owned(),
            model: ModelRef {
                provider: "faux".to_owned(),
                id: "model-x".to_owned(),
                api: "faux".to_owned(),
            },
            thinking: None,
        }));
        lp.set_host_turns(Some(turns));
        let mut events = Vec::new();
        let summary = tokio::time::timeout(
            Duration::from_secs(20),
            lp.run_until_settled(&self.cancel, |event| events.push(event)),
        )
        .await
        .expect("the run settles");
        (summary, events)
    }
}

pub(crate) fn user(text: &str) -> Value {
    json!({ "role": "user", "content": text, "timestamp": 1 })
}

/// The ids of the tool call or the events a call's payload carries, for assertions.
pub(crate) fn event_payloads(tl: &Timeline, kind: &str) -> Vec<Value> {
    tl.calls_of(HostPort::Event)
        .into_iter()
        .map(|call| call.payload["event"].clone())
        .filter(|event| event["type"] == kind)
        .collect()
}

/// The tool result messages the runtime announced, in order, for the calls a `turn.finish` or `turn_end` names.
pub(crate) fn results_of_ids(tl: &Timeline, ids: &Value) -> Vec<Value> {
    let started = event_payloads(tl, "message_start");
    ids.as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .filter_map(|id| {
            started
                .iter()
                .find(|event| event["message"]["toolCallId"] == *id)
                .map(|event| event["message"].clone())
        })
        .collect()
}

/// The messages the run recorded, in order: what each `message_end` announced (a tool result by its start).
pub(crate) fn recorded_messages(tl: &Timeline) -> Vec<Value> {
    let started = event_payloads(tl, "message_start");
    event_payloads(tl, "message_end")
        .iter()
        .filter_map(|event| match event["toolCallId"].as_str() {
            Some(id) => started
                .iter()
                .find(|start| start["message"]["toolCallId"] == id)
                .map(|start| start["message"].clone()),
            None => Some(event["message"].clone()),
        })
        .collect()
}

pub(crate) fn prepare_reply(value: Value) -> Vec<Act> {
    vec![Act::Reply(value)]
}
