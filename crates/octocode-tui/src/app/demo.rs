//! `--demo`: a scripted host so every component can be eyeballed without the TypeScript bridge. It speaks the same
//! frames as the real bridge (`crates/octocode-tui/WIRE.md`), built as JSON and decoded through the real codec, with correct cursors and
//! sequences, and answers prompts with a streamed reply.

use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::protocol::{ClientFrame, CommandBody, HostFrame, RpcCommand, js_length};

/// The scripted host's answer to a typed `/` line: an outcome the client performs, or `None` to send it as a prompt.
fn slash_outcome(line: &str) -> Option<Value> {
    let name = line
        .trim_start_matches('/')
        .split_whitespace()
        .next()
        .unwrap_or("");
    Some(match name {
        "model" => json!({ "kind": "open", "view": "model" }),
        "effort" => json!({ "kind": "open", "view": "thinking" }),
        "hotkeys" | "keys" => json!({ "kind": "open", "view": "hotkeys" }),
        "help" => json!({ "kind": "open", "view": "commands" }),
        "settings" => json!({ "kind": "open", "view": "settings" }),
        "tree" => json!({ "kind": "open", "view": "tree" }),
        "find" => json!({ "kind": "open", "view": "search" }),
        "links" => json!({ "kind": "open", "view": "links" }),
        "copy" => json!({ "kind": "copy" }),
        "mouse" => json!({ "kind": "mouse" }),
        "quit" | "exit" => json!({ "kind": "exit" }),
        "compact" => {
            json!({ "kind": "ran", "command": "compact", "message": "Context compacted (demo)" })
        }
        "context" => {
            json!({ "kind": "report", "title": "Context", "markdown": "- **12%** of 200k used\n- 4k cached" })
        }
        "resume" | "new" => {
            json!({ "kind": "ran", "command": name, "message": "Sessions are not kept in demo mode" })
        }
        "providers" | "logout" => {
            json!({ "kind": "refused", "message": format!("/{name} is not available in the Rust terminal UI") })
        }
        _ => return None,
    })
}
use crate::store::Action;

const SESSION: &str = "demo-session";
const EPOCH: &str = "demo";

fn cursor(sequence: u64) -> Value {
    json!({ "sessionId": SESSION, "epoch": EPOCH, "sequence": sequence })
}

fn decode(value: Value) -> Action {
    let frame_type = value
        .get("type")
        .and_then(Value::as_str)
        .map(str::to_string);
    match serde_json::from_value::<HostFrame>(value) {
        Ok(frame) => Action::Host(frame),
        Err(error) => Action::DecodeFailed(crate::protocol::DecodeError {
            frame_type,
            message: error.to_string(),
        }),
    }
}

/// The sample snapshot's messages and tools.
fn sample_transcript() -> (Value, Value) {
    let messages = json!([
        {
            "id": "m1", "role": "user", "complete": true, "order": 0, "timestamp": 1.0,
            "text": "Show me a tool card, a diff and some Markdown.",
            "content": [{ "id": "b1", "type": "text", "text": "Show me a tool card, a diff and some Markdown." }]
        },
        {
            "id": "m2", "role": "assistant", "complete": true, "order": 1, "status": "completed", "timestamp": 2.0,
            "text": "",
            "content": [
                { "id": "b2", "type": "thinking", "text": "The user wants to see each component. I will edit a file and run the tests." },
                { "id": "b3", "type": "text", "text": "# Demo transcript\nThis is the **Rust** terminal UI in demo mode:\n- tool cards in call order\n- a coloured diff when expanded\n\n```rust\nfn main() {\n    println!(\"hello\");\n}\n```\nDocs: https://example.com/octocode/docs" }
            ]
        }
    ]);
    let tools = json!([
        {
            "toolCallId": "t1", "toolName": "edit", "order": 2, "status": "completed", "text": "Applied 1 change",
            "hint": "src/main.rs", "durationMs": 1200.0,
            "display": {
                "title": "Edit", "summary": "src/main.rs", "kind": "edit",
                "outcome": { "text": "Applied 1 change", "tone": "success" },
                "blocks": [{
                    "type": "diff", "text": "src/main.rs +1 -1",
                    "files": [{ "path": "src/main.rs", "operation": "modify", "additions": 1, "removals": 1,
                        "patch": "@@ -1,3 +1,3 @@\n fn main() {\n-    println!(\"hi\");\n+    println!(\"hello\");\n }" }]
                }]
            }
        },
        {
            "toolCallId": "t2", "toolName": "bash", "order": 3, "status": "completed", "text": "test result: ok",
            "hint": "cargo test", "durationMs": 3400.0,
            "display": {
                "title": "Bash", "summary": "cargo test -p octocode-tui", "meta": ["timeout 60s"],
                "reason": "Check the change compiles and passes",
                "outcome": { "text": "42 passed", "tone": "success" },
                "blocks": [{ "type": "output", "command": "cargo test -p octocode-tui", "exitCode": 0,
                    "text": "running 42 tests\n...\ntest result: ok. 42 passed; 0 failed" }]
            }
        },
        {
            "toolCallId": "t3", "toolName": "read", "order": 4, "status": "completed", "text": "",
            "display": {
                "title": "Read", "summary": "Cargo.toml",
                "blocks": [{ "type": "fields", "text": "lines: 40", "entries": [{ "label": "lines", "value": "40" }, { "label": "size", "value": "1.2 KB" }] },
                           { "type": "sparkline", "text": "a block type this client does not know yet" }]
            }
        }
    ]);
    (messages, tools)
}

