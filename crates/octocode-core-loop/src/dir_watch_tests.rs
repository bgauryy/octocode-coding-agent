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
    fs::write(root.join("real.ts"), "x").unwrap();
    let mut seen = Vec::new();
    while let Ok(batch) = rx.recv_timeout(Duration::from_secs(10)) {
        seen.extend(batch.into_iter().map(|e| e.path));
        if seen.iter().any(|p| p.ends_with("real.ts")) {
            break;
        }
    }
    std::thread::sleep(Duration::from_millis(400));
    while let Ok(batch) = rx.try_recv() {
        seen.extend(batch.into_iter().map(|e| e.path));
    }
    watcher.stop();
    assert!(seen.iter().any(|p| p.ends_with("real.ts")), "{seen:?}");
    assert!(!seen.iter().any(|p| p.ends_with(".!1!real.ts")), "{seen:?}");
}
