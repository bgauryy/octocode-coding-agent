//! Tool calls that launch processes take a permit of the runtime's shell limit for as long as the host runs them,
//! after their scheduling barrier and approval; others never wait for one.

use crate::host_turn_sim::{Act, Script, Sim, later, tool_ok, tool_use, user};
use serde_json::json;

/// The most `exec:` calls open at once in the timeline, counting a call until its reply.
fn peak_open_execs(labels: &[String]) -> usize {
    let (mut open, mut peak) = (0_usize, 0_usize);
    for label in labels {
        if label.starts_with("exec:") {
            open += 1;
            peak = peak.max(open);
        } else if label.starts_with("reply:exec:") {
            open = open.saturating_sub(1);
        }
    }
    peak
}

fn process_batch_script(calls: &'static [(&'static str, &'static str)]) -> Script {
    let model: crate::host_turn_sim::ModelHandler = Box::new(move |n, _| {
        if n == 0 {
            let calls: Vec<_> = calls
                .iter()
                .map(|(id, _)| (*id, "bash", json!({ "command": "true" })))
                .collect();
            vec![Act::Reply(tool_use(&calls))]
        } else {
            vec![Act::Reply(crate::host_turn_sim::model_reply(
                "done",
                &[],
                "stop",
            ))]
        }
    });
    let prepare: crate::host_turn_sim::Handler<Vec<Act>> = Box::new(move |call| {
        let id = call.payload["toolCallId"].as_str().unwrap_or("");
        let run = calls
            .iter()
            .find(|(call_id, _)| *call_id == id)
            .map_or("shared", |(_, run)| *run);
        vec![Act::Reply(json!({ "run": run, "launchesProcess": true }))]
    });
    Script {
        model,
        prepare,
        execute: Box::new(|_| vec![later(25, Act::Reply(tool_ok("ok")))]),
        ..Script::default()
    }
}

#[tokio::test]
async fn process_tools_stay_within_the_shell_limit_and_keep_exclusive_order() {
    static CALLS: [(&str, &str); 5] = [
        ("p1", "shared"),
        ("p2", "shared"),
        ("p3", "shared"),
        ("x", "exclusive"),
        ("p4", "shared"),
    ];
    let mut sim = Sim::new(process_batch_script(&CALLS));
    sim.shell_permits = 2;
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(summary.error.is_none(), "{:?}", summary.error);
    let labels = sim.tl.labels();
    for (id, _) in CALLS {
        assert_eq!(
            sim.tl.count(&format!("exec:{id}")),
            1,
            "{id} ran once: {labels:?}"
        );
    }
    assert_eq!(peak_open_execs(&labels), 2, "{labels:?}");
    // The exclusive call waits for every earlier call and holds back the later one.
    for earlier in ["p1", "p2", "p3"] {
        assert!(sim.tl.at(&format!("reply:exec:{earlier}")) < sim.tl.at("exec:x"));
    }
    assert!(sim.tl.at("reply:exec:x") < sim.tl.at("exec:p4"));
    assert_eq!(sim.shell_available(), 2, "every permit came back");
}

#[tokio::test]
async fn a_cancelled_process_tool_holds_its_permit_until_the_host_cleans_up() {
    static CALLS: [(&str, &str); 2] = [("p1", "shared"), ("p2", "shared")];
    let mut script = process_batch_script(&CALLS);
    script.execute = Box::new(|call| {
        if call.payload["toolCallId"] == "p1" {
            vec![Act::Silent]
        } else {
            vec![Act::Reply(tool_ok("ok"))]
        }
    });
    // The host answers the cancel once its process is gone.
    script.on_cancel = Box::new(|label| {
        if label == "exec:p1" {
            vec![later(40, Act::Reply(tool_ok("killed")))]
        } else {
            Vec::new()
        }
    });
    let mut sim = Sim::new(script);
    sim.shell_permits = 1;
    let tl = sim.tl.clone();
    let cancel = sim.cancel.clone();
    tokio::spawn(async move {
        tl.wait_for("exec:p1").await;
        assert_eq!(peak_open_execs(&tl.labels()), 1);
        cancel.cancel();
    });
    let _ = sim.run(Sim::host_turns(vec![user("go")])).await;
    let labels = sim.tl.labels();
    assert!(
        !sim.tl.has("exec:p2") || sim.tl.at("reply:exec:p1") < sim.tl.at("exec:p2"),
        "{labels:?}"
    );
    assert_eq!(peak_open_execs(&labels), 1, "{labels:?}");
    // The permit returns only after cleanup, once the run has settled.
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    assert_eq!(
        sim.shell_available(),
        1,
        "the permit came back after cleanup"
    );
}

#[tokio::test]
async fn tools_that_launch_no_process_never_wait_for_a_shell_permit() {
    static CALLS: [(&str, &str); 3] = [("r1", "shared"), ("r2", "shared"), ("r3", "shared")];
    let mut script = process_batch_script(&CALLS);
    script.prepare = Box::new(|_| vec![Act::Reply(json!({ "run": "shared" }))]);
    let mut sim = Sim::new(script);
    sim.shell_permits = 1;
    let _ = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert_eq!(peak_open_execs(&sim.tl.labels()), 3);
}
