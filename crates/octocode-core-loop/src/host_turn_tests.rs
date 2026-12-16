//! The turn sequencing of a host-backed run against a fake host: input commits, steering and follow-up points, the
//! turn boundary, acknowledged events and cancel. Each test names the TypeScript test it mirrors.
//!
//! Mirrors (file: title):
//! - agent-loop.test.ts: should emit events with AgentMessage types (event order and message events for every role)
//! - agent-loop.test.ts: should inject queued messages after all tool calls complete (steer mid-batch)
//! - agent-loop.test.ts: runs finishTurn after tool-result messages and before turn_end
//! - agent-loop.test.ts: action:end skips queue polling and next-turn preparation
//! - agent-loop.test.ts: honors cancellation from finishTurn before scheduling another provider request
//! - agent-loop.test.ts: makes exactly one context-only request when no natural request satisfies continuation
//! - agent-loop.test.ts: adds a continue decision's messages to the next request's context
//! - agent-loop.test.ts: picks up steering queued during prepareNextTurn before the next request
//! - agent-loop.test.ts: persists retained context without sampling when all user input is blocked (turn.begin stop)
//! - agent-loop.test.ts: agentLoop failures: ends the stream with an error message instead of an unhandled rejection
//! - agentLoopContinue with AgentMessage: should continue from existing context without emitting user message events
//! - abort-ends-turn.test.ts: commits queued steering and ends with an aborted reply, preparing and sending no request
//! - listener-abort.test.ts: a stalled listener of a streaming delta does not hold cancellation
//! - loop-edge-regressions.test.ts: steering is polled before follow-ups; follow-ups only when nothing else is left
//! - agent.test.ts: steering and follow-up queues deliver one at a time or all at once

#![allow(clippy::field_reassign_with_default)]

use crate::host_turn_sim::{
    Act, Handler, Script, Sim, assistant_message, chunk, event_payloads, later, model_reply,
    recorded_messages, tool_ok, tool_use, user,
};
use octocode_core_contracts::host::{HostPort, HostTurns, InputKind};
use octocode_core_contracts::messages::QueueDrainMode;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn begin_payloads(sim: &Sim) -> Vec<Value> {
    sim.tl
        .calls_of(HostPort::TurnBegin)
        .into_iter()
        .map(|call| call.payload)
        .collect()
}

fn pending(payload: &Value) -> Vec<String> {
    payload["pendingInput"]
        .as_array()
        .map(|messages| {
            messages
                .iter()
                .map(|m| m["content"].as_str().unwrap_or("").to_owned())
                .collect()
        })
        .unwrap_or_default()
}

fn slow_model(ms: u64) -> Script {
    Script {
        model: Box::new(move |_, _| vec![later(ms, Act::Reply(model_reply("done", &[], "stop")))]),
        ..Script::default()
    }
}

#[tokio::test]
async fn a_plain_run_announces_every_message_in_order_and_ends_with_all_new_messages() {
    let mut script = Script {
        model: Box::new(|n, _| {
            vec![Act::Reply(if n == 0 {
                tool_use(&[("a", "read", json!({}))])
            } else {
                model_reply("done", &[], "stop")
            })]
        }),
        ..Script::default()
    };
    script.execute = Box::new(|_| vec![Act::Reply(tool_ok("body"))]);
    let mut sim = Sim::new(script);
    let (summary, events) = sim.run(Sim::host_turns(vec![user("go")])).await;
    let labels = sim.tl.labels();
    let seen: Vec<&str> = labels
        .iter()
        .map(String::as_str)
        .filter(|l| {
            l.starts_with("ev:")
                || l.starts_with("begin:")
                || l.starts_with("finish:")
                || *l == "model"
                || *l == "turn.poll"
                || *l == "turn.prepare"
        })
        .collect();
    // The order of `runLoop`: finish, `turn_end` to the listeners, then the polls; a later turn is prepared, then
    // starts, then commits its input.
    assert_eq!(
        seen,
        [
            "ev:agent_start",
            "ev:turn_start",
            "begin:1",
            "ev:message_start:user",
            "ev:message_end:user",
            "model",
            "ev:message_start:assistant",
            "ev:message_end:assistant",
            "ev:tool_execution_start:a",
            "ev:tool_execution_end:a",
            "ev:message_start:toolResult",
            "ev:message_end:toolResult",
            "finish:1",
            "ev:turn_end",
            "turn.poll",
            "turn.prepare",
            "ev:turn_start",
            "begin:2",
            "model",
            "ev:message_start:assistant",
            "ev:message_end:assistant",
            "finish:2",
            "ev:turn_end",
            "turn.poll",
            "ev:agent_end",
        ]
    );
    assert!(
        event_payloads(&sim.tl, "agent_end")[0]
            .get("messages")
            .is_none()
    );
    let recorded = recorded_messages(&sim.tl);
    let roles: Vec<&str> = recorded
        .iter()
        .map(|m| m["role"].as_str().unwrap())
        .collect();
    assert_eq!(roles, ["user", "assistant", "toolResult", "assistant"]);
    let turn_end = &event_payloads(&sim.tl, "turn_end")[0];
    assert_eq!(turn_end["toolCallIds"][0], "a");
    assert!(turn_end.get("message").is_none() && turn_end.get("toolResults").is_none());
    assert_eq!(summary.requests, 2);
    assert_eq!(summary.text, "done");
    assert_eq!(summary.usage.total_tokens, 30);
    assert!(events.iter().any(|e| matches!(
        e,
        octocode_core_contracts::events::AgentLoopEvent::AgentSettled { turns: 2, .. }
    )));
}

