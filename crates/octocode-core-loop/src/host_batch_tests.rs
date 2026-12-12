//! The tool batch of a host-backed run against a fake host: scheduling, early start, the output limit, terminate and
//! halt, and what a cancel does to running tools. Each test names the TypeScript test it mirrors.
//!
//! Mirrors (file: title):
//! - agent-loop.test.ts: should emit tool_execution_end in completion order but persist tool results in source order
//! - agent-loop.test.ts: runs the calls of an executionMode=sequential tool one at a time (exclusive) under the default parallel config
//! - agent-loop.test.ts: starts a shared call only after an earlier exclusive (executionMode=sequential) call ended
//! - agent-loop.test.ts: should not execute tool calls from a length-truncated assistant message
//! - agent-loop.test.ts: should stop after a tool batch when every tool result sets terminate=true
//! - agent-loop.test.ts: should stop after a blocked tool call when beforeToolCall sets terminate=true
//! - agent-loop.test.ts: should continue after a mixed batch with one terminating blocked call
//! - agent-loop.test.ts: should continue after parallel tool calls when not all tool results terminate
//! - agent-loop.test.ts: should normalize mutated beforeToolCall args against the tool schema (input rewritten by a hook)
//! - tool-schedule.test.ts: orders a mixed batch: shared calls overlap, an exclusive call waits for every earlier call and holds every later one
//! - tool-schedule.test.ts: starts an approved call while a later call's approval (a dialog) is still pending
//! - tool-batch-abort.test.ts: records start, end and a result for every call the loop did not execute
//! - tool-abort-race.test.ts: ends within about 100 ms when the tool never settles and ignores the signal
//! - tool-abort-race.test.ts: keeps the result of a tool that honors the signal
//! - tool-abort-race.test.ts: keeps its own result when it declares the grace it needs / is abandoned without a declared grace
//! - tool-abort-race.test.ts: ignores late updates, results and rejections from the abandoned tool
//! - abort-ends-turn.test.ts: commits queued steering and ends with an aborted reply, preparing and sending no request
//! - early-start.test.ts: starts a settled shared call before the message ends, and keeps today's event order
//! - early-start.test.ts: never starts the last call before the message ends
//! - early-start.test.ts: runs no call of a truncated message to completion, and fails every call with the output-limit error
//! - early-start.test.ts: starts early only the prefix before the first refused or exclusive call
//! - early-start.test.ts: withdraws a call whose early check defers: it runs once through the normal path
//! - early-start.test.ts: aborts, discards once, and reports unconsumed early runs when call 0 halts

use crate::host_turn_sim::{
    Act, Script, Sim, chunk, event_payloads, later, model_reply, prepare_reply, results_of_ids,
    tool_ok, tool_use, user,
};
use octocode_core_contracts::host::{HostPort, ToolExecutionMode};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

fn id_of(call: &octocode_core_contracts::host::HostCall) -> String {
    call.payload["toolCallId"].as_str().unwrap_or("").to_owned()
}

/// A script whose first request asks for `calls` and whose second ends the run.
fn calls_then_done(calls: Vec<(&'static str, &'static str, Value)>) -> Script {
    Script {
        model: Box::new(move |n, _| {
            vec![Act::Reply(if n == 0 {
                tool_use(&calls)
            } else {
                model_reply("done", &[], "stop")
            })]
        }),
        ..Script::default()
    }
}

fn finish_results(sim: &Sim, nth: usize) -> Vec<Value> {
    results_of_ids(
        &sim.tl,
        &sim.tl.calls_of(HostPort::TurnFinish)[nth].payload["toolCallIds"],
    )
}

fn result_text(result: &Value) -> String {
    result["content"][0]["text"]
        .as_str()
        .unwrap_or("")
        .to_owned()
}

fn ids(results: &[Value]) -> Vec<String> {
    results
        .iter()
        .map(|result| result["toolCallId"].as_str().unwrap_or("").to_owned())
        .collect()
}

