//! The file tool's read-before-write guard: which files the agent has seen, and why a change to one is refused.
//!
//! An existing file must have been read (or written by the file tool) in this session, and not changed on disk or left
//! the context since; a new file is free. A write also needs every line read (in one read or several); an edit does not,
//! because its exact match proves the edited region was seen; a delete needs none, because its checkpoint restores the
//! file, but one that changed since its read is refused. The TypeScript binding (`files/tool/guard.ts`) adds the team's
//! reservation check and change notes.

use hex::encode as hex_encode;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

/// An inclusive, 1-based range of lines; `last` is `None` when the read ran to the end of the file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LineRange {
    pub first: u64,
    pub last: Option<u64>,
}

impl LineRange {
    fn end(self) -> u64 {
        self.last.unwrap_or(u64::MAX)
    }
}

/// Content known without reading the file again (what a reader returned whole, or what was just written).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KnownContent {
    pub sha256: String,
    pub size: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileMutationMode {
    Edit,
    Write,
    Delete,
}

impl FileMutationMode {
    /// `edit`, `write` or `delete`.
    #[must_use]
    pub fn parse(mode: &str) -> Option<Self> {
        match mode {
            "edit" => Some(Self::Edit),
            "write" => Some(Self::Write),
            "delete" => Some(Self::Delete),
            _ => None,
        }
    }
}

/// The tool a refusal tells the model to read with: `bash` (a plain print counts), or an MCP server's reader.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reader {
    Bash,
    Mcp(String),
}

impl Reader {
    #[must_use]
    pub fn name(&self) -> &str {
        match self {
            Self::Bash => "bash",
            Self::Mcp(name) => name,
        }
    }

    fn range(&self, from: u64, to: u64) -> String {
        match self {
            Self::Bash => format!("sed -n '{from},{to}p' <file>"),
            Self::Mcp(_) => format!("lines {from}-{to}"),
        }
    }
}

/// A file's stat: what a later stat is compared with to tell whether it moved.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FileStat {
    pub mtime_ms: f64,
    pub ctime_ms: f64,
    pub size: u64,
    pub ino: u64,
    pub mode: u32,
}

impl FileStat {
    fn same_as(&self, other: &Self) -> bool {
        self.mtime_ms.to_bits() == other.mtime_ms.to_bits()
            && self.ctime_ms.to_bits() == other.ctime_ms.to_bits()
            && self.size == other.size
            && self.ino == other.ino
    }
}

#[derive(Clone, Debug)]
struct Snapshot {
    stat: FileStat,
    sha256: Option<String>,
    /// The reads showed a range or a cut view; `lines` are the lines they showed (merged).
    partial: bool,
    lines: Vec<LineRange>,
}

/// What `FileGuard::inspect` found, by stat alone.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Inspection {
    pub refusal: Option<String>,
    /// The file's stat now; `None` when it does not exist.
    pub current: Option<FileStat>,
    /// The digest the file's bytes must still have (known from the read or the last write), if any.
    pub expected: Option<String>,
    /// A write only: the lines the reads showed, when they did not show the whole file.
    pub lines: Option<Vec<LineRange>>,
    /// An edit only: the file changed since the read, so each oldText must be re-validated against its content.
    pub stale: bool,
    /// The context does not show the file. An edit (with `stale`) needs an exact match of every oldText to prove it is
    /// known; a delete needs a checkpoint that can restore it.
    pub unread: bool,
    /// When the file moved since the read: who last changed it, as a sentence with a leading space.
    pub by: Option<String>,
}

impl Inspection {
    fn refused(refusal: String) -> Self {
        Self {
            refusal: Some(refusal),
            ..Self::default()
        }
    }

    fn stale(current: FileStat, unread: bool, by: String) -> Self {
        Self {
            current: Some(current),
            stale: true,
            unread,
            by: (!by.is_empty()).then_some(by),
            ..Self::default()
        }
    }

    /// A change to a file the context does not show: a write is refused, an edit and a delete go on as `unread`.
    fn unseen(current: FileStat, mode: FileMutationMode, refusal: impl FnOnce() -> String) -> Self {
        match mode {
            FileMutationMode::Write => Self::refused(refusal()),
            FileMutationMode::Edit => Self::stale(current, true, String::new()),
            FileMutationMode::Delete => Self {
                current: Some(current),
                unread: true,
                ..Self::default()
            },
        }
    }
}