#[tokio::test]
async fn streamed_chunks_become_message_start_update_and_end_events() {
    let partial = json!({ "role": "assistant", "content": [{ "type": "text", "text": "He" }] });
    let script = Script {
        model: Box::new(move |_, _| {
            vec![
                chunk(
                    json!({ "type": "start", "partial": { "role": "assistant", "content": [] } }),
                ),
                chunk(
                    json!({ "type": "text_delta", "contentIndex": 0, "delta": "He", "partial": partial }),
                ),
                Act::Reply(model_reply("Hello", &[], "stop")),
            ]
        }),
        ..Script::default()
    };
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let at = |label: &str| sim.tl.at(label);
    assert!(
        at("ev:message_start:assistant") < at("ev:message_update")
            && at("ev:message_update") < at("ev:message_end:assistant")
    );
    let update = &event_payloads(&sim.tl, "message_update")[0];
    assert_eq!(update["assistantMessageEvent"]["type"], "text_delta");
    assert_eq!(
        update["assistantMessageEvent"]["partial"]["content"][0]["text"],
        "He"
    );
    // The streaming message is the delta's own `partial`: it crosses the bridge once.
    assert!(update.get("message").is_none(), "{update}");
    assert_eq!(
        sim.tl.count("ev:message_start:assistant"),
        1,
        "the final message is not announced twice"
    );
}

#[tokio::test]
async fn the_loop_waits_for_the_host_to_acknowledge_each_event_before_it_goes_on() {
    let mut script = Script::default();
    script.event = Box::new(|call| {
        if call.payload["event"]["type"] == "turn_start" {
            vec![later(90, Act::Reply(json!({})))]
        } else {
            vec![Act::Reply(json!({}))]
        }
    });
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let gap = sim.tl.time_of("begin:1") - sim.tl.time_of("ev:turn_start");
    assert!(
        gap >= Duration::from_millis(80),
        "turn.begin waited for the turn_start ack: {gap:?}"
    );
    let acks: Vec<bool> = sim
        .tl
        .calls_of(HostPort::Event)
        .iter()
        .map(|call| call.payload["ack"] == true)
        .collect();
    assert!(
        acks.iter().all(|ack| *ack),
        "nothing was released without a cancel"
    );
}

/// A script that streams `count` text deltas after the start, and has the host answer events with `event`.
fn streaming(count: usize, event: Handler<Vec<Act>>) -> Script {
    let partial = json!({ "role": "assistant", "content": [] });
    Script {
        model: Box::new(move |_, _| {
            let mut chunks = vec![chunk(json!({ "type": "start", "partial": partial }))];
            chunks.extend((0..count).map(|_| {
                chunk(
                    json!({ "type": "text_delta", "contentIndex": 0, "delta": "x", "partial": partial }),
                )
            }));
            chunks.push(Act::Reply(model_reply("done", &[], "stop")));
            chunks
        }),
        event,
        ..Script::default()
    }
}

fn updates(sim: &Sim) -> Vec<bool> {
    sim.tl
        .calls_of(HostPort::Event)
        .iter()
        .filter(|call| call.payload["event"]["type"] == "message_update")
        .map(|call| call.payload["ack"] == true)
        .collect()
}

#[tokio::test]
async fn streaming_deltas_go_unacknowledged_and_every_sixty_fourth_is_awaited() {
    let mut sim = Sim::new(streaming(200, Box::new(|_| vec![Act::Reply(json!({}))])));
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let acks = updates(&sim);
    assert_eq!(acks.len(), 200);
    let awaited: Vec<usize> = (0..acks.len()).filter(|i| acks[*i]).collect();
    assert_eq!(awaited, vec![63, 127, 191], "the host's queue is bounded");
    // The message end is awaited, so it comes after every delta the host queued.
    let labels = sim.tl.labels();
    let last_delta = labels.iter().rposition(|l| l == "ev:message_update");
    assert!(last_delta < Some(sim.tl.at("ev:message_end:assistant")));
}

#[tokio::test]
async fn a_stalled_listener_of_an_awaited_delta_does_not_hold_a_cancel() {
    // The listener of an awaited message_update never answers.
    let mut script = streaming(
        70,
        Box::new(|call| {
            if call.payload["event"]["type"] == "message_update" && call.payload["ack"] == true {
                vec![Act::Silent]
            } else {
                vec![Act::Reply(json!({}))]
            }
        }),
    );
    script.on_cancel = Box::new(|label| {
        if label == "model" {
            vec![Act::Reply(json!({
                "message": assistant_message("", &[], "aborted"),
                "normalized": { "text": "", "toolCalls": [], "stopReason": "aborted", "errorMessage": "aborted",
                    "usage": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0 } }
            }))]
        } else {
            Vec::new()
        }
    });
    let mut sim = Sim::new(script);
    let (tl, cancel) = (sim.tl.clone(), sim.cancel.clone());
    tokio::spawn(async move {
        while !tl.calls_of(HostPort::Event).iter().any(|call| {
            call.payload["event"]["type"] == "message_update" && call.payload["ack"] == true
        }) {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        cancel.cancel();
    });
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(summary.cancelled);
    assert!(sim.tl.has("ev:agent_end"));
}

#[tokio::test]
async fn turn_begin_can_stop_the_run_and_replace_the_input_it_commits() {
    let mut script = Script::default();
    script.begin = Box::new(
        |_| json!({ "proceed": false, "stop": { "reason": "blocked by a hook" }, "messages": [user("retained")] }),
    );
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("original")])).await;
    assert_eq!(sim.tl.count("model"), 0, "no request is made");
    let started = event_payloads(&sim.tl, "message_start");
    assert_eq!(started.len(), 1);
    assert_eq!(
        started[0]["message"]["content"], "retained",
        "the host's batch replaces the pending input"
    );
    assert!(sim.tl.at("ev:message_end:user") < sim.tl.at("ev:agent_end"));
    assert_eq!(sim.tl.count("finish:1"), 0);

    // A reply without `messages` keeps the pending input.
    let mut sim = Sim::new(Script::default());
    sim.run(Sim::host_turns(vec![user("kept")])).await;
    assert_eq!(
        event_payloads(&sim.tl, "message_start")[0]["message"]["content"],
        "kept"
    );
}

#[tokio::test]
async fn a_stopped_run_commits_nothing_when_it_was_cancelled() {
    let mut script = Script::default();
    script.begin = Box::new(
        |_| json!({ "proceed": true, "stop": { "reason": "stop" }, "messages": [user("x")] }),
    );
    let mut sim = Sim::new(script);
    sim.cancel.cancel();
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(!sim.tl.has("ev:message_start:user"));
    assert!(sim.tl.has("ev:agent_end"));
}