#[tokio::test]
async fn shared_calls_overlap_an_exclusive_call_waits_and_results_keep_source_order() {
    let mut script = calls_then_done(vec![
        ("a", "read", json!({})),
        ("b", "read", json!({})),
        ("c", "bash", json!({})),
        ("d", "read", json!({})),
    ]);
    script.prepare = Box::new(|call| {
        prepare_reply(if id_of(call) == "c" {
            json!({ "run": "exclusive" })
        } else {
            json!({ "run": "shared" })
        })
    });
    script.execute = Box::new(|call| {
        let id = id_of(call);
        let ms = if id == "a" { 120 } else { 10 };
        vec![later(ms, Act::Reply(tool_ok(&id)))]
    });
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let at = |label: &str| sim.tl.at(label);
    // Prepared in source order; shared calls start without waiting for each other.
    assert!(at("prepare:a") < at("prepare:b") && at("prepare:b") < at("prepare:c"));
    assert!(at("exec:b") < at("ev:tool_execution_end:a"));
    assert!(at("exec:a") < at("ev:tool_execution_end:b"));
    // End events come in completion order: b before a.
    assert!(at("ev:tool_execution_end:b") < at("ev:tool_execution_end:a"));
    // The exclusive call waits for every earlier call and holds back the later one.
    assert!(at("exec:c") > at("ev:tool_execution_end:a"));
    assert!(at("exec:c") > at("ev:tool_execution_end:b"));
    assert!(at("exec:d") > at("ev:tool_execution_end:c"));
    // Result messages are recorded in source order, after every end.
    assert_eq!(ids(&finish_results(&sim, 0)), ["a", "b", "c", "d"]);
    assert!(at("ev:tool_execution_end:d") < at("ev:message_start:toolResult"));
}

#[tokio::test]
async fn an_approved_call_starts_while_a_later_calls_approval_is_pending() {
    let mut script = calls_then_done(vec![("a", "read", json!({})), ("b", "read", json!({}))]);
    script.prepare = Box::new(|call| {
        if id_of(call) == "b" {
            vec![later(120, Act::Reply(json!({ "run": "shared" })))]
        } else {
            prepare_reply(json!({ "run": "shared" }))
        }
    });
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(sim.tl.at("exec:a") < sim.tl.at("reply:prepare:b"));
    assert!(sim.tl.has("exec:b"));
}

#[tokio::test]
async fn sequential_mode_runs_one_call_at_a_time_and_records_each_result_as_it_ends() {
    let mut script = calls_then_done(vec![("a", "read", json!({})), ("b", "read", json!({}))]);
    script.execute = Box::new(|call| vec![later(30, Act::Reply(tool_ok(&id_of(call))))]);
    let mut sim = Sim::new(script);
    let mut turns = Sim::host_turns(vec![user("go")]);
    turns.tool_execution = Some(ToolExecutionMode::Sequential);
    turns.early_start = Some(true);
    sim.run(turns).await;
    let at = |label: &str| sim.tl.at(label);
    assert!(at("ev:tool_execution_end:a") < at("prepare:b"));
    assert!(at("ev:message_end:toolResult") < at("prepare:b"));
    assert!(at("reply:exec:a") < at("exec:b"));
    assert_eq!(ids(&finish_results(&sim, 0)), ["a", "b"]);
    assert!(!sim.tl.has("exec:a:early"));
}

#[tokio::test]
async fn a_blocked_call_records_its_result_and_never_runs_and_a_hook_rewrites_input() {
    let mut script = calls_then_done(vec![
        ("a", "bash", json!({ "command": "rm -rf /" })),
        ("b", "read", json!({ "path": "x" })),
    ]);
    script.prepare = Box::new(|call| {
        prepare_reply(if id_of(call) == "a" {
            json!({ "run": "blocked", "result": { "content": [{ "type": "text", "text": "no" }], "isError": false } })
        } else {
            json!({ "run": "shared", "input": { "path": "rewritten" } })
        })
    });
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(!sim.tl.has("exec:a"));
    let exec_b = &sim.tl.calls_of(HostPort::ToolExecute);
    assert_eq!(exec_b.len(), 1);
    assert_eq!(exec_b[0].payload["input"], json!({ "path": "rewritten" }));
    let results = finish_results(&sim, 0);
    assert_eq!(result_text(&results[0]), "no");
    assert_eq!(
        results[0]["isError"], true,
        "a blocked call is an error result"
    );
    assert_eq!(results[1]["isError"], false);
}

