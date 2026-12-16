//! The crash log, from the client's side. `packages/coding-agent/src/core/crash-log.ts` owns the file and its format
//! (`<agent dir>/crashes.json`, a JSON array of records); the host reads it at the next start and tells the user. This
//! module writes records the host cannot: its own death outside JavaScript (a signal, a native crash), and a render
//! panic the client contained. It mirrors the writer: the same lock directory, an atomic replace, the same bounds on
//! how many records are kept. `fixtures/crash-log/` holds the records as this module writes them; TypeScript reads them.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

/// Crashes kept (`MAX_CRASH_RECORDS` in `crash-log.ts`).
const MAX_CRASH_RECORDS: usize = 5;
/// Recovered errors kept apart from crashes (`MAX_RECOVERED_RECORDS`).
const MAX_RECOVERED_RECORDS: usize = 50;
const MAX_RECOVERED_MESSAGE: usize = 2_000;
/// The most host stderr kept in a record, from its end.
pub const MAX_STDERR_TAIL: usize = 4 * 1024;
/// `proper-lockfile`'s tries (10 at 20 ms) and when it calls an unrefreshed lock stale.
const LOCK_ATTEMPTS: u32 = 10;
const LOCK_RETRY: Duration = Duration::from_millis(20);
const LOCK_STALE: Duration = Duration::from_secs(10);

/// The session the client last showed, for a record written after the loop has ended.
static SESSION: Mutex<Option<String>> = Mutex::new(None);

pub fn remember_session(id: Option<String>) {
    *SESSION
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = id;
}

pub fn remembered_session() -> Option<String> {
    SESSION
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone()
}

/// The log's file for this process's environment.
pub fn default_path() -> Option<PathBuf> {
    let env = |name: &str| std::env::var(name).ok();
    Some(crate::agent_dir::agent_dir(&env)?.join("crashes.json"))
}

/// How the host ended, when it was not by its own clean exit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostExit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
    pub session_id: Option<String>,
    /// The end of the host's stderr, as text.
    pub stderr: Vec<u8>,
    pub cwd: String,
}

/// The record `crash-log.ts` reads as kind `host_exit`.
pub fn host_exit_record(exit: &HostExit, now: SystemTime) -> Value {
    let how = match (exit.signal, exit.code) {
        (Some(signal), _) => format!("signal {signal}"),
        (None, Some(code)) => format!("exit code {code}"),
        (None, None) => "an unknown status".to_string(),
    };
    let mut record = base(
        "host_exit",
        format!("The session's host process ended abnormally ({how})."),
        exit,
        now,
    );
    record.insert("signal".into(), json!(exit.signal));
    record.insert("exitCode".into(), json!(exit.code));
    record.insert("sessionId".into(), json!(exit.session_id));
    let tail = stderr_tail(&exit.stderr);
    if !tail.is_empty() {
        record.insert("stderrTail".into(), Value::String(tail));
    }
    Value::Object(record)
}

/// The record for an error the client contained at `boundary` (the session went on): marked announced.
pub fn recovered_record(
    boundary: &str,
    message: &str,
    session_id: Option<String>,
    cwd: &str,
    now: SystemTime,
) -> Value {
    let exit = HostExit {
        code: None,
        signal: None,
        session_id: session_id.clone(),
        stderr: Vec::new(),
        cwd: cwd.to_string(),
    };
    // Redacted whole, then cut: a secret split by the cut would no longer match a pattern.
    let message: String = redact(message)
        .chars()
        .take(MAX_RECOVERED_MESSAGE)
        .collect();
    let mut record = base("recovered", message, &exit, now);
    record.insert("boundary".into(), json!(boundary));
    record.insert("notified".into(), json!(true));
    record.insert("sessionId".into(), json!(session_id));
    Value::Object(record)
}

fn base(kind: &str, message: String, exit: &HostExit, now: SystemTime) -> Map<String, Value> {
    let mut record = Map::new();
    record.insert("timestamp".into(), json!(iso8601(now)));
    record.insert("version".into(), json!(env!("CARGO_PKG_VERSION")));
    record.insert("kind".into(), json!(kind));
    record.insert("message".into(), json!(redact(&message)));
    record.insert("stack".into(), Value::Null);
    record.insert("sessionFile".into(), Value::Null);
    record.insert("cwd".into(), json!(exit.cwd));
    if kind == "host_exit" {
        record.insert("notified".into(), json!(false));
    }
    record
}