#[tokio::test]
async fn a_request_on_an_already_cancelled_run_is_not_sent() {
    let mut sim = Sim::new(Script::default());
    sim.cancel.cancel();
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(summary.cancelled);
    assert_eq!(sim.tl.count("model"), 0);
    assert_eq!(
        begin_payloads(&sim)[0]["aborted"],
        true,
        "the host does not prepare a next turn"
    );
    // Input is committed, the turn ends with an aborted assistant message and the run ends.
    let ended = event_payloads(&sim.tl, "message_end");
    assert_eq!(ended.last().unwrap()["message"]["stopReason"], "aborted");
    assert!(sim.tl.at("ev:message_end:assistant") < sim.tl.at("finish:1"));
    assert!(sim.tl.at("finish:1") < sim.tl.at("ev:turn_end"));
    assert!(sim.tl.at("ev:turn_end") < sim.tl.at("ev:agent_end"));
}

#[tokio::test]
async fn a_cancel_during_streaming_ends_the_turn_with_the_providers_aborted_reply() {
    let mut script = Script {
        model: Box::new(|_, _| {
            vec![chunk(
                json!({ "type": "start", "partial": { "role": "assistant", "content": [] } }),
            )]
        }),
        ..Script::default()
    };
    script.on_cancel = Box::new(|label| {
        if label == "model" {
            vec![later(
                10,
                Act::Reply(json!({
                    "message": assistant_message("partial", &[], "aborted"),
                    "normalized": { "text": "partial", "toolCalls": [], "stopReason": "aborted",
                        "usage": { "input": 3, "output": 1, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 4 } }
                })),
            )]
        } else {
            Vec::new()
        }
    });
    let mut sim = Sim::new(script);
    let (tl, cancel) = (sim.tl.clone(), sim.cancel.clone());
    tokio::spawn(async move {
        tl.wait_for("ev:message_start:assistant").await;
        cancel.cancel();
    });
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    let end = event_payloads(&sim.tl, "message_end");
    assert_eq!(
        end.last().unwrap()["message"]["content"][0]["text"],
        "partial"
    );
    assert_eq!(summary.requests, 1);
    assert_eq!(sim.tl.count("model"), 1);
    assert!(sim.tl.at("finish:1") < sim.tl.at("ev:agent_end"));
}

#[tokio::test]
async fn a_cancelled_request_the_host_never_answers_ends_with_what_was_streamed() {
    let script = Script {
        model: Box::new(|_, _| {
            vec![chunk(
                json!({ "type": "start", "partial": { "role": "assistant", "content": [{ "type": "text", "text": "par" }] } }),
            )]
        }),
        ..Script::default()
    };
    let mut sim = Sim::new(script);
    let (tl, cancel) = (sim.tl.clone(), sim.cancel.clone());
    tokio::spawn(async move {
        tl.wait_for("ev:message_start:assistant").await;
        cancel.cancel();
    });
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let end = event_payloads(&sim.tl, "message_end");
    let message = &end.last().unwrap()["message"];
    assert_eq!(message["stopReason"], "aborted");
    assert_eq!(message["content"][0]["text"], "par");
}

#[tokio::test]
async fn a_delta_sent_without_its_partial_is_announced_without_a_message() {
    let script = Script {
        model: Box::new(|_, _| {
            vec![
                chunk(
                    json!({ "type": "start", "partial": { "role": "assistant", "content": [] } }),
                ),
                chunk(json!({ "type": "text_delta", "contentIndex": 0, "delta": "He" })),
                Act::Reply(model_reply("He", &[], "stop")),
            ]
        }),
        ..Script::default()
    };
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let update = &event_payloads(&sim.tl, "message_update")[0];
    assert_eq!(
        update["assistantMessageEvent"],
        json!({ "type": "text_delta", "contentIndex": 0, "delta": "He" })
    );
    // The host keeps the message for its own delta: none crosses back.
    assert!(update.get("message").is_none(), "{update}");
}

#[tokio::test]
async fn a_cancel_the_host_never_answers_appends_deltas_sent_without_a_partial() {
    let script = Script {
        model: Box::new(|_, _| {
            vec![
                chunk(
                    json!({ "type": "start", "partial": { "role": "assistant", "content": [{ "type": "text", "text": "par" }] } }),
                ),
                chunk(json!({ "type": "text_delta", "contentIndex": 0, "delta": "tial" })),
            ]
        }),
        ..Script::default()
    };
    let mut sim = Sim::new(script);
    let (tl, cancel) = (sim.tl.clone(), sim.cancel.clone());
    tokio::spawn(async move {
        tl.wait_for("ev:message_update").await;
        cancel.cancel();
    });
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let end = event_payloads(&sim.tl, "message_end");
    let message = &end.last().unwrap()["message"];
    assert_eq!(message["stopReason"], "aborted");
    assert_eq!(message["content"][0]["text"], "partial");
}

#[tokio::test]
async fn a_cancel_the_host_never_answers_keeps_every_delta_it_streamed() {
    let script = Script {
        model: Box::new(|_, _| {
            let empty = json!({ "role": "assistant", "content": [] });
            let thinking =
                json!({ "role": "assistant", "content": [{ "type": "thinking", "thinking": "" }] });
            vec![
                chunk(json!({ "type": "start", "partial": empty })),
                chunk(json!({ "type": "thinking_start", "contentIndex": 0, "partial": thinking })),
                chunk(json!({ "type": "thinking_delta", "contentIndex": 0, "delta": "hm" })),
                chunk(json!({ "type": "thinking_delta", "contentIndex": 0, "delta": "m" })),
                // A block whose start came without its partial is opened by its first delta.
                chunk(json!({ "type": "text_start", "contentIndex": 1 })),
                chunk(json!({ "type": "text_delta", "contentIndex": 1, "delta": "Hel" })),
                chunk(json!({ "type": "text_delta", "contentIndex": 1, "delta": "lo" })),
            ]
        }),
        ..Script::default()
    };
    let mut sim = Sim::new(script);
    let (tl, cancel) = (sim.tl.clone(), sim.cancel.clone());
    tokio::spawn(async move {
        // The script's chunks are all queued: the stream reads them before it gives up on a reply.
        tl.wait_for("ev:message_update").await;
        cancel.cancel();
    });
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let end = event_payloads(&sim.tl, "message_end");
    let message = &end.last().unwrap()["message"];
    assert_eq!(message["stopReason"], "aborted");
    assert_eq!(
        message["content"],
        json!([{ "type": "thinking", "thinking": "hmm" }, { "type": "text", "text": "Hello" }])
    );
}