/// What the bytes about to change say against the inspection: changed since the read, and the refusal if any.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Judgement {
    pub changed: bool,
    pub refusal: Option<String>,
}

/// One file tool edit of a whole-read file: lines up to `kept` stayed, lines after `tail` moved by `delta`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OwnEdit {
    pub from: String,
    pub to: String,
    pub kept: usize,
    pub tail: usize,
    pub delta: i64,
}

/// One file the context shows, for `FileGuard::restore`: when it was last shown (epoch ms) and what of it.
#[derive(Clone, Debug)]
pub struct ContextRead {
    pub file: PathBuf,
    pub at: f64,
    pub partial: bool,
    pub lines: Vec<LineRange>,
}

/// Compute SHA-256 hex digest of `bytes`.
#[must_use]
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_encode(hasher.finalize())
}

/// The number of lines in `bytes`: a final newline ends a line rather than starting an empty one.
#[must_use]
pub fn line_count(bytes: &[u8]) -> usize {
    if bytes.is_empty() {
        return 0;
    }
    let newlines = bytes.iter().filter(|&&b| b == b'\n').count();
    if bytes.last() == Some(&b'\n') {
        newlines
    } else {
        newlines.saturating_add(1)
    }
}

/// `ranges` plus `add`, sorted by first line, with overlapping and adjacent ranges joined.
#[must_use]
pub fn merge_ranges(ranges: &[LineRange], add: Option<LineRange>) -> Vec<LineRange> {
    let mut sorted: Vec<LineRange> = ranges.iter().copied().chain(add).collect();
    sorted.sort_by_key(|range| range.first);
    let mut merged: Vec<LineRange> = Vec::with_capacity(sorted.len());
    for range in sorted {
        if let Some(previous) = merged.last_mut()
            && range.first <= previous.end().saturating_add(1)
        {
            if range.end() > previous.end() {
                previous.last = range.last;
            }
            continue;
        }
        merged.push(range);
    }
    merged
}

/// The first line of `1..=count` that `ranges` (merged, sorted) do not cover; `None` when they cover all.
#[must_use]
pub fn first_gap(ranges: &[LineRange], count: u64) -> Option<u64> {
    let mut next = 1_u64;
    for range in ranges {
        if range.first > next {
            break;
        }
        next = next.max(range.end().saturating_add(1));
    }
    (next <= count).then_some(next)
}