fn redact(text: &str) -> String {
    match octocode_core_app::redact::redact_value(&Value::String(text.to_string())) {
        Value::String(text) => text,
        _ => String::new(),
    }
}

/// The stderr redacted whole, then its last `MAX_STDERR_TAIL` bytes, cut at a character boundary and trimmed of the
/// blank ends (a secret split by the cut would no longer match a pattern, so the cut comes last).
fn stderr_tail(bytes: &[u8]) -> String {
    let text = redact(&String::from_utf8_lossy(bytes));
    let mut start = text.len().saturating_sub(MAX_STDERR_TAIL);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].trim().to_string()
}

/// Whether the log holds a crash the host itself wrote (`uncaught_exception`, `unhandled_rejection`) at or after
/// `since`. The client's own `recovered` and `host_exit` records say nothing of the host's end. Timestamps are
/// fixed-width ISO 8601 in UTC, so text order is time order.
pub fn has_host_crash_since(path: &Path, since: SystemTime) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    let Ok(Value::Array(records)) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    let since = iso8601(since);
    records.iter().any(|record| {
        let kind = record.get("kind").and_then(Value::as_str);
        let stamp = record.get("timestamp").and_then(Value::as_str);
        matches!(kind, Some("uncaught_exception" | "unhandled_rejection"))
            && stamp.is_some_and(|stamp| stamp >= since.as_str())
    })
}

/// `2026-12-15T21:15:02.123Z`, what `Date.prototype.toISOString` gives and `Date.parse` reads.
pub fn iso8601(time: SystemTime) -> String {
    let since = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let (days, rest) = (since.as_secs() / 86_400, since.as_secs() % 86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = i64::try_from(days).unwrap_or(0) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600,
        rest % 3_600 / 60,
        rest % 60,
        since.subsec_millis()
    )
}

/// Adds `record` to the log at `path`, as `updateCrashLog` does: under the cross-process lock, keeping the newest
/// records, replacing the file atomically; an unreadable log is kept beside it as `.corrupt`.
pub fn append(path: &Path, record: Value) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        create_private_dir(dir)?;
    }
    let lock = Lock::take(path)?;
    let mut records = match std::fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Array(items)) => items.into_iter().filter(is_record).collect(),
            _ => {
                std::fs::rename(path, corrupt_path(path))?;
                Vec::new()
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error),
    };
    records.push(record);
    let kept = keep_newest(records);
    let text = serde_json::to_string_pretty(&Value::Array(kept))?;
    let written = replace(path, &format!("{text}\n"));
    drop(lock);
    written
}

fn is_record(value: &Value) -> bool {
    value.get("timestamp").is_some_and(Value::is_string)
        && value.get("message").is_some_and(Value::is_string)
}

fn is_recovered(value: &Value) -> bool {
    value.get("kind").and_then(Value::as_str) == Some("recovered")
}

/// The newest crashes and, apart from them, the newest recovered errors, in their recorded order (`keepNewest`).
fn keep_newest(records: Vec<Value>) -> Vec<Value> {
    let crashes = records
        .iter()
        .filter(|record| !is_recovered(record))
        .count();
    let recovered = records.len() - crashes;
    let (mut skip_crashes, mut skip_recovered) = (
        crashes.saturating_sub(MAX_CRASH_RECORDS),
        recovered.saturating_sub(MAX_RECOVERED_RECORDS),
    );
    records
        .into_iter()
        .filter(|record| {
            let skip = if is_recovered(record) {
                &mut skip_recovered
            } else {
                &mut skip_crashes
            };
            if *skip > 0 {
                *skip -= 1;
                false
            } else {
                true
            }
        })
        .collect()
}

fn corrupt_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".corrupt");
    PathBuf::from(name)
}

fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt as _;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
}