/// The frames the demo host sends after `hello`: meta, commands, footer, snapshot.
pub fn initial_frames() -> Vec<Value> {
    let (messages, tools) = sample_transcript();
    let cwd = std::env::current_dir()
        .map(|path| path.display().to_string())
        .unwrap_or_default();
    let home = std::env::var("HOME").ok();
    vec![
        json!({
            "type": "host.meta", "protocol": 2, "version": env!("CARGO_PKG_VERSION"), "cwd": cwd, "home": home,
            "sessionId": SESSION, "sessionName": "demo", "settings": { "reducedMotion": false, "hover": true },
            "startup": { "reason": "startup", "hasMessages": true }, "permissionMode": "workspace"
        }),
        json!({
            "type": "host.commands",
            "commands": [
                { "name": "compact", "description": "Compact the conversation", "source": "builtin" },
                { "name": "help", "description": "Show commands", "source": "builtin" },
                { "name": "model", "description": "Pick a model", "source": "builtin" },
                { "name": "effort", "description": "Thinking level", "source": "builtin" },
                { "name": "resume", "description": "Resume a session", "source": "builtin" },
                { "name": "hotkeys", "description": "Keyboard shortcuts", "source": "builtin" },
                { "name": "quit", "aliases": ["exit"], "description": "Exit", "source": "builtin" }
            ]
        }),
        json!({
            "type": "host.footer", "branch": "main", "providerCount": 1,
            "statuses": [{ "key": "octocode-demo", "text": "demo mode", "tone": "accent" }],
            "state": {
                "model": "demo-model", "thinking": "medium", "cwd": cwd, "home": home, "compactions": 0,
                "context": { "percent": 12.0, "window": 200000 },
                "contextAlarmAt": 81.0, "cachedPercent": 33,
                "usage": { "input": 12000, "cacheRead": 4000, "output": 900, "cost": 0.42, "unpriced": false },
                "chip": { "icon": "", "mode": "workspace", "counters": "", "key": "shift+tab" }
            }
        }),
        json!({
            "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 0.0,
            "snapshot": {
                "sessionId": SESSION, "streaming": false, "steering": [], "followUp": [], "receipts": [],
                "capabilities": ["prompt", "steer", "followUp", "abort", "answer", "setModel", "setThinking"],
                "messages": messages, "tools": tools,
                "activities": [{ "id": "a1", "kind": "notice", "at": 3.0, "source": "live",
                    "text": "Demo mode: no host is connected; replies are scripted.", "data": { "level": "info" } }],
                "model": { "provider": "demo", "id": "demo-model", "name": "Demo Model", "input": ["text"],
                    "thinkingLevel": "medium", "thinkingLevels": ["off", "low", "medium", "high"] },
                "models": [
                    { "provider": "demo", "id": "demo-model", "name": "Demo Model", "billing": "metered", "contextWindow": 200000 },
                    { "provider": "demo", "id": "demo-fast", "name": "Demo Fast", "billing": "plan", "contextWindow": 128000 }
                ],
                "usage": { "metered": 0.42, "planEstimate": 0.0, "unpriced": 0, "contextPercent": 12.0, "contextWindow": 200000 },
                "phase": { "state": "idle" }
            }
        }),
    ]
}