/// `lines 1–2000, lines 2501 to the end`, or `only part` when the lines are unknown.
#[must_use]
pub fn describe_ranges(ranges: &[LineRange]) -> String {
    if ranges.is_empty() {
        return "only part".to_owned();
    }
    ranges
        .iter()
        .map(|range| match range.last {
            Some(last) => format!("lines {}–{last}", range.first),
            None => format!("lines {} to the end", range.first),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Resolve a path against `cwd`, canonicalizing it as the TypeScript host does (`paths::canonical_path`).
#[must_use]
pub fn canonicalize_tool_path(cwd: &Path, raw: &Path) -> PathBuf {
    let joined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        cwd.join(raw)
    };
    crate::paths::canonical_path(&joined)
}

/// LF line endings: `\r\n`, then a lone `\r`, become `\n`.
#[must_use]
pub fn normalize_to_lf(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Curly quotes as their ASCII spelling, for the quote-only fallback of an edit match.
#[must_use]
pub fn normalize_edit_quotes(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' => '\'',
            '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' => '"',
            other => other,
        })
        .collect()
}

/// How many non-overlapping matches `old_text` has in LF-normalized `content`; exact spelling wins over a quote-only match.
#[must_use]
pub fn edit_occurrences(content: &str, old_text: &str) -> usize {
    if old_text.is_empty() {
        return 0;
    }
    if content.contains(old_text) {
        return content.matches(old_text).count();
    }
    normalize_edit_quotes(content)
        .matches(&normalize_edit_quotes(old_text))
        .count()
}

/// `units` (UTF-16) as JavaScript's `JSON.stringify` spells a string: a lone surrogate is escaped.
#[must_use]
pub fn js_json_string(units: &[u16]) -> String {
    let mut out = String::with_capacity(units.len() + 2);
    out.push('"');
    for decoded in char::decode_utf16(units.iter().copied()) {
        match decoded {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok(c) if u32::from(c) < 0x20 => out.push_str(&format!("\\u{:04x}", u32::from(c))),
            Ok(c) => out.push(c),
            Err(lone) => out.push_str(&format!("\\u{:04x}", lone.unpaired_surrogate())),
        }
    }
    out.push('"');
    out
}

const PIPE_NOTE: &str = "A read piped or redirected, after `||`, or on a line with any command other than `cd`, `echo`, `printf`, `pwd`, `ls`, `true` and `wc` does not count, and neither does one made by a parallel call of this message until that call finishes: read first, then call `file` again in a later message.";

fn bash_print(file: &str) -> String {
    format!("`sed -n '1,200p' {file}`")
}

/// The refusal of a write or delete over bytes that changed since the read.
#[must_use]
pub fn stale_refusal(display: &str, reader: &Reader, by: &str) -> String {
    format!(
        "{display} changed on disk since you last read it. Read it again with `{}` before modifying it.{by}",
        reader.name()
    )
}

/// The refusal of a write to a file never read (or an edit whose anchors do not fit it), with the exact call that counts as its read.
#[must_use]
pub fn unread_refusal(display: &str, reader: &Reader) -> String {
    let unread = format!("{display} already exists and was not read in this session.");
    match reader {
        Reader::Bash => format!(
            "{unread} Read it first: bash {} (a plain `cat` or `sed -n` print counts, alone or chained with `;` or `&&`). {PIPE_NOTE}",
            bash_print(display)
        ),
        Reader::Mcp(name) => format!(
            "{unread} Read it first with `{name}`. A plain `cat` or `sed -n` print in bash also counts. {PIPE_NOTE} For an edit, search results showing the lines count too."
        ),
    }
}

fn reread_refusal(display: &str, reader: &Reader) -> String {
    let again = match reader {
        Reader::Bash => format!("bash {}", bash_print(display)),
        Reader::Mcp(name) => format!("`{name}` or bash {}", bash_print(display)),
    };
    format!(
        "{display}: your earlier read of it is no longer in your context (a compaction dropped it). Read it again first: {again}. {PIPE_NOTE}"
    )
}

fn unseen_refusal(
    display: &str,
    lines: &[LineRange],
    data: &[u8],
    reader: &Reader,
) -> Option<String> {
    let count = line_count(data) as u64;
    let gap = first_gap(lines, count)?;
    Some(format!(
        "{display}: a write replaces the whole file, but you have seen {} of its {count} lines. Read the rest with `{}` ({}) until every line has been read, or use an edit to change part of it.",
        describe_ranges(lines),
        reader.name(),
        reader.range(gap, count)
    ))
}

/// Why an edit's anchors do not fit `content` exactly: the first oldText that is gone or matches more than once, named,
/// with the instruction to read the file again. `None` when each matches exactly once (`replace_all`: at least once).
#[must_use]
pub fn lost_anchor(
    display: &str,
    edits: &[(String, bool)],
    content: &str,
    reader: &Reader,
    by: &str,
    unread: bool,
) -> Option<String> {
    let normalized = normalize_to_lf(content);
    for (index, (old_text, replace_all)) in edits.iter().enumerate() {
        let anchor = normalize_to_lf(old_text);
        let count = if *replace_all {
            edit_occurrences(&normalized, &anchor)
        } else if anchor.is_empty() {
            0
        } else {
            normalized.matches(&anchor).count()
        };
        if (*replace_all && count > 0) || (!*replace_all && count == 1) {
            continue;
        }
        if unread {
            let found = if count == 0 {
                "was not found in it".to_owned()
            } else {
                format!("matches it {count} times")
            };
            return Some(format!(
                "{} edits[{index}] oldText {found}, so the edit was not applied; copy oldText from what you read.",
                unread_refusal(display, reader)
            ));
        }
        let units: Vec<u16> = old_text.encode_utf16().collect();
        let shown = if units.len() > 60 {
            let mut cut = units[..60].to_vec();
            cut.push(0x2026);
            js_json_string(&cut)
        } else {
            js_json_string(&units)
        };
        let now = if count == 0 {
            "is no longer in it".to_owned()
        } else {
            format!("now matches {count} times")
        };
        return Some(format!(
            "{display} changed on disk since you last read it and edits[{index}] (oldText {shown}) {now}. Read it again with `{}` before editing it.{by}",
            reader.name()
        ));
    }
    None
}

/// What the bytes about to change say against what the guard knows (`inspection`, from `FileGuard::inspect`):
/// `changed` when they differ from what the read saw, and a refusal when a write or delete follows such a change, or a
/// write replaces lines the reads never showed. An edit of bytes that are not UTF-8 is refused: the edit engine
/// decodes them as UTF-8, which would rewrite every byte it cannot decode, outside the edited text too.
#[must_use]
pub fn judge_change(
    display: &str,
    mode: FileMutationMode,
    inspection: &Inspection,
    data: Option<&[u8]>,
    checked: Option<&str>,
    reader: &Reader,
) -> Judgement {
    if mode == FileMutationMode::Edit
        && let Some(bytes) = data
        && std::str::from_utf8(bytes).is_err()
    {
        return Judgement {
            changed: false,
            refusal: Some(format!(
                "{display} is not valid UTF-8, and an edit would rewrite the bytes it cannot decode. Replace it whole with a write, or change it from `bash` with a tool that keeps its encoding."
            )),
        };
    }
    let changed = inspection.stale
        || inspection
            .expected
            .as_deref()
            .is_some_and(|expected| Some(expected) != checked);
    if changed && mode != FileMutationMode::Edit {
        let by = inspection.by.as_deref().unwrap_or("");
        return Judgement {
            changed,
            refusal: Some(stale_refusal(display, reader, by)),
        };
    }
    let unseen = match (&inspection.lines, data) {
        (Some(lines), Some(bytes)) => unseen_refusal(display, lines, bytes, reader),
        _ => None,
    };
    Judgement {
        changed,
        refusal: unseen,
    }
}

/// A source's lines as anchors count them: without a BOM, LF endings, no empty line after the final newline.
fn source_lines(text: &str) -> Vec<String> {
    let normalized = normalize_to_lf(text.strip_prefix('\u{feff}').unwrap_or(text));
    let mut lines: Vec<String> = normalized.split('\n').map(str::to_owned).collect();
    if normalized.ends_with('\n') {
        lines.pop();
    }
    lines
}

/// The line map of an edit from `from` (bytes `before`) to `to` (text `after`): its unchanged head and tail.
#[must_use]
pub fn own_edit(from: &str, to: &str, before: &[u8], after: &str) -> OwnEdit {
    let old = source_lines(&String::from_utf8_lossy(before));
    let now = source_lines(after);
    let shortest = old.len().min(now.len());
    let mut kept = 0;
    while kept < shortest && old[kept] == now[kept] {
        kept += 1;
    }
    let mut same = 0;
    while same < shortest - kept && old[old.len() - 1 - same] == now[now.len() - 1 - same] {
        same += 1;
    }
    OwnEdit {
        from: from.to_owned(),
        to: to.to_owned(),
        kept,
        tail: old.len() - same,
        delta: i64::try_from(now.len()).unwrap_or(i64::MAX)
            - i64::try_from(old.len()).unwrap_or(i64::MAX),
    }
}

/// Per canonical path, the file tool's own edits since its last whole read, oldest first (at most 32).
#[derive(Clone, Debug, Default)]
struct OwnEdits {
    chains: HashMap<PathBuf, Vec<OwnEdit>>,
}

impl OwnEdits {
    fn line(&self, real: &Path, digest: &str, line: u64) -> Option<u64> {
        let chain = self.chains.get(real)?;
        let start = chain.iter().position(|edit| edit.from == digest)?;
        let mut at = i64::try_from(line).ok()?;
        for edit in &chain[start..] {
            let kept = i64::try_from(edit.kept).ok()?;
            let tail = i64::try_from(edit.tail).ok()?;
            if at > kept && at <= tail {
                return None;
            }
            if at > tail {
                at += edit.delta;
            }
        }
        u64::try_from(at).ok()
    }

    fn extend(&mut self, real: PathBuf, chain: Option<Vec<OwnEdit>>, link: OwnEdit) {
        let mut next = chain
            .filter(|chain| chain.last().is_some_and(|last| last.to == link.from))
            .unwrap_or_default();
        next.push(link);
        if next.len() > 32 {
            next.drain(..next.len() - 32);
        }
        self.chains.insert(real, next);
    }
}

/// Node's `mtimeMs`: seconds times 1000 plus nanoseconds over a million, in a double.
#[cfg(unix)]
#[allow(clippy::cast_precision_loss)]
fn ms(secs: i64, nsec: i64) -> f64 {
    secs as f64 * 1000.0 + nsec as f64 / 1_000_000.0
}

/// The stat of a regular file (symlinks followed); `None` for a missing path or anything else.
#[must_use]
pub fn stat_of(path: &Path) -> Option<FileStat> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(FileStat {
            mtime_ms: ms(meta.mtime(), meta.mtime_nsec()),
            ctime_ms: ms(meta.ctime(), meta.ctime_nsec()),
            size: meta.size(),
            ino: meta.ino(),
            mode: meta.mode(),
        })
    }
    #[cfg(not(unix))]
    {
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0.0, |d| d.as_secs_f64() * 1000.0);
        Some(FileStat {
            mtime_ms: modified,
            ctime_ms: modified,
            size: meta.len(),
            ino: 0,
            mode: if meta.permissions().readonly() {
                0o100_444
            } else {
                0o100_666
            },
        })
    }
}