/// Writes a sibling file, flushes it and renames it over `path`: a reader sees the old bytes or the new, never a torn file.
fn replace(path: &Path, text: &str) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt as _;
    let mut temp = path.as_os_str().to_os_string();
    temp.push(format!(".{}.tmp", std::process::id()));
    let temp = PathBuf::from(temp);
    let result = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

/// `proper-lockfile`'s lock: a directory `<log>.lock`, which `mkdir` creates or refuses.
struct Lock(PathBuf);

impl Lock {
    fn take(path: &Path) -> std::io::Result<Self> {
        let mut name = path.as_os_str().to_os_string();
        name.push(".lock");
        let dir = PathBuf::from(name);
        for attempt in 1..=LOCK_ATTEMPTS {
            match std::fs::create_dir(&dir) {
                Ok(()) => return Ok(Self(dir)),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    // A lock nobody refreshed for the stale limit was left by a process that is gone.
                    let age = std::fs::metadata(&dir)
                        .and_then(|meta| meta.modified())
                        .ok()
                        .and_then(|modified| modified.elapsed().ok());
                    if age.is_some_and(|age| age > LOCK_STALE) {
                        let _ = std::fs::remove_dir(&dir);
                    } else if attempt < LOCK_ATTEMPTS {
                        std::thread::sleep(LOCK_RETRY);
                    }
                }
                Err(error) => return Err(error),
            }
        }
        Err(std::io::Error::other("the crash log is locked"))
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir(&self.0);
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    const EXIT_FIXTURE: &str = include_str!("../fixtures/crash-log/host-exit.json");
    const RECOVERED_FIXTURE: &str = include_str!("../fixtures/crash-log/recovered.json");

    fn at(secs: u64, millis: u32) -> SystemTime {
        UNIX_EPOCH + Duration::new(secs, millis * 1_000_000)
    }

    /// 2026-12-15T21:15:02.123Z
    fn fixed() -> SystemTime {
        at(1_797_369_302, 123)
    }

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("octocode-crash-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn killed() -> HostExit {
        HostExit {
            code: None,
            signal: Some(9),
            session_id: Some("0192f3a4-7c1e-7d2a-9b1e-3f5a6c7d8e9f".into()),
            stderr: b"Killed: 9\n".to_vec(),
            cwd: "/work/app".into(),
        }
    }