/// The demo's frames with the sample transcript repeated `copies` times (two messages and three tools a copy, each with
/// its own ids and order): a long session for measurements.
#[cfg(test)]
pub fn long_session_frames(copies: usize) -> Vec<Value> {
    let (messages, tools) = sample_transcript();
    let mut all_messages = Vec::new();
    let mut all_tools = Vec::new();
    for copy in 0..copies {
        let order = |value: &Value| value["order"].as_u64().unwrap_or(0) + 5 * copy as u64;
        for message in messages.as_array().into_iter().flatten() {
            let mut message = message.clone();
            message["order"] = json!(order(&message));
            message["id"] = json!(format!("{}-{copy}", message["id"].as_str().unwrap_or("m")));
            all_messages.push(message);
        }
        for tool in tools.as_array().into_iter().flatten() {
            let mut tool = tool.clone();
            tool["order"] = json!(order(&tool));
            tool["toolCallId"] = json!(format!(
                "{}-{copy}",
                tool["toolCallId"].as_str().unwrap_or("t")
            ));
            all_tools.push(tool);
        }
    }
    let mut frames = initial_frames();
    if let Some(snapshot) = frames.last_mut() {
        snapshot["snapshot"]["messages"] = Value::Array(all_messages);
        snapshot["snapshot"]["tools"] = Value::Array(all_tools);
    }
    frames
}

struct DemoHost {
    sequence: u64,
    order: u64,
    runs: u64,
    actions: mpsc::Sender<Action>,
}

impl DemoHost {
    async fn send(&self, value: Value) {
        let _ = self.actions.send(decode(value)).await;
    }

    async fn event(&mut self, event: Value) {
        self.sequence += 1;
        self.send(json!({ "type": "event", "protocolVersion": 1, "cursor": cursor(self.sequence), "at": 0.0, "event": event }))
            .await;
    }

    async fn respond(&self, id: &str, data: Value) {
        self.send(json!({ "type": "response", "id": id, "ok": true, "data": data }))
            .await;
    }

    async fn reply(&mut self, prompt: &str) {
        self.runs += 1;
        let run = format!("run-{}", self.runs);
        let user = format!("u{}", self.runs);
        let assistant = format!("r{}", self.runs);
        self.order += 1;
        let user_order = self.order;
        self.event(json!({ "type": "message.started", "message": {
            "id": user, "role": "user", "text": prompt, "complete": true, "order": user_order,
            "content": [{ "id": "c", "type": "text", "text": prompt }] } }))
            .await;
        self.event(json!({ "type": "run.started", "runId": run }))
            .await;
        self.order += 1;
        let order = self.order;
        self.event(json!({ "type": "message.started", "message": {
            "id": assistant, "role": "assistant", "text": "", "complete": false, "order": order, "status": "streaming",
            "content": [{ "id": "c", "type": "text", "text": "" }] } }))
        .await;
        let reply = format!(
            "You said: *{prompt}*\n\nThis demo host streams a reply line by line.\n- try `/model`\n- try `ctrl+o`\n"
        );
        let mut sent = String::new();
        for word in reply.split_inclusive(' ') {
            tokio::time::sleep(Duration::from_millis(25)).await;
            self.event(
                json!({ "type": "message.delta", "messageId": assistant, "delta": word,
                "block": { "index": 0, "length": js_length(&sent) } }),
            )
            .await;
            sent.push_str(word);
        }
        self.event(json!({ "type": "message.completed", "message": {
            "id": assistant, "role": "assistant", "text": sent, "complete": true, "order": order, "status": "completed",
            "content": [{ "id": "c", "type": "text", "text": sent }] } }))
        .await;
        self.event(json!({ "type": "run.settled", "runId": run, "aborted": false }))
            .await;
    }

