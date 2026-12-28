//! One optional annotation on a complete answer. Invalid annotations disappear
//! without changing the answer, scheduling work or emitting an agent event.

use octocode_core_contracts::host::NormalizedMessage;
use octocode_core_contracts::next_steps::{NextStep, valid};
use octocode_core_session::redact::redact_secrets_cow;
use serde_json::{Map, Value};
use std::borrow::Cow;

const MAX_BYTES: usize = 8192;

pub(super) fn parse(raw: &str, message: &NormalizedMessage) -> Option<Box<[NextStep; 3]>> {
    if raw.len() > MAX_BYTES
        || message.stop_reason != "stop"
        || message.error_message.is_some()
        || !message.tool_calls.is_empty()
        || message.text.trim().is_empty()
    {
        return None;
    }
    // Require objects explicitly. Serde also accepts positional arrays for structs.
    let mut args: Map<String, Value> = serde_json::from_str(raw).ok()?;
    let items = args.remove("steps")?;
    if !args.is_empty() || !items.as_array()?.iter().all(Value::is_object) {
        return None;
    }
    let steps: Box<[NextStep; 3]> = serde_json::from_value(items).ok()?;
    if !valid(&steps) {
        return None;
    }
    // Inspect decoded strings, including credentials encoded using JSON escapes.
    for step in steps.iter() {
        for text in [&step.label, &step.prompt, &step.reason] {
            if matches!(redact_secrets_cow(text), Cow::Owned(_)) {
                return None;
            }
        }
    }
    Some(steps)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_turn_sim::{Act, Script, Sim, model_reply, recorded_messages, user};
    use octocode_core_contracts::host::HostPort;
    use serde_json::json;

    fn examples() -> Value {
        json!({"steps": [
            {"label":"Parser", "prompt":"Show a parser.", "reason":"CI needs JSON."},
            {"label":"Privacy", "prompt":"Check privacy.", "reason":"Logs may show private paths."},
            {"label":"Release", "prompt":"Draft release notes.", "reason":"Users need migration guidance."}
        ]})
    }

    #[test]
    fn invalid_or_unsafe_arguments_never_result_in_partial_choices() -> Result<(), serde_json::Error>
    {
        let message =
            serde_json::from_value(model_reply("answer", &[], "stop")["normalized"].take())?;
        let payload = examples();
        let rows = &payload["steps"];
        for bad in [
            json!({}),
            json!({"steps": []}),
            json!({"steps": [rows[0].clone()]}),
            json!({"steps": [rows[0], rows[1]]}),
            json!({"steps": [rows[0], rows[1], rows[2], rows[2]]}),
            json!({"steps": [["Parser", "Prompt", "Reason"], rows[1], rows[2]]}),
            json!({"steps": rows, "other": 1}),
            json!({"steps": [{"label":"Extra", "prompt":"A", "reason":"B", "command":true}, rows[1], rows[2]]}),
        ] {
            assert!(parse(&bad.to_string(), &message).is_none(), "{bad}");
        }
        let encoded = payload.to_string();
        assert!(parse(&encoded[..encoded.len() - 1], &message).is_none());
        assert!(parse(&format!("{encoded: <8192}"), &message).is_some());
        assert!(parse(&format!("{encoded: <8193}"), &message).is_none());
        for field in ["Parser", "Show a parser.", "CI needs JSON."] {
            let secret = encoded.replace(field, r"sk-\u0061bcdefghijklmnopqrstuvwxyz");
            assert!(parse(&secret, &message).is_none());
        }
        Ok(())
    }

    #[tokio::test]
    async fn only_turn_finish_sees_validated_next_steps() {
        let mut sim = Sim::new(Script {
            model: Box::new(|_, _| {
                let mut reply = model_reply("answer", &[], "stop");
                reply["nextStepsRaw"] = Value::String(examples().to_string());
                vec![Act::Reply(reply)]
            }),
            ..Script::default()
        });
        let (summary, events) = sim.run(Sim::host_turns(vec![user("go")])).await;
        assert_eq!(summary.requests, 1);
        assert_eq!(summary.text, "answer");
        assert_eq!(summary.usage.total_tokens, 15);
        let finish = sim.tl.calls_of(HostPort::TurnFinish);
        assert_eq!(finish.len(), 1);
        assert_eq!(
            finish[0].payload,
            json!({"turn":1,"toolCallIds":[],"nextSteps":examples()["steps"]})
        );
        assert!(sim.tl.calls_of(HostPort::ToolPrepare).is_empty());
        assert!(sim.tl.calls_of(HostPort::ToolExecute).is_empty());
        assert!(!json!(events).to_string().contains("Parser"));
        assert!(
            !json!(sim.tl.calls_of(HostPort::Event))
                .to_string()
                .contains("Parser")
        );
        assert_eq!(recorded_messages(&sim.tl).len(), 2);
    }

    #[tokio::test]
    async fn next_steps_never_change_failure_handling_or_trigger_repairs() {
        for (text, stop, raw) in [
            ("answer", "length", examples().to_string()),
            ("answer", "aborted", examples().to_string()),
            ("answer", "error", examples().to_string()),
            (" ", "stop", examples().to_string()),
            ("answer", "stop", "malformed".into()),
        ] {
            let mut sim = Sim::new(Script {
                model: Box::new(move |_, _| {
                    let mut reply = model_reply(text, &[], stop);
                    reply["nextStepsRaw"] = Value::String(raw.clone());
                    vec![Act::Reply(reply)]
                }),
                ..Script::default()
            });
            let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
            assert_eq!(summary.requests, 1, "{stop}");
            assert_eq!(
                sim.tl.calls_of(HostPort::TurnFinish)[0].payload,
                json!({"turn":1,"toolCallIds":[]})
            );
            assert_eq!(recorded_messages(&sim.tl)[1]["stopReason"], stop);
        }
    }

    #[tokio::test]
    async fn mixed_next_steps_keep_real_tools_and_do_not_carry_over() {
        let mut sim = Sim::new(Script {
            model: Box::new(|turn, _| {
                let mut reply = if turn == 0 {
                    model_reply("reading", &[("real", "read", json!({}))], "stop")
                } else {
                    model_reply("answer", &[], "stop")
                };
                if turn == 0 {
                    reply["nextStepsRaw"] = Value::String(examples().to_string());
                }
                vec![Act::Reply(reply)]
            }),
            ..Script::default()
        });
        let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
        assert_eq!(summary.requests, 2);
        assert_eq!(sim.tl.count("exec:real"), 1);
        let finish = sim.tl.calls_of(HostPort::TurnFinish);
        assert_eq!(finish.len(), 2);
        assert_eq!(finish[0].payload, json!({"turn":1,"toolCallIds":["real"]}));
        assert_eq!(finish[1].payload, json!({"turn":2,"toolCallIds":[]}));
    }
}