#[tokio::test]
async fn a_batch_where_every_result_terminates_sends_no_request_and_a_mixed_one_does() {
    let mut all = calls_then_done(vec![("a", "read", json!({})), ("b", "read", json!({}))]);
    all.execute = Box::new(|_| {
        vec![Act::Reply(
            json!({ "content": [], "isError": false, "terminate": true }),
        )]
    });
    let mut sim = Sim::new(all);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(
        sim.tl.count("model"),
        1,
        "no request follows a terminating batch"
    );
    assert!(sim.tl.has("ev:agent_end"));

    let mut mixed = calls_then_done(vec![("a", "read", json!({})), ("b", "read", json!({}))]);
    mixed.execute = Box::new(|call| {
        vec![Act::Reply(
            json!({ "content": [], "isError": false, "terminate": id_of(call) == "a" }),
        )]
    });
    let mut sim = Sim::new(mixed);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(
        sim.tl.count("model"),
        2,
        "a batch that is not unanimous goes on"
    );

    // A blocked call that terminates, with a call that does not: the run goes on.
    let mut blocked = calls_then_done(vec![("a", "bash", json!({})), ("b", "read", json!({}))]);
    blocked.prepare = Box::new(|call| {
        prepare_reply(if id_of(call) == "a" {
            json!({ "run": "blocked", "result": { "content": [], "isError": true, "terminate": true } })
        } else {
            json!({ "run": "shared" })
        })
    });
    let mut sim = Sim::new(blocked);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(sim.tl.count("model"), 2);
}

#[tokio::test]
async fn a_halting_call_ends_the_batch_records_the_rest_as_aborted_and_ends_the_run_after_the_turn()
{
    let mut script = calls_then_done(vec![
        ("a", "bash", json!({})),
        ("b", "read", json!({})),
        ("c", "read", json!({})),
    ]);
    script.prepare = Box::new(|call| {
        prepare_reply(if id_of(call) == "a" {
            json!({ "run": "blocked", "halt": true, "result": { "content": [{ "type": "text", "text": "halted" }], "isError": true } })
        } else {
            json!({ "run": "shared" })
        })
    });
    let mut sim = Sim::new(script);
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(!sim.tl.has("exec:b") && !sim.tl.has("exec:c"));
    assert!(
        !sim.tl.has("prepare:b"),
        "the calls behind a halt are not prepared"
    );
    let results = finish_results(&sim, 0);
    assert_eq!(result_text(&results[1]), "Operation aborted");
    assert_eq!(result_text(&results[2]), "Operation aborted");
    // Start and end events exist for every call, then the turn ends and the run with it.
    for id in ["b", "c"] {
        assert!(sim.tl.has(&format!("ev:tool_execution_start:{id}")));
        assert!(sim.tl.has(&format!("ev:tool_execution_end:{id}")));
    }
    assert!(sim.tl.at("ev:turn_end") < sim.tl.at("ev:agent_end"));
    assert_eq!(sim.tl.count("model"), 1);
    assert_eq!(summary.requests, 1);
}

#[tokio::test]
async fn a_response_cut_by_the_output_limit_fails_every_call_without_running_any() {
    let mut script = Script {
        model: Box::new(|_, _| {
            vec![Act::Reply(model_reply(
                "",
                &[("a", "read", json!({})), ("b", "bash", json!({}))],
                "length",
            ))]
        }),
        ..Script::default()
    };
    script.finish = Box::new(|_| json!({ "continue": false }));
    let mut sim = Sim::new(script);
    sim.texts.truncated_turn = Some("cut {tool} at {stopReason}".to_owned());
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(!sim.tl.has("exec:a") && !sim.tl.has("exec:b"));
    let results = finish_results(&sim, 0);
    assert_eq!(result_text(&results[0]), "cut read at length");
    assert_eq!(result_text(&results[1]), "cut bash at length");
    assert!(results.iter().all(|result| result["isError"] == true));
    assert_eq!(results[0]["details"]["truncatedTurn"], true);
    for id in ["a", "b"] {
        assert!(
            sim.tl.at(&format!("ev:tool_execution_start:{id}"))
                < sim.tl.at(&format!("ev:tool_execution_end:{id}"))
        );
    }
}

