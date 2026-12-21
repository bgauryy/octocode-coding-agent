use super::DirWatcher;
use std::fs;
use std::sync::mpsc;
use std::time::Duration;

/// One real watcher: a write that passes the filter arrives once; a hidden temp that comes and goes does not.
#[test]
fn real_events_pass_the_filter_and_arrive_settled() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let (tx, rx) = mpsc::channel();
    let watcher = DirWatcher::start(
        root.clone(),
        100,
        std::sync::Arc::new(move |events| {
            let _ = tx.send(events);
        }),
    )
    .unwrap();
    watcher.watch(root.clone(), true).unwrap();
    fs::write(root.join(".!1!real.ts"), "x").unwrap();
    fs::remove_file(root.join(".!1!real.ts")).unwrap();
    // The platform stream can start a moment after `watch` returns: write again until an event arrives (20 s at most).
    let mut seen = Vec::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while !seen
        .iter()
        .any(|p: &std::path::PathBuf| p.ends_with("real.ts"))
        && std::time::Instant::now() < deadline
    {
        fs::write(root.join("real.ts"), "x").unwrap();
        while let Ok(batch) = rx.recv_timeout(Duration::from_millis(700)) {
            seen.extend(batch.into_iter().map(|e| e.path));
        }
    }
    while let Ok(batch) = rx.try_recv() {
        seen.extend(batch.into_iter().map(|e| e.path));
    }
    watcher.stop();
    assert!(seen.iter().any(|p| p.ends_with("real.ts")), "{seen:?}");
    assert!(!seen.iter().any(|p| p.ends_with(".!1!real.ts")), "{seen:?}");
}

#[test]
fn a_stuck_registration_bounds_the_whole_refresh_and_rejects_late_success() {
    let (commands, inbox) = mpsc::sync_channel(super::COMMAND_QUEUE_CAPACITY);
    let watcher = DirWatcher {
        commands,
        registering: Default::default(),
        stopped: Default::default(),
        thread: Default::default(),
    };
    assert!(
        watcher
            .watch_with_timeout("first".into(), true, Duration::ZERO)
            .is_err()
    );
    assert!(watcher.watch("second".into(), true).is_err());
    let super::Command::Watch(_, _, reply) = inbox.try_recv().unwrap() else {
        panic!("missing registration");
    };
    assert!(inbox.try_recv().is_err());
    assert!(matches!(reply.send(Ok(())), Err(mpsc::SendError(Ok(())))));
}

#[test]
fn only_acknowledged_successes_keep_the_native_registration() {
    use std::sync::atomic::{AtomicBool, Ordering};

    for failed in [false, true] {
        for timed_out in [false, true] {
            let busy = AtomicBool::new(true);
            let (reply, answer) = mpsc::sync_channel(1);
            let answer = (!timed_out).then_some(answer);
            let result = if failed {
                Err("stream failed".to_owned())
            } else {
                Ok(())
            };
            let mut undone = false;
            super::finish_watch(result.clone(), &busy, reply, || undone = true);
            assert_eq!(undone, failed || timed_out);
            assert!(!busy.load(Ordering::Acquire));
            if let Some(answer) = answer {
                assert_eq!(answer.try_recv().unwrap(), result);
            }
        }
    }
}