/// One agent's memory of what it has read, and the rules a change is checked against. Paths are absolute.
#[derive(Clone, Debug)]
pub struct FileGuard {
    seen: HashMap<PathBuf, Snapshot>,
    /// Files whose read left the context: changing them needs a fresh read first.
    reread: HashSet<PathBuf>,
    /// Files whose read is in the context but that were modified after it.
    changed: HashSet<PathBuf>,
    chains: OwnEdits,
    reader: Reader,
}

impl Default for FileGuard {
    fn default() -> Self {
        Self::new()
    }
}

fn canonical(file: &Path) -> PathBuf {
    crate::paths::canonical_path(file)
}

impl FileGuard {
    #[must_use]
    pub fn new() -> Self {
        Self {
            seen: HashMap::new(),
            reread: HashSet::new(),
            changed: HashSet::new(),
            chains: OwnEdits::default(),
            reader: Reader::Bash,
        }
    }

    /// The reader refusals name.
    #[must_use]
    pub fn reader(&self) -> &Reader {
        &self.reader
    }

    pub fn set_reader(&mut self, reader: Reader) {
        self.reader = reader;
    }

    /// A digest only when the current context contains a complete read of this source.
    #[must_use]
    pub fn whole_read_digest(&self, file: &Path) -> Option<String> {
        let real = canonical(file);
        if self.reread.contains(&real) || self.changed.contains(&real) {
            return None;
        }
        let seen = self.seen.get(&real)?;
        if seen.partial {
            return None;
        }
        seen.sha256.clone()
    }