#[tokio::test]
async fn the_host_words_the_failure_of_a_call_cut_by_the_output_limit() {
    let mut script = Script {
        model: Box::new(|_, _| {
            vec![Act::Reply(model_reply(
                "",
                &[("a", "read", json!({}))],
                "length",
            ))]
        }),
        ..Script::default()
    };
    script.finish = Box::new(|_| json!({ "continue": false }));
    script.prepare = Box::new(|_| {
        prepare_reply(json!({
            "run": "blocked",
            "result": { "content": [{ "type": "text", "text": "the host's words" }], "isError": true }
        }))
    });
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(!sim.tl.has("exec:a"));
    let results = finish_results(&sim, 0);
    assert_eq!(result_text(&results[0]), "the host's words");
    assert_eq!(results[0]["isError"], true);
}

/// A first request that streams the calls `ids` (blocks 1, 2, ...) and replies after 120 ms.
fn streaming_calls(ids: &'static [&'static str], stop: &'static str) -> Script {
    let partial = json!({ "role": "assistant", "content": [] });
    let call = |id: &str| json!({ "type": "toolCall", "id": id, "name": "read", "arguments": { "path": id } });
    Script {
        model: Box::new(move |n, _| {
            if n > 0 {
                return vec![Act::Reply(model_reply("done", &[], "stop"))];
            }
            let ev = |kind: &str, index: usize| json!({ "type": kind, "contentIndex": index, "partial": partial });
            let mut acts = vec![
                chunk(json!({ "type": "start", "partial": partial })),
                chunk(ev("text_start", 0)),
            ];
            for (offset, id) in ids.iter().enumerate() {
                let index = offset + 1;
                acts.push(chunk(ev("toolcall_start", index)));
                acts.push(chunk(json!({ "type": "toolcall_end", "contentIndex": index, "toolCall": call(id), "partial": partial })));
            }
            let calls: Vec<(&str, &str, Value)> = ids
                .iter()
                .map(|id| (*id, "read", json!({ "path": id })))
                .collect();
            acts.push(later(120, Act::Reply(model_reply("", &calls, stop))));
            acts
        }),
        prepare: Box::new(|call| {
            prepare_reply(if call.payload["early"] == true {
                json!({ "run": "shared", "mayStartEarly": true })
            } else {
                json!({ "run": "shared" })
            })
        }),
        execute: Box::new(|call| vec![later(10, Act::Reply(tool_ok(&id_of(call))))]),
        ..Script::default()
    }
}

fn streaming_two_calls(stop: &'static str) -> Script {
    streaming_calls(&["a", "b"], stop)
}

fn early_turns() -> octocode_core_contracts::host::HostTurns {
    let mut turns = Sim::host_turns(vec![user("go")]);
    turns.early_start = Some(true);
    turns
}

#[tokio::test]
async fn a_settled_shared_call_starts_before_the_message_ends_and_the_last_call_never_does() {
    let mut sim = Sim::new(streaming_two_calls("toolUse"));
    sim.run(early_turns()).await;
    let at = |label: &str| sim.tl.at(label);
    assert!(
        at("prepare:a:early") < at("reply:model"),
        "a settled call is prepared while the model streams"
    );
    assert!(at("exec:a:early") < at("reply:model"));
    assert!(
        !sim.tl.has("prepare:b:early"),
        "the last block is not settled before the message ends"
    );
    assert!(
        !sim.tl.has("prepare:a"),
        "a started call is not prepared again"
    );
    assert!(at("prepare:b") > at("reply:model"));
    // Today's event order: nothing about a call before the message ended.
    assert!(at("ev:message_end:assistant") < at("ev:tool_execution_start:a"));
    assert!(at("ev:tool_execution_start:a") < at("ev:tool_execution_end:a"));
    assert_eq!(ids(&finish_results(&sim, 0)), ["a", "b"]);
    assert_eq!(sim.tl.calls_of(HostPort::ToolExecute).len(), 2);
}

#[tokio::test]
async fn nothing_starts_early_when_the_setting_is_off() {
    let mut sim = Sim::new(streaming_two_calls("toolUse"));
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(!sim.tl.has("prepare:a:early") && !sim.tl.has("exec:a:early"));
    assert!(sim.tl.has("prepare:a"));
}

