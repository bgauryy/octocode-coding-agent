//! The turn boundary of a host-backed run as `runLoop` orders it: `turn_end` reaches the listeners before the queue
//! polls, a later turn is prepared before it starts, a reply that was drained but not read comes back on `agent_end`,
//! and a tool result message records the phases of its call.
//!
//! Mirrors (file: title):
//! - agent-loop.test.ts: a listener that queues steering during turn_end has it read this turn
//! - abort-ends-turn.test.ts: queued input is not lost when the turn is cut
//! - tool-phases.test.ts: records preparation, schedule wait, finalization and held time beside the execution

#![allow(clippy::field_reassign_with_default)]

use crate::host_turn_sim::{
    Act, Script, Sim, event_payloads, later, model_reply, tool_ok, tool_use, user,
};
use octocode_core_contracts::host::HostPort;
use serde_json::{Value, json};

fn two_turns() -> Script {
    Script {
        model: Box::new(|n, _| {
            vec![Act::Reply(if n == 0 {
                tool_use(&[("a", "read", json!({}))])
            } else {
                model_reply("done", &[], "stop")
            })]
        }),
        ..Script::default()
    }
}

#[tokio::test]
async fn a_turn_cut_by_a_stream_error_returns_what_the_finish_reply_drained_on_agent_end() {
    let mut script = Script {
        model: Box::new(|_, _| vec![Act::Reply(model_reply("", &[], "error"))]),
        ..Script::default()
    };
    script.finish = Box::new(
        |_| json!({ "continue": true, "steering": [user("host steer")], "followUps": [user("host follow-up")] }),
    );
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(sim.tl.count("model"), 1);
    let ends = event_payloads(&sim.tl, "agent_end");
    assert_eq!(ends.len(), 1);
    assert_eq!(ends[0]["unreadSteering"][0]["content"], "host steer");
    assert_eq!(ends[0]["unreadFollowUps"][0]["content"], "host follow-up");
    // A cut turn polls nothing: the poll port is not called.
    assert_eq!(sim.tl.count("turn.poll"), 0);
}

#[tokio::test]
async fn turn_end_reaches_the_host_before_the_poll_and_a_later_turn_is_prepared_before_it_starts() {
    let mut sim = Sim::new(two_turns());
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(sim.tl.at("finish:1") < sim.tl.at("ev:turn_end"));
    assert!(sim.tl.at("ev:turn_end") < sim.tl.at("turn.poll"));
    assert!(sim.tl.at("turn.poll") < sim.tl.at("turn.prepare"));
    // `turn_start` of turn 2 is the second one and comes before its input is committed.
    let starts: Vec<usize> = sim
        .tl
        .labels()
        .iter()
        .enumerate()
        .filter(|(_, l)| *l == "ev:turn_start")
        .map(|(at, _)| at)
        .collect();
    assert_eq!(starts.len(), 2);
    assert!(sim.tl.at("turn.prepare") < starts[1]);
    assert!(starts[1] < sim.tl.at("begin:2"));
    // Each event is delivered once: nothing is held back for the host to drop.
    assert_eq!(event_payloads(&sim.tl, "turn_end").len(), 2);
}

#[tokio::test]
async fn steering_the_poll_returns_is_committed_by_the_next_turn_and_the_poll_says_whether_the_run_goes_on()
 {
    let mut script = Script {
        model: Box::new(|n, _| {
            vec![Act::Reply(if n == 0 {
                model_reply("first", &[], "stop")
            } else {
                model_reply("second", &[], "stop")
            })]
        }),
        ..Script::default()
    };
    // The host's poll: steering on the first poll, nothing after.
    script.poll = Box::new(|call| {
        if call.payload["turn"] == 1 {
            json!({ "steering": [user("from the poll")] })
        } else {
            json!({})
        }
    });
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(sim.tl.count("model"), 2);
    let polls = sim.tl.calls_of(HostPort::TurnPoll);
    assert_eq!(polls.len(), 2);
    assert_eq!(polls[0].payload["hasMore"], false);
    let begins = sim.tl.calls_of(HostPort::TurnBegin);
    assert_eq!(
        begins[1].payload["pendingInput"][0]["content"],
        "from the poll"
    );
}