    /// Where `line` of the version `digest` is now, through the file tool's own edits since; `None` when replaced.
    #[must_use]
    pub fn own_line(&self, file: &Path, digest: &str, line: u64) -> Option<u64> {
        self.chains.line(&canonical(file), digest, line)
    }

    /// Remember the file as read now (stat only). `known`: its digest when the caller has it (kept if the size agrees).
    /// `partial`: the read showed a range or a cut view (`lines`, when known). Reads of an unchanged file add up: a later
    /// range joins the earlier ones, and never takes back a whole read.
    pub fn record(
        &mut self,
        file: &Path,
        known: Option<&KnownContent>,
        partial: bool,
        lines: Option<LineRange>,
    ) {
        let real = canonical(file);
        let stat = stat_of(&real);
        self.reread.remove(&real);
        self.chains.chains.remove(&real);
        // A range of a file that changed after its recorded read shows only that range of the current file.
        let was_stale = self.changed.remove(&real);
        let Some(stat) = stat else {
            self.seen.remove(&real);
            return;
        };
        let before = self.seen.get(&real);
        let same = !was_stale && before.is_some_and(|before| before.stat.same_as(&stat));
        if partial && same && before.is_some_and(|before| !before.partial) {
            return;
        }
        let lines = if partial {
            let base = if same {
                before.map_or(&[][..], |before| before.lines.as_slice())
            } else {
                &[]
            };
            merge_ranges(base, lines)
        } else {
            Vec::new()
        };
        let sha256 = known
            .filter(|known| known.size == stat.size)
            .map(|known| known.sha256.clone());
        self.seen.insert(
            real,
            Snapshot {
                stat,
                sha256,
                partial,
                lines,
            },
        );
    }