#[tokio::test]
async fn early_calls_of_a_message_cut_by_the_limit_are_aborted_and_discarded() {
    let mut script = streaming_two_calls("length");
    script.execute = Box::new(|_| vec![Act::Silent]);
    script.finish = Box::new(|_| json!({ "continue": false }));
    let mut sim = Sim::new(script);
    sim.texts.truncated_turn = Some("cut {tool}".to_owned());
    sim.run(early_turns()).await;
    assert!(sim.tl.has("exec:a:early"));
    assert!(
        sim.tl.has("cancel:exec:a:early"),
        "the early run is aborted on the host"
    );
    assert_eq!(sim.tl.count("ev:tool_call_discarded:a"), 1);
    assert!(!sim.tl.has("prepare:b:early") && !sim.tl.has("exec:b"));
    let results = finish_results(&sim, 0);
    assert_eq!(result_text(&results[0]), "cut read");
    assert!(results.iter().all(|result| result["isError"] == true));
}

#[tokio::test]
async fn an_early_check_that_defers_leaves_no_trace_and_the_call_runs_once_the_normal_way() {
    let mut script = streaming_two_calls("toolUse");
    script.prepare = Box::new(|call| {
        prepare_reply(if call.payload["early"] == true {
            json!({ "run": "shared", "mayStartEarly": false })
        } else {
            json!({ "run": "shared" })
        })
    });
    let mut sim = Sim::new(script);
    sim.run(early_turns()).await;
    assert!(!sim.tl.has("exec:a:early"));
    assert_eq!(sim.tl.count("prepare:a"), 1);
    assert_eq!(sim.tl.count("exec:a"), 1);
    assert_eq!(sim.tl.count("exec:b"), 1);
    // The deferral also withdrew the call queued behind it: only the first was asked early.
    assert_eq!(
        sim.tl
            .calls_of(HostPort::ToolPrepare)
            .iter()
            .filter(|c| c.payload["early"] == true)
            .count(),
        1
    );
}

#[tokio::test]
async fn early_start_only_covers_the_prefix_before_a_call_the_host_will_not_start_early() {
    let mut script = streaming_two_calls("toolUse");
    script.prepare = Box::new(|call| {
        prepare_reply(
            match (id_of(call).as_str(), call.payload["early"] == true) {
                ("a", true) => json!({ "run": "exclusive" }),
                _ => json!({ "run": "shared" }),
            },
        )
    });
    let mut sim = Sim::new(script);
    sim.run(early_turns()).await;
    assert!(!sim.tl.has("exec:a:early") && !sim.tl.has("exec:b:early"));
    assert_eq!(sim.tl.count("exec:a"), 1);
    assert_eq!(sim.tl.count("exec:b"), 1);
}

#[tokio::test]
async fn a_halt_prevents_later_early_preparations_and_execution() {
    let mut script = streaming_calls(&["a", "b", "c"], "toolUse");
    script.prepare = Box::new(|call| {
        prepare_reply(
            match (id_of(call).as_str(), call.payload["early"] == true) {
                ("a", true) => {
                    json!({ "run": "blocked", "halt": true, "result": { "content": [], "isError": true } })
                }
                (_, true) => json!({ "run": "shared", "mayStartEarly": true }),
                _ => json!({ "run": "shared" }),
            },
        )
    });
    script.execute = Box::new(|_| vec![Act::Silent]);
    let mut sim = Sim::new(script);
    sim.run(early_turns()).await;
    assert!(!sim.tl.has("prepare:b:early"));
    assert!(sim.tl.calls_of(HostPort::ToolExecute).is_empty());
    assert_eq!(sim.tl.count("ev:tool_call_discarded:b"), 0);
    assert_eq!(sim.tl.count("ev:tool_call_discarded:a"), 0);
    assert!(!sim.tl.has("exec:b") && !sim.tl.has("exec:c"));
    let results = finish_results(&sim, 0);
    assert_eq!(result_text(&results[1]), "Operation aborted");
    assert_eq!(result_text(&results[2]), "Operation aborted");
    assert!(sim.tl.has("ev:agent_end"));
}