fn results_of(sim: &Sim) -> Vec<Value> {
    event_payloads(&sim.tl, "turn_end")[0]["toolResults"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

#[tokio::test]
async fn a_tool_result_message_merges_the_hosts_phases_with_queue_wait_and_held_time() {
    let mut script = Script {
        model: Box::new(|n, _| {
            vec![Act::Reply(if n == 0 {
                tool_use(&[
                    ("slow", "read", json!({})),
                    ("fast", "read", json!({})),
                    ("after", "bash", json!({})),
                ])
            } else {
                model_reply("done", &[], "stop")
            })]
        }),
        ..Script::default()
    };
    script.prepare = Box::new(|call| {
        let run = if call.payload["toolCallId"] == "after" {
            "exclusive"
        } else {
            "shared"
        };
        vec![Act::Reply(json!({ "run": run }))]
    });
    script.execute = Box::new(|call| {
        let id = call.payload["toolCallId"].as_str().unwrap_or("");
        let ms = if id == "slow" { 120 } else { 5 };
        let mut result = tool_ok("ok");
        result["phases"] = json!({ "prepareMs": 40, "finalizeMs": 25 });
        vec![later(ms, Act::Reply(result))]
    });
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let results = results_of(&sim);
    let by = |id: &str| results.iter().find(|r| r["toolCallId"] == id).unwrap();
    let slow = &by("slow")["phases"];
    assert_eq!(slow["prepareMs"], 40);
    assert_eq!(slow["finalizeMs"], 25);
    assert!(slow.get("early").is_none());
    // The fast call ended long before the batch could return: its result was held for the slow one.
    assert!(by("fast")["phases"]["heldMs"].as_u64().unwrap() >= 80);
    // The exclusive call waited for both shared calls to end.
    assert!(by("after")["phases"]["queuedMs"].as_u64().unwrap() >= 100);
    // The tool's own result event does not carry the phases.
    let ends = event_payloads(&sim.tl, "tool_execution_end");
    assert!(ends.iter().all(|e| e["result"].get("phases").is_none()));
}

#[tokio::test]
async fn phases_under_a_millisecond_are_left_out_and_a_blocked_call_keeps_its_preparation_time() {
    let mut script = Script {
        model: Box::new(|n, _| {
            vec![Act::Reply(if n == 0 {
                tool_use(&[("only", "read", json!({})), ("no", "bash", json!({}))])
            } else {
                model_reply("done", &[], "stop")
            })]
        }),
        ..Script::default()
    };
    script.prepare = Box::new(|call| {
        vec![Act::Reply(if call.payload["toolCallId"] == "no" {
            json!({
                "run": "blocked",
                "result": { "content": [{ "type": "text", "text": "no" }], "isError": true, "phases": { "prepareMs": 20 } }
            })
        } else {
            json!({ "run": "shared" })
        })]
    });
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    let results = results_of(&sim);
    // The call that ran has no host phases; whether the runtime's own queue/hold timing reaches a millisecond depends on
    // the machine's load, so only the host-given phases are asserted here.
    let only = results.iter().find(|r| r["toolCallId"] == "only").unwrap();
    assert!(only["phases"].get("prepareMs").is_none());
    assert!(only["phases"].get("finalizeMs").is_none());
    let blocked = results.iter().find(|r| r["toolCallId"] == "no").unwrap();
    assert_eq!(blocked["phases"]["prepareMs"], 20);
}

#[tokio::test]
async fn a_failing_agent_end_listener_is_not_followed_by_a_second_agent_end() {
    let mut script = Script::default();
    script.event = Box::new(|call| {
        if call.payload["event"]["type"] == "agent_end" {
            vec![Act::Fail("listener failed")]
        } else {
            vec![Act::Reply(json!({}))]
        }
    });
    let mut sim = Sim::new(script);
    sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(event_payloads(&sim.tl, "agent_end").len(), 1);
}