    /// Record the file after the file tool's own edit: its digest is known (`known`), but the agent has seen only what
    /// its earlier reads showed, so a partial read stays partial. The ranges stay when the edit kept the line count
    /// (`line_delta` 0); otherwise they start over. `link`: the edit's line map, for anchors on the whole-read version.
    pub fn edited(
        &mut self,
        file: &Path,
        known: Option<&KnownContent>,
        line_delta: Option<i64>,
        link: Option<OwnEdit>,
    ) {
        let real = canonical(file);
        let before = self.seen.get(&real).cloned();
        let chain = self.chains.chains.remove(&real);
        self.record(&real, known, false, None);
        let now_sha = self.seen.get(&real).map(|now| now.sha256.clone());
        if let (Some(link), Some(before)) = (link, &before)
            && !before.partial
            && before.sha256.as_deref() == Some(link.from.as_str())
            && now_sha
                .as_ref()
                .is_some_and(|sha| sha.as_deref() == Some(link.to.as_str()))
        {
            self.chains.extend(real.clone(), chain, link);
        }
        if before.as_ref().is_some_and(|before| !before.partial) {
            return;
        }
        let Some(now) = self.seen.get_mut(&real) else {
            return;
        };
        now.partial = true;
        now.lines = if line_delta == Some(0) {
            before.map(|before| before.lines).unwrap_or_default()
        } else {
            Vec::new()
        };
    }

    /// The file's bytes changed after the read the guard records: a write or delete needs a fresh read.
    pub fn stale(&mut self, file: &Path) {
        let real = canonical(file);
        self.chains.chains.remove(&real);
        self.changed.insert(real);
    }

    /// Forget one file, e.g. after /rewind replaced it: the model must read it again before writing it.
    pub fn forget(&mut self, file: &Path) {
        let real = canonical(file);
        self.seen.remove(&real);
        self.changed.remove(&real);
        self.chains.chains.remove(&real);
        self.reread.insert(real);
    }

    /// Rebuild the memory from what the context shows now. A file read earlier but no longer in view must be read
    /// again; one in view counts as read when it was not modified after the read (`at`), else it is stale.
    pub fn restore(&mut self, in_context: &[ContextRead]) {
        self.reread.extend(self.seen.keys().cloned());
        self.seen.clear();
        self.changed.clear();
        self.chains.chains.clear();
        for read in in_context {
            let real = canonical(&read.file);
            let Some(stat) = stat_of(&real) else {
                continue;
            };
            self.reread.remove(&real);
            if stat.mtime_ms.max(stat.ctime_ms) <= read.at {
                let lines = if read.partial {
                    merge_ranges(&read.lines, None)
                } else {
                    Vec::new()
                };
                self.seen.insert(
                    real,
                    Snapshot {
                        stat,
                        sha256: None,
                        partial: read.partial,
                        lines,
                    },
                );
            } else {
                self.changed.insert(real);
            }
        }
    }

    /// The refusal of a change to `file`, by stat alone (no read), else the current stat and the digest the file must
    /// still have; the caller verifies that against the bytes it reads (`judge_change`). `modifier` names who last
    /// changed the file (a sentence with a leading space, or empty); it is asked only when the file moved.
    pub fn inspect(
        &self,
        file: &Path,
        mode: FileMutationMode,
        display: &str,
        modifier: &mut dyn FnMut() -> String,
    ) -> Inspection {
        let real = canonical(file);
        let Some(current) = stat_of(&real) else {
            return match mode {
                FileMutationMode::Write => Inspection::default(),
                FileMutationMode::Edit | FileMutationMode::Delete => {
                    Inspection::refused(format!("{display} does not exist."))
                }
            };
        };
        let edit = mode == FileMutationMode::Edit;
        if self.reread.contains(&real) {
            return Inspection::unseen(current, mode, || reread_refusal(display, &self.reader));
        }
        if self.changed.contains(&real) {
            let by = modifier();
            return if edit {
                Inspection::stale(current, false, by)
            } else {
                Inspection::refused(stale_refusal(display, &self.reader, &by))
            };
        }
        let Some(seen) = self.seen.get(&real) else {
            return Inspection::unseen(current, mode, || unread_refusal(display, &self.reader));
        };
        // ctime and inode also move on a same-size rewrite that restored the mtime, or a rename over the file. With a
        // known digest a same-size move is left to the content check (a touch or a no-op rewrite is not a change).
        let moved = !seen.stat.same_as(&current);
        let by = if moved { modifier() } else { String::new() };
        if moved && (seen.sha256.is_none() || seen.stat.size != current.size) {
            return if edit {
                Inspection::stale(current, false, by)
            } else {
                Inspection::refused(stale_refusal(display, &self.reader, &by))
            };
        }
        Inspection {
            current: Some(current),
            by: (!by.is_empty()).then_some(by),
            expected: seen.sha256.clone(),
            lines: (seen.partial && mode == FileMutationMode::Write).then(|| seen.lines.clone()),
            ..Inspection::default()
        }
    }