#[tokio::test]
async fn cancellation_discards_unconsumed_early_runs_exactly_once() {
    let mut script = streaming_calls(&["a", "b", "c"], "toolUse");
    script.execute = Box::new(|_| vec![Act::Silent]);
    let mut sim = Sim::new(script);
    let cancel = sim.cancel.clone();
    sim.script_mut().event = Box::new(move |call| {
        if call.payload["event"]["type"] == "tool_execution_start" {
            cancel.cancel();
        }
        vec![Act::Reply(json!({}))]
    });
    sim.run(early_turns()).await;
    assert!(sim.tl.has("exec:b:early"));
    assert!(
        sim.tl.has("cancel:exec:b:early"),
        "the unconsumed early run is aborted"
    );
    assert_eq!(
        sim.tl.count("ev:tool_call_discarded:b"),
        1,
        "and reported discarded once"
    );
    assert!(sim.tl.has("cancel:exec:a:early"));
    assert_eq!(sim.tl.count("ev:tool_call_discarded:a"), 1);
    assert!(!sim.tl.has("exec:b") && !sim.tl.has("exec:c"));
    let results = finish_results(&sim, 0);
    assert_eq!(result_text(&results[1]), "Operation aborted");
    assert_eq!(result_text(&results[2]), "Operation aborted");
    assert!(sim.tl.has("ev:agent_end"));
}

#[tokio::test]
async fn taken_early_calls_keep_their_own_results_when_a_later_call_halts_the_batch() {
    let mut script = streaming_calls(&["a", "b", "c"], "toolUse");
    script.prepare = Box::new(|call| {
        prepare_reply(
            match (id_of(call).as_str(), call.payload["early"] == true) {
                ("c", _) => {
                    json!({ "run": "blocked", "halt": true, "result": { "content": [], "isError": true } })
                }
                (_, true) => json!({ "run": "shared", "mayStartEarly": true }),
                _ => json!({ "run": "shared" }),
            },
        )
    });
    script.execute = Box::new(|call| vec![later(150, Act::Reply(tool_ok(&id_of(call))))]);
    let mut sim = Sim::new(script);
    sim.run(early_turns()).await;
    assert!(sim.tl.has("exec:a:early") && sim.tl.has("exec:b:early"));
    assert!(
        !sim.tl.has("cancel:exec:a:early") && !sim.tl.has("cancel:exec:b:early"),
        "a halt later in the batch does not cancel calls the batch took"
    );
    assert_eq!(sim.tl.count("ev:tool_call_discarded:a"), 0);
    let results = finish_results(&sim, 0);
    assert_eq!(result_text(&results[0]), "a");
    assert_eq!(result_text(&results[1]), "b");
    assert_eq!(results[0]["isError"], false);
    assert_eq!(results[2]["isError"], true);
}

#[tokio::test]
async fn a_cancel_keeps_the_grace_of_a_taken_early_call() {
    let mut script = streaming_calls(&["a", "b", "c"], "toolUse");
    script.prepare = Box::new(|call| {
        let early = call.payload["early"] == true;
        match (id_of(call).as_str(), early) {
            ("c", _) => vec![later(2000, Act::Reply(json!({ "run": "shared" })))],
            (_, true) => prepare_reply(
                json!({ "run": "shared", "mayStartEarly": true, "abortGraceMs": 200 }),
            ),
            _ => prepare_reply(json!({ "run": "shared" })),
        }
    });
    script.execute = Box::new(|_| vec![Act::Silent]);
    script.on_cancel = Box::new(|label| {
        if label == "exec:a:early" {
            vec![later(20, Act::Reply(tool_ok("stopped cleanly")))]
        } else {
            Vec::new()
        }
    });
    let mut sim = Sim::new(script);
    cancel_when(&sim, &["prepare:c"]);
    sim.run(early_turns()).await;
    let results = finish_results(&sim, 0);
    assert_eq!(
        result_text(&results[0]),
        "stopped cleanly",
        "a taken early call keeps the result it settles within its grace"
    );
    assert!(result_text(&results[1]).contains("did not stop when asked"));
    assert_eq!(result_text(&results[2]), "Operation aborted");
}

