use super::{RawEvent, WatchFilter};
use std::fs;
use std::path::{Path, PathBuf};

const SETTLE: u64 = 500;

fn ev(root: &Path, rel: &str, exists: bool, at_ms: u64) -> RawEvent {
    RawEvent {
        path: root.join(rel),
        exists,
        at_ms,
    }
}

fn paths(out: &[RawEvent], root: &Path) -> Vec<String> {
    out.iter()
        .map(|e| {
            e.path
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .into_owned()
        })
        .collect()
}

fn filter() -> (tempfile::TempDir, WatchFilter) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let f = WatchFilter::new(&root, SETTLE);
    (dir, f)
}

fn root(dir: &tempfile::TempDir) -> PathBuf {
    dir.path().canonicalize().unwrap()
}

#[test]
fn a_plain_change_comes_out_once_after_the_settle_window() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    f.push(ev(&r, "src/a.ts", true, 1_000));
    f.push(ev(&r, "src/a.ts", true, 1_200));
    assert!(f.drain(1_300).is_empty());
    assert_eq!(f.next_due(), Some(1_700));
    let out = f.drain(1_700);
    assert_eq!(paths(&out, &r), vec!["src/a.ts"]);
    assert_eq!(out[0].at_ms, 1_200);
    assert!(f.drain(5_000).is_empty());
}

#[test]
fn tooling_folders_are_dropped() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    for rel in [
        ".git/index",
        "node_modules/x/y.js",
        "target/debug/a",
        ".octocode/agent/x",
    ] {
        f.push(ev(&r, rel, true, 1));
    }
    assert!(f.drain(10_000).is_empty());
}

#[test]
fn gitignored_paths_are_dropped_including_gone_folders() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    fs::write(r.join(".gitignore"), "dist/\n*.log\n").unwrap();
    fs::create_dir_all(r.join("pkg")).unwrap();
    fs::write(r.join("pkg/.gitignore"), "out\n").unwrap();
    f.push(ev(&r, "dist/a.js", false, 1));
    f.push(ev(&r, "run.log", true, 1));
    f.push(ev(&r, "pkg/out", true, 1));
    f.push(ev(&r, "pkg/keep.ts", true, 1));
    assert_eq!(paths(&f.drain(10_000), &r), vec!["pkg/keep.ts"]);
}

#[test]
fn a_hidden_name_created_and_removed_in_the_window_is_dropped() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    f.push(ev(&r, "src/.!51247!native.ts", true, 1_000));
    f.push(ev(&r, "src/.!51247!native.ts", false, 1_050));
    f.push(ev(&r, ".octocode-1-ab.tmp", true, 1_000));
    f.push(ev(&r, ".octocode-1-ab.tmp", false, 1_001));
    f.push(ev(&r, ".abc.lock.owner.pending-9f", true, 1_000));
    f.push(ev(&r, ".abc.lock.owner.pending-9f", false, 1_010));
    f.push(ev(&r, "src/native.ts", true, 1_060));
    assert_eq!(paths(&f.drain(10_000), &r), vec!["src/native.ts"]);
}

#[test]
fn a_visible_file_created_then_removed_is_still_told() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    f.push(ev(&r, "notes.md", true, 1_000));
    f.push(ev(&r, "notes.md", false, 1_050));
    let out = f.drain(10_000);
    assert_eq!(paths(&out, &r), vec!["notes.md"]);
    assert!(!out[0].exists);
}

#[test]
fn a_hidden_file_that_stays_is_told() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    f.push(ev(&r, ".env", true, 1_000));
    assert_eq!(paths(&f.drain(10_000), &r), vec![".env"]);
}

#[test]
fn editor_and_atomic_write_temp_suffixes_are_dropped() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    for rel in ["a.ts~", "a.ts.swp", "x.tmp", "4913", "dl.part", ".#a.ts"] {
        f.push(ev(&r, rel, true, 1));
    }
    assert!(f.drain(10_000).is_empty());
}

#[test]
fn a_held_file_is_never_noise() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    fs::write(r.join(".gitignore"), "*.log\n").unwrap();
    f.set_held(vec![r.join("run.log"), r.join(".!1!x")]);
    f.push(ev(&r, "run.log", true, 1));
    f.push(ev(&r, ".!1!x", true, 1));
    f.push(ev(&r, ".!1!x", false, 2));
    assert_eq!(paths(&f.drain(10_000), &r), vec![".!1!x", "run.log"]);
}

#[test]
fn a_real_lock_file_is_kept() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    f.push(ev(&r, "Cargo.lock", true, 1));
    assert_eq!(paths(&f.drain(10_000), &r), vec!["Cargo.lock"]);
}

#[test]
fn a_path_outside_the_root_is_dropped_not_filtered_as_inside() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    f.push(RawEvent {
        path: r.parent().unwrap().join("elsewhere.ts"),
        exists: true,
        at_ms: 1,
    });
    assert!(f.drain(10_000).is_empty());
}

#[test]
fn hidden_lock_and_pending_files_are_dropped_even_when_they_stay() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    for rel in [
        ".octocode-3f9a.lock",
        ".octocode-3f9a.lock.owner",
        "src/.jobs.lock.owner.pending-9",
    ] {
        f.push(ev(&r, rel, true, 1));
    }
    assert!(f.drain(10_000).is_empty());
}

#[test]
fn a_hot_path_has_one_deadline_and_older_events_cannot_move_it_back() {
    let (dir, mut f) = filter();
    let r = root(&dir);
    f.set_held(vec![r.join("z"), r.join("a")]);
    f.push(ev(&r, "z", true, 0));
    for t in 0..10_000 {
        f.push(ev(&r, "a", true, t));
    }
    f.push(ev(&r, "a", false, 10));
    assert_eq!(f.by_time.len(), 2);
    assert_eq!(f.next_due(), Some(SETTLE));
    let out = f.drain(10_000 + SETTLE);
    assert_eq!(paths(&out, &r), ["a", "z"]);
    assert!(out[0].exists);
    assert_eq!(out[0].at_ms, 9_999);
    assert_eq!(f.next_due(), None);
    assert!(f.pending.is_empty());
}