    /// `inspect`, then `judge_change` over the file's bytes now: the refusal of the change, if any.
    pub fn check(
        &self,
        file: &Path,
        mode: FileMutationMode,
        display: &str,
        modifier: &mut dyn FnMut() -> String,
    ) -> Option<String> {
        let inspection = self.inspect(file, mode, display, modifier);
        if inspection.refusal.is_some() {
            return inspection.refusal;
        }
        let data = match inspection.current {
            Some(_) => match fs::read(file) {
                Ok(data) => Some(data),
                Err(_) => return Some(stale_refusal(display, &self.reader, "")),
            },
            None => None,
        };
        let digest = data.as_deref().map(sha256_hex);
        judge_change(
            display,
            mode,
            &inspection,
            data.as_deref(),
            digest.as_deref(),
            &self.reader,
        )
        .refusal
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn none() -> String {
        String::new()
    }

    fn range(first: u64, last: Option<u64>) -> LineRange {
        LineRange { first, last }
    }

    #[test]
    fn guards_are_isolated_and_a_write_needs_every_line_read() {
        let dir = tempdir().unwrap();
        let file = fs::canonicalize(dir.path()).unwrap().join("a.ts");
        fs::write(&file, "1\n2\n3\n4\n").unwrap();
        let mut reading = FileGuard::new();
        let other = FileGuard::new();
        reading.record(&file, None, true, Some(range(1, Some(2))));
        let refusal = reading
            .check(&file, FileMutationMode::Write, "a.ts", &mut none)
            .unwrap();
        assert!(
            refusal.contains("you have seen lines 1–2 of its 4 lines"),
            "{refusal}"
        );
        assert!(refusal.contains("(sed -n '3,4p' <file>)"), "{refusal}");
        assert!(
            other
                .check(&file, FileMutationMode::Write, "a.ts", &mut none)
                .unwrap()
                .contains("was not read in this session")
        );
        reading.record(&file, None, true, Some(range(3, None)));
        assert_eq!(
            reading.check(&file, FileMutationMode::Write, "a.ts", &mut none),
            None
        );
    }

    #[test]
    fn the_modifier_is_asked_only_when_the_file_moved() {
        let dir = tempdir().unwrap();
        let file = fs::canonicalize(dir.path()).unwrap().join("a.ts");
        fs::write(&file, "a\n").unwrap();
        let mut guard = FileGuard::new();
        guard.record(&file, None, false, None);
        let mut asked = 0;
        let mut modifier = || {
            asked += 1;
            "peer changed it.".to_owned()
        };
        assert_eq!(
            guard.check(&file, FileMutationMode::Write, "a.ts", &mut modifier),
            None
        );
        guard.stale(&file);
        let refusal = guard
            .check(&file, FileMutationMode::Write, "a.ts", &mut modifier)
            .unwrap();
        assert!(refusal.ends_with("before modifying it.peer changed it."));
        assert_eq!(asked, 1);
    }

    #[test]
    fn a_preview_is_spelled_as_json_stringify_does() {
        let units: Vec<u16> = "a\"\u{1}\u{2028}".encode_utf16().chain([0xd83d]).collect();
        assert_eq!(js_json_string(&units), "\"a\\\"\\u0001\u{2028}\\ud83d\"");
    }

    #[test]
    fn ranges_merge_and_gaps_count_to_the_end() {
        let merged = merge_ranges(
            &[range(3, Some(4)), range(1, Some(2))],
            Some(range(6, None)),
        );
        assert_eq!(first_gap(&merged, 10), Some(5));
        assert_eq!(describe_ranges(&merged), "lines 1–4, lines 6 to the end");
    }
}
