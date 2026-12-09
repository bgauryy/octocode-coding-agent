//! What the loop hands the host for a tool result and what it does when a call cannot be served: the host's result
//! reaches the next step unchanged, a failed or unreadable reply becomes an error result the model sees.

use crate::host_turn_sim::{Act, Script, Sim, model_reply, results_of_ids, tool_use, user};
use octocode_core_contracts::host::HostPort;
use serde_json::{Value, json};

/// A script whose first request asks for one `read` call (`c1`) and whose second ends the run; `execute` answers it.
fn one_call(
    execute: impl FnMut(&octocode_core_contracts::host::HostCall) -> Vec<Act> + Send + 'static,
) -> Script {
    Script {
        model: Box::new(|n, _| {
            vec![Act::Reply(if n == 0 {
                tool_use(&[("c1", "read", json!({ "path": "a.rs" }))])
            } else {
                model_reply("done", &[], "stop")
            })]
        }),
        execute: Box::new(execute),
        ..Script::default()
    }
}

fn first_result(sim: &Sim) -> Value {
    results_of_ids(
        &sim.tl,
        &sim.tl.calls_of(HostPort::TurnFinish)[0].payload["toolCallIds"],
    )[0]
    .clone()
}

#[tokio::test]
async fn a_tool_result_with_an_image_block_details_and_structured_content_reaches_the_host_unchanged()
 {
    let mut sim = Sim::new(one_call(|_| {
        vec![
            Act::Chunk(
                json!({ "partial": { "content": [{ "type": "text", "text": "scanning" }], "isError": false } }),
            ),
            Act::Reply(json!({
                "content": [
                    { "type": "text", "text": "a.rs body" },
                    { "type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png" }
                ],
                "details": { "path": "a.rs", "whole": true },
                "structuredContent": { "lines": 1, "files": ["a.rs"] },
                "isError": false
            })),
        ]
    }));
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(summary.error, None);
    assert_eq!(summary.requests, 2);

    let result = first_result(&sim);
    assert_eq!(result["role"], "toolResult");
    assert_eq!(result["toolCallId"], "c1");
    assert_eq!(result["toolName"], "read");
    assert_eq!(result["isError"], false);
    assert_eq!(
        result["content"],
        json!([
            { "type": "text", "text": "a.rs body" },
            { "type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png" }
        ])
    );
    assert_eq!(result["details"], json!({ "path": "a.rs", "whole": true }));
    assert_eq!(
        result["structuredContent"],
        json!({ "lines": 1, "files": ["a.rs"] })
    );
    // The host ran the call once, with the call's own input.
    let executes = sim.tl.calls_of(HostPort::ToolExecute);
    assert_eq!(executes.len(), 1);
    assert_eq!(executes[0].payload["input"], json!({ "path": "a.rs" }));
}

#[tokio::test]
async fn a_host_error_reply_becomes_an_error_result_the_run_goes_on_with() {
    let mut sim = Sim::new(one_call(|_| {
        vec![Act::Fail("permission refused by the host")]
    }));
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(summary.error, None);
    assert_eq!(summary.requests, 2, "the failed call does not end the run");

    let result = first_result(&sim);
    assert_eq!(result["isError"], true);
    assert_eq!(
        result["content"][0]["text"],
        "permission refused by the host"
    );
    assert!(sim.tl.has("ev:tool_execution_end:c1"));
}

#[tokio::test]
async fn a_malformed_tool_reply_becomes_an_error_result() {
    let mut sim = Sim::new(one_call(|_| vec![Act::Reply(json!({ "nonsense": true }))]));
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(summary.error, None);
    assert_eq!(summary.requests, 2);
    assert_eq!(first_result(&sim)["isError"], true);
}
