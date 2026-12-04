//! A host-backed run that is told to wait for its siblings' cache entry (`prefixStagger` of its start request): the
//! leader of a prompt-cache key warms the provider's prefix, and a follower waits for the leader's first response bytes.

use crate::host_turn_sim::{Act, Script, Sim, chunk, model_reply, user};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_contracts::rpc::PrefixStaggerConfig;
use serde_json::json;
use std::time::{Duration, Instant};

const KEY: &str = "cache-key-1";

fn staggered(sim: &mut Sim) {
    sim.cache_key = Some(KEY.to_owned());
    sim.prefix_stagger = Some(PrefixStaggerConfig {
        ttl_ms: 60_000,
        max_wait_ms: 5_000,
    });
}

#[tokio::test]
async fn the_first_chunk_of_a_leader_run_warms_the_key_for_waiting_siblings() {
    let mut sim = Sim::new(Script {
        model: Box::new(|_, _| {
            vec![
                chunk(json!({ "type": "text_delta", "contentIndex": 0, "delta": "x" })),
                // The reply comes long after the first bytes: the sibling must not wait for it.
                crate::host_turn_sim::later(1_500, Act::Reply(model_reply("done", &[], "stop"))),
            ]
        }),
        ..Script::default()
    });
    staggered(&mut sim);
    let gate = sim.stagger.clone();
    let log = sim.tl.clone();
    let follower = tokio::spawn(async move {
        log.wait_for("model").await;
        let started = Instant::now();
        let permit = gate
            .acquire(
                Some(KEY),
                Duration::from_secs(60),
                Some(Duration::from_secs(5)),
                &Cancellation::new(),
            )
            .await;
        (permit.is_ok(), started.elapsed())
    });
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(summary.error.is_none());
    let (ok, waited) = follower.await.unwrap();
    assert!(ok);
    assert!(
        waited < Duration::from_millis(1_000),
        "the follower waited {waited:?}: it should have waited for the first bytes only"
    );
}

#[tokio::test]
async fn a_follower_run_makes_no_request_until_the_leader_warmed_the_key_and_a_cancel_ends_its_wait()
 {
    let mut sim = Sim::new(Script::default());
    staggered(&mut sim);
    // A sibling holds the key and never warms it.
    let held = sim
        .stagger
        .acquire(
            Some(KEY),
            Duration::from_secs(60),
            Some(Duration::from_secs(5)),
            &Cancellation::new(),
        )
        .await
        .expect("the first acquire leads");
    let stop = sim.cancel.clone();
    let canceller = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        stop.cancel();
    });
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    canceller.await.unwrap();
    assert!(summary.cancelled);
    assert_eq!(
        sim.tl.count("model"),
        0,
        "no request was sent while waiting"
    );
    drop(held);
}

#[tokio::test]
async fn a_run_without_a_stagger_never_waits_for_a_held_key() {
    let mut sim = Sim::new(Script::default());
    sim.cache_key = Some(KEY.to_owned());
    let _held = sim
        .stagger
        .acquire(
            Some(KEY),
            Duration::from_secs(60),
            None,
            &Cancellation::new(),
        )
        .await
        .expect("the first acquire leads");
    let (summary, _) = sim.run(Sim::host_turns(vec![user("go")])).await;
    assert!(summary.error.is_none());
    assert_eq!(sim.tl.count("model"), 1);
}
