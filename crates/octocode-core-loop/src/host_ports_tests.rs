use super::*;

#[tokio::test]
async fn host_disconnect_after_publication_releases_pending_calls_but_keeps_replies() {
    let (tx, mut rx) = mpsc::channel(16);
    let ports = HostPorts::new(tx);
    let mut answered = ports
        .open("run", HostPort::Echo, Value::Null)
        .expect("call");
    let mut waiting = ports
        .open("run", HostPort::Echo, Value::Null)
        .expect("call");
    let PoolEvent::HostCall(call) = rx.try_recv().expect("request") else {
        panic!("expected call")
    };
    ports.handle_reply(HostReply {
        call_id: call.call_id,
        result: Ok(Value::Null),
    });
    drop(rx);
    assert!(matches!(
        answered.next().await,
        CallEvent::Reply(Ok(Value::Null))
    ));
    let result = tokio::time::timeout(std::time::Duration::from_secs(1), waiting.next())
        .await
        .expect("receiver disconnect should wake the caller");
    assert!(
        matches!(result, CallEvent::Reply(Err(err)) if err.kind.as_deref() == Some(KIND_CLOSED))
    );
    assert_eq!(ports.pending_calls(), 0);
}

#[tokio::test]
async fn cancelled_call_never_reaches_the_host() {
    let (tx, mut rx) = mpsc::channel(16);
    let ports = HostPorts::new(tx);
    let cancel = Cancellation::new();
    cancel.cancel();
    let err = ports
        .call("run", HostPort::Echo, Value::Null, |_| {}, &cancel)
        .await
        .expect_err("cancelled");
    assert_eq!(err.kind.as_deref(), Some(KIND_CANCELLED));
    assert_eq!(ports.pending_calls(), 0);
    assert!(rx.try_recv().is_err());
}

#[test]
fn shutdown_during_abort_grace_sends_only_one_cancel() {
    for close in [false, true] {
        let (tx, mut rx) = mpsc::channel(16);
        let ports = HostPorts::new(tx);
        let mut open = ports
            .open("run", HostPort::Echo, Value::Null)
            .expect("call");
        assert!(matches!(rx.try_recv(), Ok(PoolEvent::HostCall(_))));
        open.abort();
        open.abort();
        assert_eq!(ports.pending_calls(), 1);
        if close {
            ports.close();
        } else {
            ports.end_run("run");
        }
        assert_eq!(ports.pending_calls(), 0);
        drop(open);
        assert!(matches!(rx.try_recv(), Ok(PoolEvent::HostCancel(_))));
        assert!(rx.try_recv().is_err());
    }
}

#[tokio::test]
async fn abort_racing_a_reply_keeps_the_result_and_skips_late_cancel() {
    for abort_first in [true, false] {
        let (tx, mut rx) = mpsc::channel(16);
        let ports = HostPorts::new(tx);
        let mut open = ports
            .open("run", HostPort::Echo, Value::Null)
            .expect("call");
        let PoolEvent::HostCall(call) = rx.try_recv().expect("request") else {
            panic!("expected call")
        };
        if abort_first {
            open.abort();
            assert!(matches!(rx.try_recv(), Ok(PoolEvent::HostCancel(_))));
        }
        ports.handle_reply(HostReply {
            call_id: call.call_id,
            result: Ok(Value::Null),
        });
        open.abort();
        assert!(matches!(
            open.next().await,
            CallEvent::Reply(Ok(Value::Null))
        ));
        drop(open);
        assert!(rx.try_recv().is_err());
    }
}

#[test]
fn detached_updates_do_not_wait_or_send_cancels_and_respect_close() {
    let (tx, mut rx) = mpsc::channel(16);
    let ports = HostPorts::new(tx);
    ports.send_delta("run", Value::Null).expect("send");
    assert_eq!(ports.pending_calls(), 0);
    ports.close();
    assert!(ports.send_delta("run", Value::Null).is_err());
    let PoolEvent::HostCall(call) = rx.try_recv().expect("first delta") else {
        panic!("expected event")
    };
    assert_eq!(call.port, HostPort::Event);
    assert!(rx.try_recv().is_err());
}

