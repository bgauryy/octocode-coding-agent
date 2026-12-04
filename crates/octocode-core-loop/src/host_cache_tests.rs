//! The cache ledger of a host-backed run in the pool: kept per reply, readable while the run lives, handed over when it
//! settles, and continued by a resumed run.

use crate::cache_ledger::{cache_state, now_ms};
use crate::host_turn_sim::{Sim, user};
use crate::pool::AgentPool;
use octocode_core_contracts::host::{HostPort, HostReply};
use octocode_core_contracts::rpc::{
    CacheFacts, CacheStartConfig, CacheStateKind, ColdCause, PoolCommand, PoolEvent,
    StartRunRequest,
};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::mpsc;

/// A `model.stream` reply whose usage reports one cached token, as a provider with a prompt cache does.
fn model_reply_with_cache(text: &str, calls: &[(&str, &str, Value)], stop: &str) -> Value {
    let mut reply = crate::host_turn_sim::model_reply(text, calls, stop);
    reply["message"]["usage"]["cacheRead"] = json!(1);
    reply["normalized"]["usage"]["cacheRead"] = json!(1);
    reply
}

fn request(
    cwd: &std::path::Path,
    model_id: &str,
    cache: Option<CacheStartConfig>,
) -> StartRunRequest {
    let mut request = crate::host_turn_tests::host_start_request(
        "run-1",
        &cwd.to_string_lossy(),
        Sim::host_turns(vec![user("go")]),
    );
    model_id.clone_into(&mut request.endpoint.model);
    request.endpoint.prompt_cache_key = Some("cache-k".to_owned());
    if let Some(model) = request.host_model.as_mut() {
        model_id.clone_into(&mut model.id);
    }
    request.cache = cache;
    request
}

/// Serves a pool run's ports (a tool call for the first `tool_turns` model requests, then a closing reply) and calls
/// `on_model_call(turn)` before each model reply; returns the `RunSettled` event.
async fn serve_pool_run(
    pool: &AgentPool,
    rx: &mut mpsc::UnboundedReceiver<PoolEvent>,
    tool_turns: u32,
    mut on_model_call: impl FnMut(u32),
) -> PoolEvent {
    let mut turn = 0;
    loop {
        match tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .unwrap()
            .unwrap()
        {
            PoolEvent::HostCall(call) => {
                let result = match call.port {
                    HostPort::ModelStream => {
                        turn += 1;
                        on_model_call(turn);
                        if turn <= tool_turns {
                            model_reply_with_cache(
                                "",
                                &[(&format!("c{turn}"), "read", json!({}))],
                                "toolUse",
                            )
                        } else {
                            model_reply_with_cache("done\nok", &[], "stop")
                        }
                    }
                    HostPort::TurnBegin => json!({ "proceed": true }),
                    HostPort::TurnFinish => json!({ "continue": true }),
                    HostPort::ToolPrepare => json!({ "run": "shared" }),
                    HostPort::ToolExecute => crate::host_turn_sim::tool_ok("body"),
                    _ => json!({}),
                };
                pool.handle_command(PoolCommand::HostReply(HostReply {
                    call_id: call.call_id,
                    result: Ok(result),
                }));
            }
            settled @ PoolEvent::RunSettled { .. } => return settled,
            _ => {}
        }
    }
}

fn settled_cache(event: PoolEvent) -> Option<CacheFacts> {
    let PoolEvent::RunSettled { cache, .. } = event else {
        panic!("not a settle");
    };
    cache
}

fn pool() -> (AgentPool, mpsc::UnboundedReceiver<PoolEvent>) {
    let (tx, rx) = mpsc::unbounded_channel();
    (AgentPool::new(1, 1, tx).unwrap(), rx)
}

