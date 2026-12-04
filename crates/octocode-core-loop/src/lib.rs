//! The Rust agent loop that sequences host-backed runs, and the 1..=256 parallel run pool.

#![cfg_attr(
    not(test),
    warn(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap
    )
)]
#![deny(clippy::print_stdout, clippy::print_stderr)]

pub mod cache_ledger;
pub mod host_ports;
mod host_turns;
pub mod pool;
pub mod queues;
pub mod session_loop;

#[cfg(test)]
mod host_batch_tests;
#[cfg(test)]
mod host_cache_tests;
#[cfg(test)]
mod host_poll_tests;
#[cfg(test)]
mod host_result_tests;
#[cfg(test)]
mod host_stagger_tests;
#[cfg(test)]
mod host_turn_sim;
#[cfg(test)]
mod host_turn_tests;

#[cfg(test)]
mod tests {
    use crate::pool::AgentPool;
    use crate::session_loop::{NOT_HOST_BACKED, parse_leading_outcome};
    use octocode_core_contracts::messages::{ModelEndpointConfig, ProviderWireApi};
    use octocode_core_contracts::rpc::{
        LoopTexts, PoolCommand, PoolEvent, RunCapabilityLease, StartRunRequest,
    };
    use std::collections::BTreeMap;
    use tokio::sync::mpsc;

    #[test]
    fn the_leading_outcome_is_the_first_status_word() {
        assert_eq!(
            parse_leading_outcome("done\nAll set."),
            Some("done".to_owned())
        );
        assert_eq!(
            parse_leading_outcome("blocked: waiting"),
            Some("blocked".to_owned())
        );
        assert_eq!(
            parse_leading_outcome("partial - half"),
            Some("partial".to_owned())
        );
        assert_eq!(
            parse_leading_outcome("\n  failed\ncrashed"),
            Some("failed".to_owned())
        );
        assert_eq!(parse_leading_outcome("findings\nsummary"), None);
    }