    #[test]
    fn only_host_crash_records_since_the_start_count() {
        let dir = scratch("host-crash");
        let path = dir.join("crashes.json");
        let started = fixed();
        let later = at(1_797_369_303, 0);
        let record = |kind: &str, time: SystemTime| {
            let mut record = recovered_record("tui-render", "boom", None, "/w", time);
            record["kind"] = json!(kind);
            record
        };
        assert!(!has_host_crash_since(&path, started));
        append(&path, record("uncaught_exception", at(1_797_369_000, 0))).unwrap();
        append(&path, record("recovered", later)).unwrap();
        append(&path, record("host_exit", later)).unwrap();
        assert!(!has_host_crash_since(&path, started));
        append(&path, record("unhandled_rejection", later)).unwrap();
        assert!(has_host_crash_since(&path, started));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn timestamps_read_as_javascript_dates() {
        assert_eq!(iso8601(at(0, 0)), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso8601(fixed()), "2026-12-15T21:15:02.123Z");
        // A leap day and the end of a year.
        assert_eq!(iso8601(at(1_709_164_800, 0)), "2024-02-29T00:00:00.000Z");
        assert_eq!(iso8601(at(1_767_225_599, 999)), "2025-12-31T23:59:59.999Z");
    }

    #[test]
    fn the_records_match_the_fixtures_typescript_reads() {
        let exit: Value = serde_json::from_str(EXIT_FIXTURE).unwrap();
        assert_eq!(host_exit_record(&killed(), fixed()), exit);
        let recovered: Value = serde_json::from_str(RECOVERED_FIXTURE).unwrap();
        let made = recovered_record(
            "tui-render",
            "index out of bounds (src/ui.rs:10)",
            Some("0192f3a4-7c1e-7d2a-9b1e-3f5a6c7d8e9f".into()),
            "/work/app",
            fixed(),
        );
        assert_eq!(made, recovered);
    }

    #[test]
    fn the_stderr_tail_is_bounded_from_its_end_and_whole_characters() {
        let long = format!("{}{}", "é".repeat(MAX_STDERR_TAIL), "last line");
        let tail = stderr_tail(long.as_bytes());
        assert!(tail.len() <= MAX_STDERR_TAIL && tail.ends_with("last line"));
        assert!(!tail.contains('\u{fffd}'));
        assert_eq!(stderr_tail(b"  \n"), "");
    }

    #[test]
    fn a_secret_split_by_the_cut_is_redacted_before_it() {
        let secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
        // The secret straddles the 4 KB tail edge and the 2 KB message edge.
        let stderr = format!("{secret}{}", "x".repeat(MAX_STDERR_TAIL - 20));
        let tail = stderr_tail(stderr.as_bytes());
        assert!(
            !tail.contains("abcdefghijkl") && !tail.contains("0123456789"),
            "{tail}"
        );
        let message = format!("{} {secret}", "y".repeat(MAX_RECOVERED_MESSAGE - 20));
        let record = recovered_record("tui-render", &message, None, "/w", fixed());
        let text = record["message"].as_str().unwrap();
        assert!(
            !text.contains("abcdefghijkl") && !text.contains("sk-ant"),
            "{text}"
        );
    }

    #[test]
    fn a_credential_in_stderr_is_not_written() {
        let mut exit = killed();
        exit.stderr =
            b"401 {\"key\":\"sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\"}".to_vec();
        let record = host_exit_record(&exit, fixed());
        let tail = record["stderrTail"].as_str().unwrap();
        assert!(!tail.contains("abcdefghijklmnopqrstuvwxyz"), "{tail}");
    }

    #[test]
    fn appending_creates_the_log_and_keeps_the_bounds() {
        let dir = scratch("append");
        let path = dir.join("agent/crashes.json");
        for n in 0..(MAX_CRASH_RECORDS + 2) {
            let mut exit = killed();
            exit.code = Some(i32::try_from(n).unwrap());
            append(&path, host_exit_record(&exit, fixed())).unwrap();
        }
        for n in 0..(MAX_RECOVERED_RECORDS + 3) {
            let record = recovered_record("tui-render", &format!("panic {n}"), None, "/w", fixed());
            append(&path, record).unwrap();
        }
        let records: Vec<Value> =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let crashes: Vec<_> = records.iter().filter(|r| !is_recovered(r)).collect();
        let recovered: Vec<_> = records.iter().filter(|r| is_recovered(r)).collect();
        assert_eq!(crashes.len(), MAX_CRASH_RECORDS);
        assert_eq!(crashes[0]["exitCode"], 2);
        assert_eq!(recovered.len(), MAX_RECOVERED_RECORDS);
        assert_eq!(recovered[0]["message"], "panic 3");
        assert!(
            !dir.join("agent/crashes.json.lock").exists(),
            "the lock is released"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_unreadable_log_is_kept_beside_it_and_a_new_one_started() {
        let dir = scratch("corrupt");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("crashes.json");
        std::fs::write(&path, "{not json").unwrap();
        append(&path, host_exit_record(&killed(), fixed())).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("crashes.json.corrupt")).unwrap(),
            "{not json"
        );
        let records: Vec<Value> =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(records.len(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_held_lock_is_waited_for_and_a_stale_one_is_taken_over() {
        let dir = scratch("lock");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("crashes.json");
        std::fs::create_dir(dir.join("crashes.json.lock")).unwrap();
        let held = append(&path, host_exit_record(&killed(), fixed()));
        assert!(
            held.is_err(),
            "a fresh lock held by another process is not broken"
        );
        assert!(!path.exists());
        // Aged past the stale limit, the lock is abandoned.
        let old = SystemTime::now() - Duration::from_secs(60);
        let lock = std::fs::File::open(dir.join("crashes.json.lock")).unwrap();
        lock.set_modified(old).unwrap();
        append(&path, host_exit_record(&killed(), fixed())).unwrap();
        assert!(path.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