#[test]
fn open_assigns_monotonic_call_ids_without_uuid() {
    let (tx, mut rx) = mpsc::channel(16);
    let ports = HostPorts::new(tx);
    let call_a = ports
        .open("run-1", HostPort::Echo, Value::Null)
        .expect("open first call");
    let call_b = ports
        .open("run-1", HostPort::Echo, Value::Null)
        .expect("open second call");

    let first = match rx.try_recv().expect("first event") {
        PoolEvent::HostCall(call) => call.call_id,
        other => panic!("unexpected event: {other:?}"),
    };
    let second = match rx.try_recv().expect("second event") {
        PoolEvent::HostCall(call) => call.call_id,
        other => panic!("unexpected event: {other:?}"),
    };
    assert_eq!(first, "hc-1");
    assert_eq!(second, "hc-2");

    call_a.detach();
    call_b.detach();
}

#[tokio::test]
async fn stalled_consumer_bounds_per_call_chunks() {
    let (tx, mut rx) = mpsc::channel(16);
    let ports = HostPorts::new(tx);
    let mut open = ports
        .open("run-1", HostPort::ModelStream, Value::Null)
        .expect("open call");
    let PoolEvent::HostCall(call) = rx.try_recv().expect("host call") else {
        panic!("expected host call");
    };
    for i in 0..5_000 {
        ports.handle_chunk(HostChunk {
            call_id: call.call_id.clone(),
            payload: serde_json::json!(i),
        });
    }
    assert_eq!(
        ports.pending_calls(),
        0,
        "overflowing per-call chunks should abort and close the pending entry"
    );
    assert!(matches!(rx.try_recv(), Ok(PoolEvent::HostCancel(_))));
    let mut seen_chunks = 0_usize;
    let final_reply = loop {
        match open.next().await {
            CallEvent::Chunk(_) => seen_chunks += 1,
            CallEvent::Reply(reply) => break reply,
        }
    };
    assert_eq!(seen_chunks, DEFAULT_INBOUND_CAPACITY);
    let err = final_reply.expect_err("overflow should fail the call");
    assert_eq!(err.kind.as_deref(), Some(KIND_OVERFLOW));
}

#[tokio::test]
async fn full_event_channel_rejects_sync_publish_and_backpressures_async_call() {
    let (tx, mut rx) = mpsc::channel(2);
    let ports = HostPorts::with_inbound_capacity(tx, 4);
    ports.send_delta("run-1", Value::Null).expect("slot 1");
    ports.send_delta("run-1", Value::Null).expect("slot 2");

    let err = ports
        .send_delta("run-1", Value::Null)
        .expect_err("third delta on full channel must fail");
    assert_eq!(err.kind.as_deref(), Some(KIND_OVERLOADED));

    let open_err = match ports.open("run-1", HostPort::Echo, Value::Null) {
        Ok(_) => panic!("sync open on full channel must fail"),
        Err(err) => err,
    };
    assert_eq!(open_err.kind.as_deref(), Some(KIND_OVERLOADED));
    assert_eq!(ports.pending_calls(), 0);

    let ports_for_call = ports.clone();
    let cancel = Cancellation::new();
    let call_cancel = cancel.clone();
    let task = tokio::spawn(async move {
        ports_for_call
            .call(
                "run-1",
                HostPort::Echo,
                serde_json::json!("ok"),
                |_| {},
                &call_cancel,
            )
            .await
    });
    tokio::task::yield_now().await;
    assert!(!task.is_finished(), "call waits under backpressure");

    // Drain the two deltas so `call` can publish its HostCall.
    assert!(rx.recv().await.is_some());
    assert!(rx.recv().await.is_some());
    let Some(PoolEvent::HostCall(call)) = rx.recv().await else {
        panic!("expected backpressured host call");
    };
    ports.handle_reply(HostReply {
        call_id: call.call_id,
        result: Ok(serde_json::json!("pong")),
    });
    assert_eq!(task.await.unwrap().unwrap(), serde_json::json!("pong"));
}