    /// Every run is host-backed: a start request without `hostTurns` settles at once with an error and runs nothing.
    #[tokio::test]
    async fn pool_refuses_a_run_that_is_not_host_backed() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let pool = AgentPool::new(2, 2, tx).unwrap();
        assert!(pool.handle_command(PoolCommand::StartRun {
            run: Box::new(StartRunRequest {
                run_id: "r-direct".to_owned(),
                lease: RunCapabilityLease {
                    run_id: "r-direct".to_owned(),
                    agent_id: "child".to_owned(),
                    cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                    permission_mode: "full".to_owned(),
                    hooks: "off".to_owned(),
                    ..RunCapabilityLease::default()
                },
                endpoint: ModelEndpointConfig {
                    api: ProviderWireApi::AnthropicMessages,
                    url: "http://127.0.0.1:1/unused".to_owned(),
                    model: "m".to_owned(),
                    provider: "faux".to_owned(),
                    headers: BTreeMap::new(),
                    max_tokens: None,
                    temperature: None,
                    prompt_cache_key: None,
                    cache_retention: None,
                },
                host_model: None,
                thinking: None,
                session_id: None,
                prefix_stagger: None,
                cache: None,
                texts: LoopTexts::default(),
                host_turns: None,
                lane: Default::default(),
            }),
        }));
        loop {
            match rx.recv().await.unwrap() {
                PoolEvent::RunSettled {
                    run_id,
                    error,
                    requests,
                    cancelled,
                    ..
                } => {
                    assert_eq!(run_id, "r-direct");
                    let error = error.expect("a refused run settles with an error");
                    assert!(error.contains(NOT_HOST_BACKED), "{error}");
                    assert_eq!(requests, 0);
                    assert!(!cancelled);
                    break;
                }
                PoolEvent::Progress { .. } => panic!("a refused run must not progress"),
                _ => {}
            }
        }
        assert_eq!(pool.active_runs(), 0);
    }

    mod host_port_channel {
        use crate::host_ports::{KIND_CANCELLED, KIND_CLOSED};
        use crate::pool::AgentPool;
        use octocode_core_ai::cancellation::Cancellation;
        use octocode_core_contracts::host::{
            HostCancel, HostChunk, HostError, HostPort, HostReply,
        };
        use octocode_core_contracts::rpc::{PoolCommand, PoolEvent};
        use serde_json::{Value, json};
        use std::sync::{Arc, Mutex};
        use std::time::Duration;
        use tokio::sync::mpsc;

        fn pool() -> (AgentPool, mpsc::UnboundedReceiver<PoolEvent>) {
            let (tx, rx) = mpsc::unbounded_channel();
            let pool = AgentPool::new(1, 1, tx).unwrap();
            (pool, rx)
        }

        async fn next_call(
            rx: &mut mpsc::UnboundedReceiver<PoolEvent>,
        ) -> octocode_core_contracts::host::HostCall {
            match tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap()
            {
                PoolEvent::HostCall(call) => call,
                other => panic!("unexpected event {other:?}"),
            }
        }

        fn chunk(call_id: &str, n: u32) -> PoolCommand {
            PoolCommand::HostChunk(HostChunk {
                call_id: call_id.to_owned(),
                payload: json!(n),
            })
        }

        fn reply(call_id: &str, result: Result<Value, HostError>) -> PoolCommand {
            PoolCommand::HostReply(HostReply {
                call_id: call_id.to_owned(),
                result,
            })
        }

        #[tokio::test]
        async fn echo_call_resolves_with_the_reply_and_leaves_nothing_pending() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let call = ports.call(
                "run-1",
                HostPort::Echo,
                json!({"say": "hi"}),
                |_| {},
                &cancel,
            );
            let host = async {
                let frame = next_call(&mut rx).await;
                assert_eq!(frame.run_id, "run-1");
                assert_eq!(frame.port, HostPort::Echo);
                assert_eq!(ports.pending_calls(), 1);
                pool.handle_command(reply(&frame.call_id, Ok(frame.payload)));
            };
            let (result, ()) = tokio::join!(call, host);
            assert_eq!(result.unwrap(), json!({"say": "hi"}));
            assert_eq!(ports.pending_calls(), 0);
        }

        #[tokio::test]
        async fn chunks_arrive_in_order_before_the_reply() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&seen);
            let call = ports.call(
                "run-1",
                HostPort::Echo,
                json!(null),
                move |c| sink.lock().unwrap().push(c),
                &cancel,
            );
            let host = async {
                let frame = next_call(&mut rx).await;
                for n in 0..50 {
                    pool.handle_command(chunk(&frame.call_id, n));
                }
                pool.handle_command(reply(&frame.call_id, Ok(json!("done"))));
            };
            let (result, ()) = tokio::join!(call, host);
            assert_eq!(result.unwrap(), json!("done"));
            let seen: Vec<Value> = seen.lock().unwrap().clone();
            assert_eq!(seen, (0..50).map(|n| json!(n)).collect::<Vec<_>>());
            assert_eq!(ports.pending_calls(), 0);
        }

        #[tokio::test]
        async fn an_error_reply_resolves_the_call_as_an_error() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let call = ports.call("run-1", HostPort::Echo, json!(null), |_| {}, &cancel);
            let host = async {
                let frame = next_call(&mut rx).await;
                let error = HostError {
                    message: "boom".to_owned(),
                    kind: None,
                };
                pool.handle_command(reply(&frame.call_id, Err(error)));
            };
            let (result, ()) = tokio::join!(call, host);
            assert_eq!(result.unwrap_err().message, "boom");
            assert_eq!(ports.pending_calls(), 0);
        }

        #[tokio::test]
        async fn cancelling_the_run_emits_host_cancel_and_ignores_a_late_reply() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&seen);
            let call = ports.call(
                "run-1",
                HostPort::Echo,
                json!(null),
                move |c| sink.lock().unwrap().push(c),
                &cancel,
            );
            let host = async {
                let frame = next_call(&mut rx).await;
                pool.handle_command(chunk(&frame.call_id, 1));
                tokio::task::yield_now().await;
                cancel.cancel();
                frame
            };
            let (result, frame) = tokio::join!(call, host);
            let error = result.unwrap_err();
            assert_eq!(error.kind.as_deref(), Some(KIND_CANCELLED));
            assert_eq!(ports.pending_calls(), 0);
            match rx.recv().await.unwrap() {
                PoolEvent::HostCancel(HostCancel { call_id }) => assert_eq!(call_id, frame.call_id),
                other => panic!("expected host_cancel, got {other:?}"),
            }
            // A late chunk and reply find no call and change nothing.
            pool.handle_command(chunk(&frame.call_id, 2));
            pool.handle_command(reply(&frame.call_id, Ok(json!("late"))));
            assert_eq!(ports.pending_calls(), 0);
            assert!(
                rx.try_recv().is_err(),
                "a late reply must not emit anything"
            );
            assert!(seen.lock().unwrap().len() <= 1);
        }

        #[tokio::test]
        async fn a_reply_or_chunk_for_an_unknown_call_is_ignored() {
            let (pool, mut rx) = pool();
            assert!(pool.handle_command(chunk("nope", 1)));
            assert!(pool.handle_command(reply("nope", Ok(json!(1)))));
            assert_eq!(pool.host_ports().pending_calls(), 0);
            assert!(rx.try_recv().is_err());
        }

        #[tokio::test]
        async fn ending_a_run_cancels_its_calls_and_keeps_other_runs() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let a = ports.call("run-a", HostPort::Echo, json!(null), |_| {}, &cancel);
            let b = ports.call("run-b", HostPort::Echo, json!(null), |_| {}, &cancel);
            let host = async {
                let first = next_call(&mut rx).await;
                let second = next_call(&mut rx).await;
                let (a_id, b_id) = if first.run_id == "run-a" {
                    (first.call_id, second.call_id)
                } else {
                    (second.call_id, first.call_id)
                };
                assert_eq!(ports.pending_calls(), 2);
                ports.end_run("run-a");
                match rx.recv().await.unwrap() {
                    PoolEvent::HostCancel(HostCancel { call_id }) => assert_eq!(call_id, a_id),
                    other => panic!("expected host_cancel, got {other:?}"),
                }
                assert_eq!(ports.pending_calls(), 1);
                pool.handle_command(reply(&b_id, Ok(json!("b"))));
            };
            let (a, b, ()) = tokio::join!(a, b, host);
            assert_eq!(a.unwrap_err().kind.as_deref(), Some(KIND_CANCELLED));
            assert_eq!(b.unwrap(), json!("b"));
            assert_eq!(ports.pending_calls(), 0);
        }

        #[tokio::test]
        async fn a_dropped_call_leaves_nothing_pending_and_tells_the_host() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let mut call =
                Box::pin(ports.call("run-1", HostPort::Echo, json!(null), |_| {}, &cancel));
            assert!(
                tokio::time::timeout(Duration::from_millis(50), &mut call)
                    .await
                    .is_err()
            );
            let frame = next_call(&mut rx).await;
            drop(call);
            assert_eq!(ports.pending_calls(), 0);
            match rx.recv().await.unwrap() {
                PoolEvent::HostCancel(HostCancel { call_id }) => assert_eq!(call_id, frame.call_id),
                other => panic!("expected host_cancel, got {other:?}"),
            }
        }

        #[tokio::test]
        async fn a_closed_event_channel_fails_the_call_without_leaking() {
            let (pool, rx) = pool();
            drop(rx);
            let ports = pool.host_ports();
            let error = ports
                .call(
                    "run-1",
                    HostPort::Echo,
                    json!(null),
                    |_| {},
                    &Cancellation::new(),
                )
                .await
                .unwrap_err();
            assert_eq!(error.kind.as_deref(), Some(KIND_CLOSED));
            assert_eq!(ports.pending_calls(), 0);
        }

        #[test]
        fn the_new_frames_have_their_wire_names() {
            let command: PoolCommand = serde_json::from_str(
                r#"{"type":"host_reply","callId":"c","ok":true,"payload":{"a":1}}"#,
            )
            .unwrap();
            assert!(matches!(command, PoolCommand::HostReply(_)));
            let command: PoolCommand =
                serde_json::from_str(r#"{"type":"host_chunk","callId":"c","payload":3}"#).unwrap();
            assert!(matches!(command, PoolCommand::HostChunk(_)));
            let event = serde_json::to_value(PoolEvent::HostCancel(HostCancel {
                call_id: "c".to_owned(),
            }))
            .unwrap();
            assert_eq!(event, json!({"type": "host_cancel", "callId": "c"}));
        }
    }
}