#[tokio::test]
async fn the_pool_keeps_a_cache_ledger_per_reply_readable_while_the_run_lives_and_sent_on_settle() {
    let dir = tempfile::tempdir().unwrap();
    let (pool, mut rx) = pool();
    let cache = CacheStartConfig {
        lifetime_ms: Some(300_000),
        prior: None,
    };
    let before = now_ms();
    pool.handle_command(PoolCommand::StartRun {
        run: Box::new(request(dir.path(), "model-x", Some(cache))),
    });
    let mut seen_live = Vec::new();
    let settled = serve_pool_run(&pool, &mut rx, 1, |turn| {
        seen_live.push((turn, pool.cache_facts("run-1")));
    })
    .await;
    // Before the first request there is nothing to show; before the second, the first reply's facts.
    assert_eq!(seen_live[0], (1, None));
    let live = seen_live[1].1.clone().expect("facts after one reply");
    assert_eq!(live.requests, 1);
    assert_eq!(
        (
            live.prompt_tokens,
            live.cache_read_tokens,
            live.cache_write_tokens
        ),
        (11, 1, 0)
    );
    assert_eq!(
        (
            live.provider.as_str(),
            live.model.as_str(),
            live.cache_key.as_deref()
        ),
        ("faux", "model-x", Some("cache-k"))
    );
    assert_eq!(live.lifetime_ms, Some(300_000));
    assert!(live.request_at_ms >= before && live.request_at_ms <= now_ms());
    assert_eq!(
        cache_state(&live, live.request_at_ms + 1_000).state,
        CacheStateKind::Warm
    );

    let facts = settled_cache(settled).expect("the settle carries the ledger");
    assert_eq!(facts.requests, 2);
    assert!(facts.request_at_ms >= live.request_at_ms);
    // A settled run is no longer live.
    assert_eq!(pool.cache_facts("run-1"), None);
}

#[tokio::test]
async fn a_run_without_a_cache_lifetime_reports_facts_the_rule_calls_unknown() {
    let dir = tempfile::tempdir().unwrap();
    let (pool, mut rx) = pool();
    pool.handle_command(PoolCommand::StartRun {
        run: Box::new(request(dir.path(), "model-x", None)),
    });
    let facts = settled_cache(serve_pool_run(&pool, &mut rx, 0, |_| {}).await).expect("facts");
    assert_eq!(facts.lifetime_ms, None);
    assert_eq!(
        cache_state(&facts, facts.request_at_ms).state,
        CacheStateKind::Unknown
    );
}

#[tokio::test]
async fn a_resumed_run_continues_the_saved_ledger_and_is_cold_until_its_first_reply_on_another_model()
 {
    let prior = CacheFacts {
        provider: "faux".to_owned(),
        model: "model-x".to_owned(),
        cache_key: Some("cache-k".to_owned()),
        lifetime_ms: Some(300_000),
        request_at_ms: 1_000,
        prompt_tokens: 40_000,
        cache_read_tokens: 39_000,
        cache_write_tokens: 1_000,
        requests: 3,
        reported_cache: true,
        prefix_moved: None,
    };
    for (model_id, cold_at_start) in [("model-x", false), ("model-y", true)] {
        let dir = tempfile::tempdir().unwrap();
        let (pool, mut rx) = pool();
        let cache = CacheStartConfig {
            lifetime_ms: Some(300_000),
            prior: Some(prior.clone()),
        };
        pool.handle_command(PoolCommand::StartRun {
            run: Box::new(request(dir.path(), model_id, Some(cache))),
        });
        let mut at_first_request = None;
        let settled = serve_pool_run(&pool, &mut rx, 0, |turn| {
            if turn == 1 {
                at_first_request = pool.cache_facts("run-1");
            }
        })
        .await;
        let start = at_first_request.expect("the prior facts are live at the start");
        assert_eq!(start.requests, 3);
        let state = cache_state(&start, 2_000);
        if cold_at_start {
            assert_eq!(state.state, CacheStateKind::Cold);
            assert_eq!(state.cold_cause, Some(ColdCause::ModelChanged));
        } else {
            assert_eq!(state.state, CacheStateKind::Warm);
        }
        let facts = settled_cache(settled).expect("facts");
        assert_eq!(facts.requests, 4);
        assert_eq!(facts.model, model_id);
        assert_eq!(facts.prefix_moved, None);
    }
}
