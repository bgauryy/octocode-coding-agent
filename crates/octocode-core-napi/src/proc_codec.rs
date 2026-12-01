//! Process-tree helpers and v3 JSONL session parsing exposed to Node.

use napi_derive::napi;
use std::collections::{HashMap, VecDeque};

fn err(message: impl Into<String>) -> napi::Error {
    napi::Error::from_reason(message.into())
}

/// One process in a descendant listing; `started` is UTC epoch seconds when `ps` printed a parsable start time.
#[napi(object)]
pub struct ProcessRow {
    pub pid: u32,
    pub ppid: u32,
    pub pgid: u32,
    pub stat: String,
    pub started: Option<i64>,
    pub command: String,
}

/// Days since 1970-01-01 of a proleptic Gregorian date (month 1-12).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Epoch seconds of `lstart` fields (`Mon Jan 2 15:04:05 2006`, printed in UTC); None when unparsable.
fn parse_lstart(weekday: &str, month: &str, day: &str, time: &str, year: &str) -> Option<i64> {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    if weekday.len() != 3 {
        return None;
    }
    let month = i64::try_from(MONTHS.iter().position(|m| *m == month)?).ok()? + 1;
    let day: i64 = day.parse().ok()?;
    let year: i64 = year.parse().ok()?;
    let mut clock = time.split(':');
    let hours: i64 = clock.next()?.parse().ok()?;
    let minutes: i64 = clock.next()?.parse().ok()?;
    let seconds: i64 = clock.next()?.parse().ok()?;
    if clock.next().is_some()
        || !(1..=31).contains(&day)
        || hours > 23
        || minutes > 59
        || seconds > 60
    {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hours * 3600 + minutes * 60 + seconds)
}

/// Parse `ps -axo pid=,ppid=,pgid=,stat=,lstart=,comm=` output (UTC, C locale) into rows; malformed lines are
/// skipped, and a row whose start time cannot be read stays listed with `started` unset.
fn parse_ps(output: &str) -> Vec<ProcessRow> {
    output
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let pid = parts.next()?.parse().ok()?;
            let ppid = parts.next()?.parse().ok()?;
            let pgid = parts.next()?.parse().ok()?;
            let stat = parts.next()?.to_owned();
            let (weekday, month, day, time, year) = (
                parts.next()?,
                parts.next()?,
                parts.next()?,
                parts.next()?,
                parts.next()?,
            );
            let started = parse_lstart(weekday, month, day, time, year);
            let command = parts.collect::<Vec<_>>().join(" ");
            Some(ProcessRow {
                pid,
                ppid,
                pgid,
                stat,
                started,
                command,
            })
        })
        .collect()
}

/// Breadth-first descendants of `root`, excluding the root itself.
fn descendants(rows: Vec<ProcessRow>, root: u32) -> Vec<ProcessRow> {
    let mut children: HashMap<u32, Vec<ProcessRow>> = HashMap::new();
    for row in rows {
        children.entry(row.ppid).or_default().push(row);
    }
    let mut out = Vec::new();
    let mut queue = VecDeque::from([root]);
    while let Some(parent) = queue.pop_front() {
        for child in children.remove(&parent).unwrap_or_default() {
            queue.push_back(child.pid);
            out.push(child);
        }
    }
    out
}

#[cfg(unix)]
fn snapshot_descendants(root_pid: u32) -> Result<Vec<ProcessRow>, String> {
    let output = std::process::Command::new("ps")
        .args(["-axo", "pid=,ppid=,pgid=,stat=,lstart=,comm="])
        .env("LC_ALL", "C")
        .env("TZ", "UTC0")
        .output()
        .map_err(|e| format!("ps failed to start: {e}"))?;
    if !output.status.success() {
        return Err(format!("ps exited with {}", output.status));
    }
    Ok(descendants(
        parse_ps(&String::from_utf8_lossy(&output.stdout)),
        root_pid,
    ))
}

#[cfg(not(unix))]
fn snapshot_descendants(_root_pid: u32) -> Result<Vec<ProcessRow>, String> {
    Err("process listing is only supported on Unix".to_owned())
}

/// Descendant processes of `root_pid` (empty when none).
#[napi]
pub async fn list_process_descendants(root_pid: u32) -> napi::Result<Vec<ProcessRow>> {
    tokio::task::spawn_blocking(move || snapshot_descendants(root_pid))
        .await
        .map_err(|e| err(format!("process listing task failed: {e}")))?
        .map_err(err)
}

/// Whether a process with `pid` exists (signal 0 probe).
#[napi]
#[must_use]
pub fn is_process_alive(pid: u32) -> bool {
    if pid == 0 || i32::try_from(pid).is_err() {
        return false;
    }
    #[cfg(unix)]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
    #[cfg(not(unix))]
    {
        false
    }
}

/// Parse JSONL session content into normalized (compact) JSON strings, skipping blank lines.
#[napi]
pub fn parse_session_jsonl(content: String) -> napi::Result<Vec<String>> {
    let mut out = Vec::new();
    for (index, line) in content.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let value: serde_json::Value = serde_json::from_str(line)
            .map_err(|e| err(format!("invalid session JSON on line {}: {e}", index + 1)))?;
        out.push(
            serde_json::to_string(&value)
                .map_err(|e| err(format!("cannot serialize line {}: {e}", index + 1)))?,
        );
    }
    Ok(out)
}

/// Number of non-blank lines (entries) in JSONL content, without parsing them.
#[napi]
#[must_use]
pub fn count_session_entries(content: String) -> u32 {
    let n = content.lines().filter(|l| !l.trim().is_empty()).count();
    u32::try_from(n).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_row_with_utc_start() {
        let rows = parse_ps("  42     1    42 Ss   Thu Jan  1 00:01:40 1970 /bin/my prog\n");
        let row = &rows[0];
        assert_eq!((row.pid, row.ppid, row.pgid), (42, 1, 42));
        assert_eq!(row.stat, "Ss");
        assert_eq!(row.started, Some(100));
        assert_eq!(row.command, "/bin/my prog");
    }

    #[test]
    fn matches_known_epoch() {
        assert_eq!(
            parse_lstart("Mon", "Feb", "29", "12:00:00", "2016"),
            Some(1_456_747_200)
        );
    }

    #[test]
    fn skips_malformed_and_keeps_unparsable_start() {
        let rows = parse_ps("junk\n5 1 5 S Xxx Foo 1 00:00:00 2000 cmd\n");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].started, None);
    }
}