/// Waits for both `exec:` labels, then cancels the run.
fn cancel_when(sim: &Sim, labels: &[&'static str]) {
    let (tl, cancel) = (sim.tl.clone(), sim.cancel.clone());
    let labels: Vec<&'static str> = labels.to_vec();
    tokio::spawn(async move {
        for label in labels {
            tl.wait_for(label).await;
        }
        cancel.cancel();
    });
}

#[tokio::test]
async fn a_tool_gets_its_grace_after_a_cancel_then_is_abandoned_and_the_run_ends_without_a_request()
{
    let mut script = calls_then_done(vec![("a", "read", json!({})), ("b", "read", json!({}))]);
    script.prepare = Box::new(|_| prepare_reply(json!({ "run": "shared", "abortGraceMs": 150 })));
    // a honors the cancel and answers with its own result inside the grace; b ignores it.
    script.execute = Box::new(|_| vec![Act::Silent]);
    script.on_cancel = Box::new(|label| {
        if label == "exec:a" {
            vec![later(20, Act::Reply(tool_ok("stopped cleanly")))]
        } else {
            Vec::new()
        }
    });
    let mut sim = Sim::new(script);
    cancel_when(&sim, &["exec:a", "exec:b"]);
    let started = Instant::now();
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(summary.cancelled);
    assert!(sim.tl.has("cancel:exec:a") && sim.tl.has("cancel:exec:b"));
    let results = finish_results(&sim, 0);
    assert_eq!(
        result_text(&results[0]),
        "stopped cleanly",
        "a tool that stops in time keeps its result"
    );
    assert_eq!(results[0]["isError"], false);
    assert!(
        result_text(&results[1]).contains("did not stop when asked"),
        "a tool that ignores the cancel is abandoned"
    );
    assert_eq!(results[1]["isError"], true);
    // The run goes on only to record the interruption: no request is sent for a cancelled run.
    assert_eq!(sim.tl.count("model"), 1);
    let last = sim.tl.calls_of(HostPort::TurnBegin);
    assert_eq!(last.last().unwrap().payload["aborted"], true);
    assert!(sim.tl.has("ev:agent_end"));
}

#[tokio::test]
async fn a_cancel_during_a_batch_records_every_call_not_reached_as_aborted() {
    let mut script = calls_then_done(vec![
        ("a", "bash", json!({})),
        ("b", "read", json!({})),
        ("c", "read", json!({})),
    ]);
    script.prepare = Box::new(|call| {
        prepare_reply(if id_of(call) == "a" {
            json!({ "run": "exclusive", "abortGraceMs": 30 })
        } else {
            json!({ "run": "shared" })
        })
    });
    script.execute = Box::new(|_| vec![Act::Silent]);
    let mut sim = Sim::new(script);
    cancel_when(&sim, &["exec:a"]);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(
        !sim.tl.has("exec:b") && !sim.tl.has("exec:c"),
        "calls behind the exclusive one never start"
    );
    let results = finish_results(&sim, 0);
    assert!(result_text(&results[0]).contains("did not stop"));
    assert_eq!(result_text(&results[1]), "Operation aborted");
    assert_eq!(result_text(&results[2]), "Operation aborted");
    for id in ["a", "b", "c"] {
        assert!(sim.tl.has(&format!("ev:tool_execution_start:{id}")));
        assert!(sim.tl.has(&format!("ev:tool_execution_end:{id}")));
    }
}

#[tokio::test]
async fn updates_of_a_running_tool_reach_the_host_and_a_late_reply_of_an_abandoned_tool_is_ignored()
{
    let mut script = calls_then_done(vec![("a", "read", json!({}))]);
    script.prepare = Box::new(|_| prepare_reply(json!({ "run": "shared", "abortGraceMs": 20 })));
    script.execute = Box::new(|_| {
        vec![
            Act::Chunk(
                json!({ "partial": { "content": [{ "type": "text", "text": "working" }], "isError": false } }),
            ),
            later(400, Act::Reply(tool_ok("too late"))),
        ]
    });
    let mut sim = Sim::new(script);
    cancel_when(&sim, &["exec:a"]);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let updates = event_payloads(&sim.tl, "tool_execution_update");
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["partialResult"]["content"][0]["text"], "working");
    assert!(result_text(&finish_results(&sim, 0)[0]).contains("did not stop"));
    // Unused port name keeps the import honest.
    let _ = HostPort::Event;
}