#[tokio::test]
async fn steering_queued_during_the_final_turn_starts_another_turn() {
    let mut sim = Sim::new(slow_model(80));
    let (queues, tl) = (sim.queues.clone(), sim.tl.clone());
    tokio::spawn(async move {
        tl.wait_for("model").await;
        queues.push_steer("also run the tests".to_owned());
    });
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(sim.tl.count("model"), 2);
    let begins = begin_payloads(&sim);
    assert_eq!(pending(&begins[1]), ["also run the tests"]);
    assert_eq!(begins[1]["kind"], "steer");
    assert_eq!(begins[1]["first"], false);
}

#[tokio::test]
async fn steering_queued_mid_batch_waits_for_the_whole_batch_and_follows_its_results() {
    let mut script = Script {
        model: Box::new(|n, _| {
            vec![Act::Reply(if n == 0 {
                tool_use(&[("a", "read", json!({})), ("b", "read", json!({}))])
            } else {
                model_reply("done", &[], "stop")
            })]
        }),
        ..Script::default()
    };
    script.execute = Box::new(|call| {
        let ms = if call.payload["toolCallId"] == "a" {
            120
        } else {
            10
        };
        vec![later(ms, Act::Reply(tool_ok("ok")))]
    });
    let mut sim = Sim::new(script);
    let (queues, tl) = (sim.queues.clone(), sim.tl.clone());
    tokio::spawn(async move {
        tl.wait_for("exec:b").await;
        queues.push_steer("change course".to_owned());
    });
    sim.run(Sim::host_turns(vec![user("go")])).await;
    // Both calls finished and were reported before the steering message was committed.
    assert_eq!(
        sim.tl.calls_of(HostPort::TurnFinish)[0].payload["toolCallIds"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(sim.tl.at("ev:message_end:toolResult") < sim.tl.at("begin:2"));
    assert_eq!(pending(&begin_payloads(&sim)[1]), ["change course"]);
}

#[tokio::test]
async fn a_follow_up_starts_a_turn_only_once_the_run_would_settle_and_after_steering() {
    let mut sim = Sim::new(slow_model(60));
    let (queues, tl) = (sim.queues.clone(), sim.tl.clone());
    tokio::spawn(async move {
        tl.wait_for("model").await;
        queues.push_follow_up("then summarize".to_owned());
        queues.push_steer("first this".to_owned());
    });
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let begins = begin_payloads(&sim);
    assert_eq!(begins.len(), 3);
    assert_eq!(
        (pending(&begins[1]), begins[1]["kind"].clone()),
        (vec!["first this".to_owned()], json!("steer"))
    );
    assert_eq!(
        (pending(&begins[2]), begins[2]["kind"].clone()),
        (vec!["then summarize".to_owned()], json!("followUp"))
    );
    assert_eq!(sim.tl.count("model"), 3);
}

#[tokio::test]
async fn a_follow_up_is_not_delivered_to_a_cancelled_run() {
    let mut sim = Sim::new(slow_model(60));
    sim.queues.push_follow_up("later".to_owned());
    let (tl, cancel) = (sim.tl.clone(), sim.cancel.clone());
    tokio::spawn(async move {
        tl.wait_for("model").await;
        cancel.cancel();
    });
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(
        begin_payloads(&sim)
            .iter()
            .all(|b| !pending(b).contains(&"later".to_owned()))
    );
}

#[tokio::test]
async fn steering_drains_one_at_a_time_or_all_at_once_by_the_queues_mode() {
    let queue_three = |sim: &Sim| {
        for text in ["s1", "s2", "s3"] {
            sim.queues.push_steer(text.to_owned());
        }
    };
    let mut all = Sim::with_queues(Script::default(), QueueDrainMode::All, QueueDrainMode::All);
    queue_three(&all);
    all.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(pending(&begin_payloads(&all)[0]), ["go", "s1", "s2", "s3"]);
    assert_eq!(all.tl.count("model"), 1);

    let mut one = Sim::with_queues(Script::default(), QueueDrainMode::One, QueueDrainMode::One);
    queue_three(&one);
    one.run(Sim::host_turns(vec![user("go")])).await;
    let begins = begin_payloads(&one);
    assert_eq!(pending(&begins[0]), ["go", "s1"]);
    assert_eq!(pending(&begins[1]), ["s2"]);
    assert_eq!(pending(&begins[2]), ["s3"]);
    assert_eq!(one.tl.count("model"), 3, "one message per turn");
}

#[tokio::test]
async fn queues_the_host_owns_answer_at_turn_finish_and_go_before_the_runtimes() {
    let mut script = slow_model(60);
    let mut finishes = 0;
    script.finish = Box::new(move |_| {
        finishes += 1;
        match finishes {
            1 => {
                json!({ "continue": true, "steering": [user("host steer")], "followUps": [user("host follow-up")] })
            }
            _ => json!({ "continue": true }),
        }
    });
    let mut sim = Sim::new(script);
    sim.queues.push_steer("runtime steer".to_owned());
    // The runtime's initial poll takes the queue at start; queue again during the first request.
    let (queues, tl) = (sim.queues.clone(), sim.tl.clone());
    tokio::spawn(async move {
        tl.wait_for("model").await;
        queues.push_steer("runtime late".to_owned());
        queues.push_follow_up("runtime follow-up".to_owned());
    });
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let begins = begin_payloads(&sim);
    assert_eq!(pending(&begins[0]), ["go", "runtime steer"]);
    // Both queues hold something after turn 1: the host's goes first, the runtime's waits for the next poll.
    assert_eq!(pending(&begins[1]), ["host steer"]);
    assert_eq!(pending(&begins[2]), ["runtime late"]);
    // Follow-ups: the host's, then the runtime's.
    assert_eq!(
        (pending(&begins[3]), begins[3]["kind"].clone()),
        (vec!["host follow-up".to_owned()], json!("followUp"))
    );
    assert_eq!(pending(&begins[4]), ["runtime follow-up"]);
}

#[tokio::test]
async fn a_turn_boundary_can_end_the_run_add_messages_or_ask_for_one_more_turn() {
    // End: no queue is polled and no next turn is prepared.
    let mut script = slow_model(60);
    script.finish = Box::new(|_| json!({ "continue": false }));
    let mut sim = Sim::new(script);
    let (queues, tl) = (sim.queues.clone(), sim.tl.clone());
    tokio::spawn(async move {
        tl.wait_for("model").await;
        queues.push_steer("never delivered".to_owned());
    });
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(sim.tl.count("begin:2"), 0);
    assert!(sim.queues.has_steering(), "the queue was left alone");
    assert!(sim.tl.at("ev:turn_end") < sim.tl.at("ev:agent_end"));

    // Explicit continuation: exactly one context-only turn.
    let mut script = Script::default();
    let mut n = 0;
    script.finish = Box::new(move |_| {
        n += 1;
        json!({ "continue": true, "explicit": n == 1 })
    });
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(sim.tl.count("model"), 2);
    assert_eq!(pending(&begin_payloads(&sim)[1]), Vec::<String>::new());

    // Boundary messages join the next request's input.
    let mut script = Script::default();
    let mut n = 0;
    script.finish = Box::new(move |_| {
        n += 1;
        if n == 1 {
            json!({ "continue": true, "messages": [user("remember this")] })
        } else {
            json!({ "continue": true })
        }
    });
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(pending(&begin_payloads(&sim)[1]), ["remember this"]);
}

#[tokio::test]
async fn a_cancel_raised_while_the_turn_boundary_runs_ends_the_run_before_another_request() {
    let script = Script {
        model: Box::new(|n, _| {
            vec![Act::Reply(if n == 0 {
                tool_use(&[("a", "read", json!({}))])
            } else {
                model_reply("never", &[], "stop")
            })]
        }),
        ..Script::default()
    };
    let mut sim = Sim::new(script);
    // The host's turn.finish handler raises the cancel while it answers.
    let cancel = sim.cancel.clone();
    sim.script_mut().finish = Box::new(move |_| {
        cancel.cancel();
        json!({ "continue": true })
    });
    // No second request is sent for a run cancelled at its turn boundary.
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(sim.tl.count("model"), 1);
}

#[tokio::test]
async fn a_continued_run_commits_no_prompt_and_a_follow_up_kind_is_passed_to_the_host() {
    let mut sim = Sim::new(Script::default());
    let mut turns = Sim::host_turns(Vec::new());
    turns.continue_from_context = Some(true);
    sim.run(turns).await;
    assert_eq!(
        sim.tl.count("ev:message_start:user"),
        0,
        "nothing is announced for existing context"
    );
    assert_eq!(sim.tl.count("model"), 1);
    assert_eq!(begin_payloads(&sim)[0]["first"], true);

    let mut sim = Sim::new(Script::default());
    let mut turns = Sim::host_turns(vec![user("next")]);
    turns.input_kind = Some(InputKind::FollowUp);
    sim.run(turns).await;
    assert_eq!(begin_payloads(&sim)[0]["kind"], "followUp");
}

#[tokio::test]
async fn a_failing_model_request_or_listener_ends_the_run_with_a_failure_message() {
    let script = Script {
        model: Box::new(|_, _| vec![Act::Fail("provider exploded")]),
        ..Script::default()
    };
    let mut sim = Sim::new(script);
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(summary.error.as_deref(), Some("provider exploded"));
    let recorded = recorded_messages(&sim.tl);
    assert_eq!(recorded.len(), 2, "the input and the failure message");
    assert_eq!(recorded[1]["stopReason"], "error");
    assert_eq!(recorded[1]["errorMessage"], "provider exploded");

    let mut script = Script::default();
    script.event = Box::new(|call| {
        if call.payload["event"]["type"] == "message_end"
            && call.payload["event"]["message"]["role"] == "assistant"
        {
            vec![Act::Fail("listener threw")]
        } else {
            vec![Act::Reply(json!({}))]
        }
    });
    let mut sim = Sim::new(script);
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(summary.error.as_deref(), Some("listener threw"));
    assert_eq!(
        sim.tl.count("finish:1"),
        0,
        "the run does not go on past a failed listener"
    );
}

#[tokio::test]
async fn the_pool_runs_a_host_backed_start_request_and_a_steer_command_reaches_its_next_turn() {
    let (begins, settled) = pool_run(Sim::host_turns(vec![user("go")]), &["one more thing"]).await;
    assert_eq!(settled, (None, 2));
    assert_eq!(pending(&begins[1]), ["one more thing"]);
}

/// A host-backed start request with the faux model and one tool.
pub(crate) fn host_start_request(
    run_id: &str,
    cwd: &str,
    turns: HostTurns,
) -> octocode_core_contracts::rpc::StartRunRequest {
    use octocode_core_contracts::host::ModelRef;
    use octocode_core_contracts::messages::ModelEndpointConfig;
    use octocode_core_contracts::rpc::{RunCapabilityLease, StartRunRequest};
    use std::collections::BTreeMap;
    StartRunRequest {
        run_id: run_id.to_owned(),
        lease: RunCapabilityLease {
            run_id: run_id.to_owned(),
            agent_id: "main".to_owned(),
            cwd: cwd.to_owned(),
            permission_mode: "full".to_owned(),
            hooks: "off".to_owned(),
            ..RunCapabilityLease::default()
        },
        endpoint: ModelEndpointConfig {
            model: "model-x".to_owned(),
            provider: "faux".to_owned(),
            headers: BTreeMap::new(),
            max_tokens: None,
            temperature: None,
            prompt_cache_key: None,
            cache_retention: None,
        },
        host_model: ModelRef {
            provider: "faux".to_owned(),
            id: "model-x".to_owned(),
            api: "faux".to_owned(),
        },
        thinking: None,
        session_id: None,
        prefix_stagger: None,
        cache: None,
        texts: Default::default(),
        host_turns: Some(turns),
        lane: Default::default(),
    }
}

/// Starts a host-backed run in the pool, sends each of `steers` as a command during the first request, answers every
/// port and returns the `turn.begin` payloads and `(error, requests)` of the settled run.
async fn pool_run(turns: HostTurns, steers: &[&str]) -> (Vec<Value>, (Option<String>, u32)) {
    pool_run_with(turns, steers, |_| {}).await
}

/// `pool_run` with the start request adjusted first.
pub(crate) async fn pool_run_with(
    turns: HostTurns,
    steers: &[&str],
    tweak: impl FnOnce(&mut octocode_core_contracts::rpc::StartRunRequest),
) -> (Vec<Value>, (Option<String>, u32)) {
    use crate::pool::AgentPool;
    use octocode_core_contracts::host::HostReply;
    use octocode_core_contracts::rpc::{PoolCommand, PoolEvent};
    use tokio::sync::mpsc;

    let (tx, mut rx) = mpsc::channel(crate::pool::DEFAULT_EVENT_CAPACITY);
    let pool = AgentPool::new(1, 1, tx).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let mut request = host_start_request("run-1", &dir.path().to_string_lossy(), turns);
    tweak(&mut request);
    pool.handle_command(PoolCommand::StartRun {
        run: Box::new(request),
    });
    let mut begins: Vec<Value> = Vec::new();
    let mut steered = false;
    let settled = loop {
        match tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .unwrap()
            .unwrap()
        {
            PoolEvent::HostCall(call) => {
                let reply = match call.port {
                    HostPort::ModelStream => {
                        if !steered {
                            steered = true;
                            for text in steers {
                                pool.handle_command(PoolCommand::Steer {
                                    run_id: "run-1".to_owned(),
                                    content: (*text).to_owned(),
                                    tool_choice: None,
                                });
                            }
                        }
                        model_reply("done", &[], "stop")
                    }
                    HostPort::TurnBegin => {
                        begins.push(call.payload.clone());
                        json!({ "proceed": true })
                    }
                    HostPort::TurnFinish => json!({ "continue": true }),
                    _ => json!({}),
                };
                pool.handle_command(PoolCommand::HostReply(HostReply {
                    call_id: call.call_id,
                    result: Ok(reply),
                }));
            }
            PoolEvent::RunSettled {
                error, requests, ..
            } => break (error, requests),
            _ => {}
        }
    };
    pool.handle_command(PoolCommand::Shutdown);
    (begins, settled)
}

#[tokio::test]
async fn messages_a_host_reply_drained_but_no_poll_read_come_back_on_agent_end() {
    let mut script = Script::default();
    script.finish = Box::new(
        |_| json!({ "continue": false, "steering": [user("host steer")], "followUps": [user("host follow-up")] }),
    );
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let ends = event_payloads(&sim.tl, "agent_end");
    assert_eq!(ends.len(), 1);
    assert_eq!(ends[0]["unreadSteering"][0]["content"], "host steer");
    assert_eq!(ends[0]["unreadFollowUps"][0]["content"], "host follow-up");
}

#[tokio::test]
async fn nothing_unread_adds_no_restore_fields_and_the_first_turn_says_how_much_of_its_input_is_the_prompt()
 {
    let mut sim = Sim::new(Script::default());
    sim.queues.push_steer("early steer".to_owned());
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let ends = event_payloads(&sim.tl, "agent_end");
    assert!(ends[0].get("unreadSteering").is_none());
    assert!(ends[0].get("unreadFollowUps").is_none());
    let begins = begin_payloads(&sim);
    assert_eq!(pending(&begins[0]), ["go", "early steer"]);
    assert_eq!(begins[0]["promptCount"], 1);
}

/// A pool of one permit, a main run that waits on its model, and a subagent run started after it: the subagent must
/// get the permit and finish while the main run still waits. The main session never takes a permit of the limit.
#[tokio::test]
async fn a_main_run_waiting_does_not_hold_the_only_subagent_permit() {
    use crate::pool::AgentPool;
    use octocode_core_contracts::host::HostReply;
    use octocode_core_contracts::rpc::{PoolCommand, PoolEvent, RunLane};
    use tokio::sync::mpsc;

    let (tx, mut rx) = mpsc::channel(crate::pool::DEFAULT_EVENT_CAPACITY);
    let pool = AgentPool::new(1, 1, tx).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().into_owned();
    let mut main = host_start_request("main-run", &cwd, Sim::host_turns(vec![user("go")]));
    main.lane = RunLane::Main;
    let child = host_start_request("child-run", &cwd, Sim::host_turns(vec![user("go")]));
    pool.handle_command(PoolCommand::StartRun {
        run: Box::new(main),
    });
    pool.handle_command(PoolCommand::StartRun {
        run: Box::new(child),
    });

    let mut held_main_model: Option<String> = None;
    let mut child_settled = false;
    while !child_settled {
        let event = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("the subagent never ran: the main run holds the only permit")
            .unwrap();
        match event {
            PoolEvent::HostCall(call) => {
                // The main run's model call stays open until the subagent is done.
                if call.run_id == "main-run" && call.port == HostPort::ModelStream {
                    held_main_model = Some(call.call_id);
                    continue;
                }
                let reply = match call.port {
                    HostPort::ModelStream => model_reply("done", &[], "stop"),
                    HostPort::TurnBegin => json!({ "proceed": true }),
                    HostPort::TurnFinish => json!({ "continue": true }),
                    _ => json!({}),
                };
                pool.handle_command(PoolCommand::HostReply(HostReply {
                    call_id: call.call_id,
                    result: Ok(reply),
                }));
            }
            PoolEvent::RunSettled { run_id, .. } if run_id == "child-run" => child_settled = true,
            _ => {}
        }
    }
    assert!(
        held_main_model.is_some(),
        "the main run made its model request"
    );
    assert_eq!(
        pool.running_runs(),
        0,
        "a main run holds no permit of the limit"
    );
    pool.handle_command(PoolCommand::Shutdown);
}

#[tokio::test]
async fn running_runs_counts_the_runs_holding_a_permit_while_active_runs_counts_the_queued_too() {
    use crate::pool::AgentPool;
    use octocode_core_contracts::host::HostReply;
    use octocode_core_contracts::rpc::{PoolCommand, PoolEvent};
    use std::collections::BTreeSet;
    use tokio::sync::mpsc;

    let (tx, mut rx) = mpsc::channel(crate::pool::DEFAULT_EVENT_CAPACITY);
    let pool = AgentPool::new(2, 1, tx).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().into_owned();
    for id in ["a", "b", "c"] {
        pool.handle_command(PoolCommand::StartRun {
            run: Box::new(host_start_request(
                id,
                &cwd,
                Sim::host_turns(vec![user("go")]),
            )),
        });
    }
    // Two runs reach the model; their requests stay open, so the third waits for a permit.
    let mut asking = BTreeSet::new();
    let next_asking = async |rx: &mut mpsc::Receiver<PoolEvent>| loop {
        let PoolEvent::HostCall(call) = tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .unwrap()
            .unwrap()
        else {
            continue;
        };
        if call.port == HostPort::ModelStream {
            return call.run_id;
        }
        let reply = match call.port {
            HostPort::TurnBegin => json!({ "proceed": true }),
            HostPort::TurnFinish => json!({ "continue": true }),
            _ => json!({}),
        };
        pool.handle_command(PoolCommand::HostReply(HostReply {
            call_id: call.call_id,
            result: Ok(reply),
        }));
    };
    while asking.len() < 2 {
        asking.insert(next_asking(&mut rx).await);
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!((pool.running_runs(), pool.active_runs()), (2, 3));
    // A cancelled run gives its permit to the waiting one.
    let waiting = ["a", "b", "c"]
        .into_iter()
        .find(|id| !asking.contains(*id))
        .unwrap();
    pool.handle_command(PoolCommand::CancelRun {
        run_id: asking.iter().next().unwrap().clone(),
        user_stop: false,
    });
    while next_asking(&mut rx).await != waiting {}
    assert!(pool.running_runs() <= 2);
    pool.handle_command(PoolCommand::Shutdown);
}

/// Per run: settle count, cancelled, overloaded, requests.
type Settles = std::collections::BTreeMap<String, (u32, bool, bool, u32)>;

/// One running and one pending child fill the pool: the next child is refused as overloaded before it allocates or
/// requests anything, a cancelled pending child sends no request, the main session still runs, every accepted run
/// settles once and the admitted count returns to zero after shutdown.
#[tokio::test]
async fn a_full_pool_refuses_the_next_child_as_overloaded_and_keeps_the_main_lane() {
    use crate::pool::AgentPool;
    use octocode_core_contracts::host::HostReply;
    use octocode_core_contracts::rpc::{PoolCommand, PoolEvent, RunLane};
    use tokio::sync::mpsc;

    let (tx, mut rx) = mpsc::channel(crate::pool::DEFAULT_EVENT_CAPACITY);
    let pool = AgentPool::new(1, 1, tx).unwrap().with_max_pending(1);
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().into_owned();
    let start = |id: &str, lane: RunLane| {
        let mut request = host_start_request(id, &cwd, Sim::host_turns(vec![user("go")]));
        request.lane = lane;
        pool.handle_command(PoolCommand::StartRun {
            run: Box::new(request),
        });
    };
    let mut settled = Settles::new();
    let mut asking: Vec<String> = Vec::new();
    // Answers every port but the model, whose calls stay open; records each settle.
    let mut pump = async |pool: &AgentPool,
                          settled: &mut Settles,
                          asking: &mut Vec<String>,
                          until: &dyn Fn(&Settles, &[String]) -> bool| {
        while !until(settled, asking) {
            let event = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("the pool stalled")
                .unwrap();
            match event {
                PoolEvent::HostCall(call) if call.port == HostPort::ModelStream => {
                    asking.push(call.run_id);
                }
                PoolEvent::HostCall(call) => {
                    let reply = match call.port {
                        HostPort::TurnBegin => json!({ "proceed": true }),
                        HostPort::TurnFinish => json!({ "continue": true }),
                        _ => json!({}),
                    };
                    pool.handle_command(PoolCommand::HostReply(HostReply {
                        call_id: call.call_id,
                        result: Ok(reply),
                    }));
                }
                PoolEvent::RunSettled {
                    run_id,
                    requests,
                    cancelled,
                    overloaded,
                    ..
                } => {
                    let entry = settled.entry(run_id).or_insert((0, false, false, 0));
                    entry.0 += 1;
                    entry.1 = cancelled;
                    entry.2 = overloaded;
                    entry.3 = requests;
                }
                _ => {}
            }
        }
    };

    start("a", RunLane::default());
    pump(&pool, &mut settled, &mut asking, &|_, asking| {
        asking.contains(&"a".to_owned())
    })
    .await;
    start("b", RunLane::default());
    start("c", RunLane::default());
    pump(&pool, &mut settled, &mut asking, &|settled, _| {
        settled.contains_key("c")
    })
    .await;
    assert_eq!(
        settled["c"],
        (1, false, true, 0),
        "the third child is refused as overloaded"
    );
    assert_eq!(pool.admitted_children(), 2);

    start("main", RunLane::Main);
    pump(&pool, &mut settled, &mut asking, &|_, asking| {
        asking.contains(&"main".to_owned())
    })
    .await;

    pool.handle_command(PoolCommand::CancelRun {
        run_id: "b".to_owned(),
        user_stop: false,
    });
    pump(&pool, &mut settled, &mut asking, &|settled, _| {
        settled.contains_key("b")
    })
    .await;
    assert_eq!(
        settled["b"],
        (1, true, false, 0),
        "a cancelled pending child sends nothing"
    );
    assert!(!asking.contains(&"b".to_owned()));

    // The freed pending slot admits the next child.
    start("d", RunLane::default());
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!settled.contains_key("d"));
    assert_eq!(pool.admitted_children(), 2);

    pool.handle_command(PoolCommand::Shutdown);
    pump(&pool, &mut settled, &mut asking, &|settled, _| {
        ["a", "d", "main"]
            .iter()
            .all(|id| settled.contains_key(*id))
    })
    .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    while let Ok(event) = rx.try_recv() {
        if let PoolEvent::RunSettled { run_id, .. } = event {
            settled.entry(run_id).or_insert((0, false, false, 0)).0 += 1;
        }
    }
    for (id, (count, ..)) in &settled {
        assert_eq!(*count, 1, "{id} settled {count} times");
    }
    assert!(!settled["main"].2 && !settled["a"].2 && !settled["d"].2);
    assert_eq!(
        pool.admitted_children(),
        0,
        "capacity returns after shutdown"
    );
    assert_eq!(pool.active_runs(), 0);
}

/// A lane that records what it is given.
#[derive(Default)]
struct RecordingLane(Mutex<Vec<String>>);

impl crate::delta_lane::DeltaLane for RecordingLane {
    fn append(&self, kind: &str, index: usize, delta: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .push(format!("{kind}:{index}:{delta}"));
        true
    }

    fn flush(&self) {
        self.0.lock().unwrap().push("flush".to_owned());
    }
}

fn lane_turns(id: &str) -> HostTurns {
    let mut turns = Sim::host_turns(vec![user("go")]);
    turns.delta_lane = Some(id.to_owned());
    turns
}

/// Streams a message whose start chunk asks for the lane (`lane`), with three text deltas, then a tool call end.
fn lane_script(
    lane: bool,
    seen_at_end: Arc<Mutex<Vec<String>>>,
    log: Arc<RecordingLane>,
) -> Script {
    let partial = json!({ "role": "assistant", "content": [{ "type": "text", "text": "" }] });
    let mut script = Script {
        model: Box::new(move |_, _| {
            let mut start = json!({ "event": { "type": "start", "partial": partial } });
            if lane {
                start["lane"] = json!(true);
            }
            let mut acts = vec![Act::Chunk(start)];
            for delta in ["a", "b", "c"] {
                acts.push(chunk(
                    json!({ "type": "text_delta", "contentIndex": 0, "delta": delta }),
                ));
            }
            acts.push(Act::Reply(model_reply("abc", &[], "stop")));
            acts
        }),
        ..Script::default()
    };
    script.event = Box::new(move |call| {
        if call.payload["event"]["type"] == "message_end"
            && call.payload["event"]["message"]["role"] == "assistant"
        {
            *seen_at_end.lock().unwrap() = log.0.lock().unwrap().clone();
        }
        vec![Act::Reply(json!({}))]
    });
    script
}

#[tokio::test]
async fn a_message_taken_through_the_lane_sends_its_deltas_there_and_the_host_hears_them_first() {
    let log = Arc::new(RecordingLane::default());
    crate::delta_lane::register("lane-a", log.clone());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let mut sim = Sim::new(lane_script(true, seen.clone(), log.clone()));
    sim.run(lane_turns("lane-a")).await;
    crate::delta_lane::unregister("lane-a");
    // The first text delta crosses (the host's replay guard and wait watch read it); the other two go to the lane.
    assert_eq!(updates(&sim).len(), 1, "only the first delta crossed");
    // Flushed before the message's end reached the host: the lane held both by then.
    let at_end = seen.lock().unwrap().clone();
    assert_eq!(
        at_end
            .iter()
            .filter(|line| line.starts_with("text_delta"))
            .count(),
        2
    );
    assert_eq!(at_end.last().map(String::as_str), Some("flush"));
}

#[tokio::test]
async fn a_burst_of_blank_lane_deltas_releases_the_hosts_snapshot_window() {
    let log = Arc::new(RecordingLane::default());
    crate::delta_lane::register("lane-window", log.clone());
    let mut sim = Sim::new(Script {
        model: Box::new(move |_, _| {
            let partial = json!({ "role": "assistant", "content": [] });
            let mut acts = vec![Act::Chunk(
                json!({"event":{"type":"start","partial":partial},"lane":true}),
            )];
            acts.extend(
                (0..300).map(|_| chunk(json!({"type":"text_delta","contentIndex":0,"delta":" "}))),
            );
            acts.push(Act::Reply(model_reply("done", &[], "stop")));
            acts
        }),
        ..Script::default()
    });
    sim.run(lane_turns("lane-window")).await;
    crate::delta_lane::unregister("lane-window");
    let window = sim.tl.calls_of(HostPort::ModelStream)[0].payload["maxPendingUpdates"]
        .as_u64()
        .unwrap();
    let mut consumed = 0;
    for call in sim.tl.calls_of(HostPort::Event) {
        let event = &call.payload["event"];
        if event["type"] == "message_update" {
            let count = 1 + event["laneSkipped"].as_u64().unwrap_or_default();
            assert!(count <= window);
            assert_eq!(call.payload["ack"], true);
            consumed += count;
        }
    }
    assert!(300 - consumed < window);
    let sent = log
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|line| line.starts_with("text_delta"))
        .count();
    assert_eq!(sent + updates(&sim).len(), 300);
}

#[tokio::test]
async fn a_message_not_asking_for_the_lane_sends_every_delta_to_the_host() {
    let log = Arc::new(RecordingLane::default());
    crate::delta_lane::register("lane-b", log.clone());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let mut sim = Sim::new(lane_script(false, seen, log.clone()));
    sim.run(lane_turns("lane-b")).await;
    crate::delta_lane::unregister("lane-b");
    assert_eq!(updates(&sim).len(), 3);
    assert!(log.0.lock().unwrap().iter().all(|line| line == "flush"));
}

#[tokio::test]
async fn a_message_that_asks_for_a_lane_the_runtime_does_not_hold_fails_the_run() {
    let mut sim = Sim::new(lane_script(
        true,
        Arc::default(),
        Arc::new(RecordingLane::default()),
    ));
    let (summary, _) = sim.run(lane_turns("no-such-lane")).await;
    assert!(
        summary.error.as_deref().is_some_and(|e| e.contains("lane")),
        "{:?}",
        summary.error
    );
}