    async fn handle(&mut self, frame: ClientFrame) {
        match frame {
            ClientFrame::Hello { .. } | ClientFrame::Resync { .. } => {
                for value in initial_frames() {
                    self.send(value).await;
                }
                self.sequence = 0;
                self.order = 10;
            }
            ClientFrame::App { id, command } => {
                self.respond(&id, json!({ "id": id, "status": "accepted" }))
                    .await;
                if let CommandBody::SetModel {
                    provider, model_id, ..
                } = command.body
                {
                    self.event(json!({ "type": "session.model", "model": {
                        "provider": provider, "id": model_id, "name": model_id, "input": ["text"] } }))
                    .await;
                }
            }
            ClientFrame::Submit { id, text, .. } => {
                if let Some(outcome) = text
                    .starts_with('/')
                    .then(|| slash_outcome(&text))
                    .flatten()
                {
                    self.respond(&id, outcome).await;
                } else if text.trim().is_empty() {
                    self.respond(&id, json!({ "kind": "editor", "text": "" }))
                        .await;
                } else {
                    self.respond(&id, json!({ "kind": "sent" })).await;
                    self.reply(&text).await;
                }
            }
            ClientFrame::Rpc { id, command } => {
                let data = match command {
                    RpcCommand::GetAvailableThinkingLevels => {
                        json!({ "levels": ["off", "low", "medium", "high"] })
                    }
                    _ => json!({}),
                };
                self.respond(&id, data).await;
            }
            ClientFrame::SessionsList { id, .. } => {
                self.respond(&id, json!({ "sessions": [{
                    "path": "/tmp/demo.jsonl", "id": "s1", "cwd": "/tmp", "name": "Earlier demo session",
                    "created": "2026-12-01T10:00:00.000Z", "modified": "2026-12-01T11:00:00.000Z",
                    "messageCount": 12, "firstMessage": "hello" }] }))
                .await;
            }
            ClientFrame::PermissionCycle { id } => {
                self.respond(&id, json!({ "changed": false })).await;
            }
            // Every other request gets an empty answer, and a notification none, so a new frame or field needs no
            // change here.
            other => {
                if let Some(id) = other.request_id().map(str::to_string) {
                    self.respond(&id, json!({})).await;
                }
            }
        }
    }
}

/// Starts the demo host; returns its bounded frame sender (the same shape as the socket transport).
pub fn spawn(actions: mpsc::Sender<Action>) -> mpsc::Sender<ClientFrame> {
    let (tx, mut rx) = mpsc::channel::<ClientFrame>(1024);
    tokio::spawn(async move {
        let mut host = DemoHost {
            sequence: 0,
            order: 10,
            runs: 0,
            actions,
        };
        while let Some(frame) = rx.recv().await {
            host.handle(frame).await;
        }
    });
    tx
}

/// The initial frames as actions (for tests and the first draw).
#[cfg(test)]
pub fn initial_actions() -> Vec<Action> {
    initial_frames().into_iter().map(decode).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::SubmitIntent;
    use crate::store::{Effect, Store, reduce};

    /// Sends what `store` asked for to the demo host and reduces what comes back, until the host is quiet.
    async fn round_trip(store: &mut Store, effects: Vec<Effect>) -> Vec<Effect> {
        let (tx, mut rx) = mpsc::channel(64);
        let host = spawn(tx);
        for effect in effects {
            if let Effect::Send(frame) = effect {
                let _ = host.send(frame).await;
            }
        }
        let mut out = Vec::new();
        while let Ok(Some(action)) =
            tokio::time::timeout(Duration::from_millis(300), rx.recv()).await
        {
            out.extend(reduce(store, action));
        }
        out
    }

    #[tokio::test]
    async fn the_demo_host_answers_hello_slash_lines_and_prompts() {
        let mut store = Store::new();
        store.app.demo = true;
        let hello = reduce(&mut store, Action::Connected);
        round_trip(&mut store, hello).await;
        assert_eq!(store.session.session_id, SESSION);
        assert!(!store.session.commands.is_empty());

        // A `/` line gets the slash table's outcome: `/model` opens the picker.
        let id = store.requests.issue(crate::store::Purpose::Submit {
            label: "/model".to_string(),
            draft: None,
        });
        let model = vec![Effect::Send(ClientFrame::Submit {
            id,
            text: "/model".to_string(),
            intent: SubmitIntent::Send,
            next_steps: false,
        })];
        round_trip(&mut store, model).await;
        assert!(
            store
                .overlay
                .is_open(&crate::store::OverlayKind::ModelPicker)
        );

        // A prompt streams a reply.
        store.editor.set_text("hello");
        let prompt = reduce(
            &mut store,
            Action::Submit(crate::store::SubmitKind::Default),
        );
        round_trip(&mut store, prompt).await;
        assert!(store.transcript.cells().iter().any(|cell| {
            cell.message().is_some_and(|message| {
                message.role == "assistant" && message.text.contains("hello")
            })
        }));

        // `/quit` exits.
        store.editor.set_text("/quit");
        let quit = reduce(
            &mut store,
            Action::Submit(crate::store::SubmitKind::Default),
        );
        let effects = round_trip(&mut store, quit).await;
        assert!(store.app.quit, "{effects:?}");
    }
}
