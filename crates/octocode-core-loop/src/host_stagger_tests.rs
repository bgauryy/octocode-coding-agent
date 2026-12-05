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

/// A sibling run of `leader`'s key in the same pool: it shares the gate and records when its request is made.
fn sibling_of(leader: &Sim, asked: &std::sync::Arc<std::sync::Mutex<Vec<Instant>>>) -> Sim {
    let asked = std::sync::Arc::clone(asked);
    let mut sibling = Sim::new(Script {
        model: Box::new(move |_, _| {
            asked.lock().unwrap().push(Instant::now());
            vec![Act::Reply(model_reply("done", &[], "stop"))]
        }),
        ..Script::default()
    });
    sibling.stagger = leader.stagger.clone();
    sibling.cache_key = leader.cache_key.clone();
    sibling.prefix_stagger = leader.prefix_stagger;
    sibling
}

type Asked = std::sync::Arc<std::sync::Mutex<Vec<Instant>>>;

#[tokio::test]
async fn siblings_of_one_key_wait_once_for_the_leader_and_ask_when_its_first_bytes_arrive() {
    let mut leader = Sim::new(Script {
        model: Box::new(|_, _| {
            vec![
                crate::host_turn_sim::later(
                    300,
                    Act::Chunk(
                        json!({ "event": { "type": "text_delta", "contentIndex": 0, "delta": "x" } }),
                    ),
                ),
                crate::host_turn_sim::later(1_500, Act::Reply(model_reply("done", &[], "stop"))),
            ]
        }),
        ..Script::default()
    });
    staggered(&mut leader);
    let asked: Asked = Asked::default();
    let mut followers: Vec<Sim> = (0..3).map(|_| sibling_of(&leader, &asked)).collect();
    let started = Instant::now();
    let leading =
        tokio::spawn(async move { leader.run(Sim::host_turns(vec![user("go")])).await.0 });
    // The leader takes the key before its siblings ask.
    tokio::time::sleep(Duration::from_millis(50)).await;
    let mut runs = Vec::new();
    for follower in &mut followers {
        runs.push(follower.run(Sim::host_turns(vec![user("go")])));
    }
    let results = futures_util::future::join_all(runs).await;
    assert!(results.iter().all(|(summary, _)| summary.error.is_none()));
    assert!(leading.await.unwrap().error.is_none());
    let asked = asked.lock().unwrap().clone();
    assert_eq!(asked.len(), 3, "every follower asked once");
    for at in asked {
        let waited = at.duration_since(started);
        assert!(
            waited >= Duration::from_millis(250),
            "a follower asked after {waited:?}, before the leader's first bytes"
        );
        assert!(
            waited < Duration::from_millis(1_200),
            "a follower asked after {waited:?}: it waited for the leader's whole reply"
        );
    }
}

#[tokio::test]
async fn a_leader_run_that_fails_before_any_bytes_releases_its_waiting_siblings() {
    let mut leader = Sim::new(Script {
        model: Box::new(|_, _| vec![crate::host_turn_sim::later(300, Act::Fail("provider down"))]),
        ..Script::default()
    });
    staggered(&mut leader);
    let asked: Asked = Asked::default();
    let mut follower = sibling_of(&leader, &asked);
    let started = Instant::now();
    let leading =
        tokio::spawn(async move { leader.run(Sim::host_turns(vec![user("go")])).await.0 });
    tokio::time::sleep(Duration::from_millis(50)).await;
    let (summary, _) = follower.run(Sim::host_turns(vec![user("go")])).await;
    assert!(summary.error.is_none());
    assert!(leading.await.unwrap().error.is_some());
    let waited = asked.lock().unwrap()[0].duration_since(started);
    assert!(
        waited >= Duration::from_millis(250),
        "asked after {waited:?}"
    );
    assert!(
        waited < Duration::from_millis(2_000),
        "the follower waited {waited:?}: the failed leader should have released it, not maxWait (5s)"
    );
}

#[tokio::test]
async fn a_cancelled_leader_run_releases_its_waiting_siblings() {
    let mut leader = Sim::new(Script {
        // The request is never answered by the provider; the cancel ends it.
        model: Box::new(|_, _| vec![Act::Silent]),
        ..Script::default()
    });
    staggered(&mut leader);
    let asked: Asked = Asked::default();
    let mut follower = sibling_of(&leader, &asked);
    let stop = leader.cancel.clone();
    let started = Instant::now();
    let leading =
        tokio::spawn(async move { leader.run(Sim::host_turns(vec![user("go")])).await.0 });
    tokio::time::sleep(Duration::from_millis(50)).await;
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        stop.cancel();
    });
    let (summary, _) = follower.run(Sim::host_turns(vec![user("go")])).await;
    assert!(summary.error.is_none());
    assert!(leading.await.unwrap().cancelled);
    let waited = asked.lock().unwrap()[0].duration_since(started);
    assert!(
        waited >= Duration::from_millis(250),
        "asked after {waited:?}"
    );
    assert!(
        waited < Duration::from_millis(2_000),
        "asked after {waited:?}"
    );
}

#[tokio::test]
async fn a_follower_run_waits_at_most_max_wait_for_a_leader_that_never_warms() {
    let mut follower_sim = Sim::new(Script::default());
    follower_sim.cache_key = Some(KEY.to_owned());
    follower_sim.prefix_stagger = Some(PrefixStaggerConfig {
        ttl_ms: 60_000,
        max_wait_ms: 200,
    });
    let _held = follower_sim
        .stagger
        .acquire(
            Some(KEY),
            Duration::from_secs(60),
            None,
            &Cancellation::new(),
        )
        .await
        .expect("the first acquire leads");
    let started = Instant::now();
    let (summary, _) = follower_sim.run(Sim::host_turns(vec![user("go")])).await;
    let waited = started.elapsed();
    assert!(summary.error.is_none());
    assert_eq!(follower_sim.tl.count("model"), 1);
    assert!(waited >= Duration::from_millis(200), "ran after {waited:?}");
    assert!(waited < Duration::from_secs(3), "ran after {waited:?}");
}
