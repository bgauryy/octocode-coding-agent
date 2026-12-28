//! Large-paste markers, paste cleanup, image-path pastes and the paste-burst detector.
//!
//! A paste above 10 lines or 1000 characters shows as
//! `[paste #N +L lines]` / `[paste #N C chars]` and expands on submit; the cursor and deletion treat a registered
//! marker as one unit (`buffer.rs`), deleting one renumbers the higher ids. Bracketed-paste cleanup follows
//! `packages/tui/src/components/editor/editing.ts:125-171`. Image paths are
//! recognised as the host's path rules do.

use std::collections::BTreeMap;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// A paste becomes a marker above this many lines (a trailing newline ends the last line).
pub const MARKER_MIN_LINES: usize = 10;
/// ... or above this many characters (UTF-16 units, as the TypeScript editor counts).
pub const MARKER_MIN_CHARS: usize = 1000;
/// A pasted image path list is short; anything longer is prose or a log.
pub const MAX_IMAGE_PASTE_CHARS: usize = 4096;
/// Image extensions a paste may name.
pub const IMAGE_EXTENSIONS: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];

const MARKER_PREFIX: &str = "[paste #";

/// Parses a marker at the very start of `text`: its id and byte length.
pub fn parse_marker(text: &str) -> Option<(usize, usize)> {
    let rest = text.strip_prefix(MARKER_PREFIX)?;
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 {
        return None;
    }
    let id: usize = rest[..digits].parse().ok()?;
    let after = &rest[digits..];
    let suffix = if after.starts_with(']') {
        0
    } else {
        let body = after.strip_prefix(' ')?;
        let end = body.find(']')?;
        let inner = &body[..end];
        let all_digits =
            |value: &str| !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
        let valid = match inner.strip_prefix('+') {
            Some(lines) => lines.strip_suffix(" lines").is_some_and(all_digits),
            None => inner.strip_suffix(" chars").is_some_and(all_digits),
        };
        if !valid {
            return None;
        }
        1 + end
    };
    Some((id, MARKER_PREFIX.len() + digits + suffix + 1))
}

/// Whether `segment` is exactly one marker.
#[cfg(test)]
pub fn is_marker(segment: &str) -> bool {
    parse_marker(segment).is_some_and(|(_, len)| len == segment.len())
}

/// The byte ranges of every marker in `text` whose id is in `ids`.
pub fn marker_ranges(text: &str, ids: &[usize]) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    if ids.is_empty() || !text.contains(MARKER_PREFIX) {
        return out;
    }
    let mut from = 0;
    while let Some(found) = text[from..].find(MARKER_PREFIX) {
        let start = from + found;
        match parse_marker(&text[start..]) {
            Some((id, len)) => {
                if ids.contains(&id) {
                    out.push(start..start + len);
                }
                from = start + len;
            }
            None => from = start + MARKER_PREFIX.len(),
        }
    }
    out
}

/// The marker a large text shows as, or `None` when the text is small enough to insert.
pub fn large_marker(id: usize, text: &str) -> Option<String> {
    let body = text.strip_suffix('\n').unwrap_or(text);
    let lines = body.split('\n').count();
    if lines > MARKER_MIN_LINES {
        return Some(format!("[paste #{id} +{lines} lines]"));
    }
    let chars = text.encode_utf16().count();
    (chars > MARKER_MIN_CHARS).then(|| format!("[paste #{id} {chars} chars]"))
}

/// Renumbers every marker in `text` whose id is above `removed` (one lower).
pub fn renumber(text: &str, removed: usize) -> String {
    let mut out = String::with_capacity(text.len());
    let mut from = 0;
    while let Some(found) = text[from..].find(MARKER_PREFIX) {
        let start = from + found;
        out.push_str(&text[from..start]);
        match parse_marker(&text[start..]) {
            Some((id, len)) => {
                let marker = &text[start..start + len];
                if id > removed {
                    let suffix = &marker[MARKER_PREFIX.len() + id.to_string().len()..];
                    out.push_str(&format!("{MARKER_PREFIX}{}{suffix}", id - 1));
                } else {
                    out.push_str(marker);
                }
                from = start + len;
            }
            None => {
                out.push_str(MARKER_PREFIX);
                from = start + MARKER_PREFIX.len();
            }
        }
    }
    out.push_str(&text[from..]);
    out
}

/// The paste registry: id to text, plus the id counter (`pasteCounter`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PasteStore {
    pastes: BTreeMap<usize, Arc<str>>,
    counter: usize,
}

impl PasteStore {
    /// A registry holding `pastes` (history entries, restored drafts).
    pub fn from_entries(pastes: BTreeMap<usize, Arc<str>>) -> Self {
        let counter = pastes.keys().next_back().copied().unwrap_or(0);
        Self { pastes, counter }
    }

    pub fn is_empty(&self) -> bool {
        self.pastes.is_empty()
    }

    pub fn ids(&self) -> Vec<usize> {
        self.pastes.keys().copied().collect()
    }

    pub fn get(&self, id: usize) -> Option<&str> {
        self.pastes.get(&id).map(|text| &**text)
    }

    /// The text to insert for cleaned pasted `text`: a marker for a large paste (registered), else `None`.
    pub fn register(&mut self, text: &str) -> Option<String> {
        let id = self.counter + 1;
        let marker = large_marker(id, text)?;
        self.counter = id;
        self.pastes.insert(id, Arc::from(text));
        Some(marker)
    }

    /// `text` with every registered marker replaced by its paste (one pass, so pasted text is never re-expanded).
    pub fn expand(&self, text: &str) -> String {
        if self.pastes.is_empty() || !text.contains(MARKER_PREFIX) {
            return text.to_string();
        }
        let mut out = String::with_capacity(text.len());
        let mut from = 0;
        while let Some(found) = text[from..].find(MARKER_PREFIX) {
            let start = from + found;
            out.push_str(&text[from..start]);
            match parse_marker(&text[start..]) {
                Some((id, len)) => {
                    match self.pastes.get(&id) {
                        Some(paste) => out.push_str(paste),
                        None => out.push_str(&text[start..start + len]),
                    }
                    from = start + len;
                }
                None => {
                    out.push_str(MARKER_PREFIX);
                    from = start + MARKER_PREFIX.len();
                }
            }
        }
        out.push_str(&text[from..]);
        out
    }

    /// Removes paste `id`; higher ids shift down by one (the caller renumbers the text with [`renumber`]).
    pub fn remove(&mut self, id: usize) {
        self.pastes.remove(&id);
        self.counter = self.counter.saturating_sub(1);
        let higher: Vec<usize> = self
            .pastes
            .keys()
            .copied()
            .filter(|key| *key > id)
            .collect();
        for key in higher {
            if let Some(text) = self.pastes.remove(&key) {
                self.pastes.insert(key - 1, text);
            }
        }
    }

    pub fn clear(&mut self) {
        self.pastes.clear();
        self.counter = 0;
    }
}

/// Decodes tmux's extended-key control sequences inside a paste (`ESC [ 27;5;N ~` and `ESC [ N;5u`) to control bytes.
pub fn decode_control_keys(text: &str) -> String {
    if !text.contains("\x1b[") {
        return text.to_string();
    }
    let control = |codepoint: u32| -> Option<char> {
        match codepoint {
            97..=122 => char::from_u32(codepoint - 96),
            64..=95 => char::from_u32(codepoint - 64),
            _ => None,
        }
    };
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("\x1b[") {
        out.push_str(&rest[..at]);
        let tail = &rest[at + 2..];
        let decoded = decode_sequence(tail, &control);
        match decoded {
            Some((ch, consumed)) => {
                out.push(ch);
                rest = &tail[consumed..];
            }
            None => {
                out.push_str("\x1b[");
                rest = tail;
            }
        }
    }
    out.push_str(rest);
    out
}

fn decode_sequence(tail: &str, control: &impl Fn(u32) -> Option<char>) -> Option<(char, usize)> {
    let number = |value: &str| -> Option<u32> {
        (!value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()))
            .then(|| value.parse().ok())
            .flatten()
    };
    if let Some(rest) = tail.strip_prefix("27;5;") {
        let end = rest.find('~')?;
        let ch = control(number(&rest[..end])?)?;
        return Some((ch, 5 + end + 1));
    }
    let end = tail.find('u')?;
    let body = tail[..end].strip_suffix(";5")?;
    let ch = control(number(body)?)?;
    Some((ch, end + 1))
}

/// Cleans bracketed-paste text for the editor: control keys decoded, line endings normalised, tabs to four spaces,
/// control characters other than `\n` dropped.
pub fn clean_paste(text: &str) -> String {
    let decoded = decode_control_keys(text);
    super::buffer::normalize(&decoded)
        .chars()
        .filter(|ch| !is_dropped_control(*ch))
        .collect()
}

/// Control characters a paste never keeps (`\x00-\x09`, `\x0b-\x1f`, `\x7f-\x9f`); `\n` stays.
pub fn is_dropped_control(ch: char) -> bool {
    matches!(ch, '\u{0}'..='\u{9}' | '\u{b}'..='\u{1f}' | '\u{7f}'..='\u{9f}')
}

/// A pasted path (`/`, `~`, `.`, also in quotes) after a word character gets a space in front; a word character is
/// JavaScript's ASCII `\w`. The host finds an image only in a path set apart from the word before it.
pub fn needs_leading_space(cleaned: &str, char_before_cursor: Option<char>) -> bool {
    let path = cleaned.strip_prefix(['\'', '"']).unwrap_or(cleaned);
    path.starts_with(['/', '~', '.'])
        && char_before_cursor.is_some_and(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

/// A paste-burst detector for terminals without bracketed paste: three typed characters less than 12 ms apart are a
/// paste, and an Enter inside it is a newline, not a submit.
#[derive(Debug, Clone, Copy, Default)]
pub struct PasteBurst {
    last: Option<Instant>,
    run: u32,
}

impl PasteBurst {
    const GAP: Duration = Duration::from_millis(12);
    const HOLD: Duration = Duration::from_millis(40);
    const MIN_RUN: u32 = 3;

    /// A printable key arrived at `now`.
    pub fn note_char(&mut self, now: Instant) {
        self.run = match self.last {
            Some(last) if now.saturating_duration_since(last) <= Self::GAP => self.run + 1,
            _ => 1,
        };
        self.last = Some(now);
    }

    /// Whether `now` falls inside a burst; an Enter inside it extends it.
    pub fn in_burst(&mut self, now: Instant) -> bool {
        let inside = self.run >= Self::MIN_RUN
            && self
                .last
                .is_some_and(|last| now.saturating_duration_since(last) <= Self::HOLD);
        if inside {
            self.last = Some(now);
        }
        inside
    }

    /// Any other key ends the burst.
    pub fn reset(&mut self) {
        self.last = None;
        self.run = 0;
    }
}

/// `quoteIfNeeded`: a shell-safe form of `value`.
pub fn quote_if_needed(value: &str) -> String {
    let plain = !value.is_empty()
        && value.chars().all(|ch| {
            ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.' | '/' | '~' | ':' | '@')
        });
    if plain {
        value.to_string()
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

/// Splits a pasted line into shell-like words (quotes and backslash escapes), as `splitPathWords` does.
pub fn split_path_words(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut quote: Option<char> = None;
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if let Some(open) = quote {
            if ch == open {
                quote = None;
            } else if ch == '\\' && open == '"' && chars.peek().is_some() {
                if let Some(next) = chars.next() {
                    word.push(next);
                }
            } else {
                word.push(ch);
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
            in_word = true;
        } else if ch == '\\' && chars.peek().is_some() {
            if let Some(next) = chars.next() {
                word.push(next);
            }
            in_word = true;
        } else if ch.is_whitespace() {
            if in_word {
                words.push(std::mem::take(&mut word));
            }
            in_word = false;
        } else {
            word.push(ch);
            in_word = true;
        }
    }
    if in_word {
        words.push(word);
    }
    words
}

/// The absolute path a pasted word names: a `file://` URL, `~/…`, an absolute path, or one relative to `cwd`.
pub fn resolve_candidate(word: &str, cwd: &Path) -> Option<PathBuf> {
    if word.starts_with("file://") {
        return url::Url::parse(word).ok()?.to_file_path().ok();
    }
    if let Some(rest) = word.strip_prefix("~/") {
        let home = std::env::var_os("HOME").map(PathBuf::from)?;
        return Some(home.join(rest));
    }
    let path = Path::new(word);
    Some(if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    })
}

/// Whether `path` has an image extension (by name alone).
pub fn has_image_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| IMAGE_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

fn image_candidate(word: &str, cwd: &Path) -> Option<PathBuf> {
    resolve_candidate(word, cwd).filter(|path| has_image_extension(path))
}

/// The image candidates a paste names by name alone (no file access), or `None` when any part cannot be one.
pub fn pasted_image_candidates(text: &str, cwd: &Path) -> Option<(Option<PathBuf>, Vec<PathBuf>)> {
    let trimmed = text.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_IMAGE_PASTE_CHARS
        || trimmed
            .chars()
            .any(|ch| ch.is_control() && !ch.is_whitespace())
    {
        return None;
    }
    // An unquoted path with raw spaces is one file; otherwise the words are separate paths.
    let whole = image_candidate(trimmed, cwd);
    let mut words = Vec::new();
    for word in split_path_words(trimmed) {
        match image_candidate(&word, cwd) {
            Some(path) => words.push(path),
            None if whole.is_some() => {
                words.clear();
                break;
            }
            None => return None,
        }
    }
    if whole.is_none() && words.is_empty() {
        return None;
    }
    Some((whole, words))
}

/// The existing image files a paste names, or `None` when any part is not one. Reads file metadata only.
pub fn pasted_image_paths(text: &str, cwd: &Path) -> Option<Vec<PathBuf>> {
    let (whole, words) = pasted_image_candidates(text, cwd)?;
    if let Some(whole) = whole
        && whole.is_file()
    {
        return Some(vec![whole]);
    }
    (!words.is_empty() && words.iter().all(|path| path.is_file())).then_some(words)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(count: usize) -> String {
        (0..count)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn markers_follow_the_node_thresholds() {
        assert_eq!(large_marker(1, &lines(10)), None);
        assert_eq!(
            large_marker(1, &lines(11)).as_deref(),
            Some("[paste #1 +11 lines]")
        );
        // A newline that ends the text ends its last line.
        assert_eq!(
            large_marker(2, &format!("{}\n", lines(40))).as_deref(),
            Some("[paste #2 +40 lines]")
        );
        assert_eq!(large_marker(1, &"a".repeat(1000)), None);
        assert_eq!(
            large_marker(3, &"a".repeat(1001)).as_deref(),
            Some("[paste #3 1001 chars]")
        );
    }

    #[test]
    fn parses_only_well_formed_markers() {
        assert_eq!(parse_marker("[paste #12]"), Some((12, 11)));
        assert_eq!(parse_marker("[paste #1 +40 lines] tail"), Some((1, 20)));
        assert_eq!(parse_marker("[paste #1 1234 chars]"), Some((1, 21)));
        assert_eq!(parse_marker("[paste #x]"), None);
        assert_eq!(parse_marker("[paste #1 +lines]"), None);
        assert!(is_marker("[paste #1 +40 lines]"));
        assert!(!is_marker("[paste #1 +40 lines] "));
    }

    #[test]
    fn expands_and_renumbers() {
        let mut store = PasteStore::default();
        let first = store.register(&lines(20)).unwrap_or_default();
        let second = store.register(&lines(30)).unwrap_or_default();
        assert_eq!(first, "[paste #1 +20 lines]");
        assert_eq!(second, "[paste #2 +30 lines]");
        assert_eq!(
            store.expand(&format!("a {second} b")),
            format!("a {} b", lines(30))
        );
        // Removing #1 shifts #2 down to #1 and renumbers the text.
        store.remove(1);
        assert_eq!(store.ids(), vec![1]);
        assert_eq!(
            renumber(&format!("x {second}"), 1),
            "x [paste #1 +30 lines]"
        );
        assert_eq!(store.expand("[paste #1 +30 lines]"), lines(30));
    }

    #[test]
    fn marker_ranges_need_a_registered_id() {
        let text = "a [paste #1 +20 lines] b [paste #2 +30 lines]";
        assert_eq!(marker_ranges(text, &[1]), vec![2..22]);
        assert!(marker_ranges(text, &[]).is_empty());
    }

    #[test]
    fn cleans_pasted_text() {
        assert_eq!(clean_paste("a\r\nb\tc\x07d\u{85}"), "a\nb    cd");
        assert_eq!(clean_paste("x\x1b[27;5;106~y"), "x\ny");
        assert_eq!(clean_paste("x\x1b[106;5uy"), "x\ny");
        assert!(needs_leading_space("/usr/bin", Some('d')));
        assert!(!needs_leading_space("/usr/bin", Some(' ')));
        assert!(!needs_leading_space("usr", Some('d')));
        assert!(needs_leading_space("./a", Some('_')));
        assert!(!needs_leading_space("/usr/bin", Some('é')));
        // Terminals quote a dropped file whose name has spaces.
        assert!(needs_leading_space("'/a b.png'", Some('0')));
        assert!(needs_leading_space("\"~/a b.png\"", Some('d')));
        assert!(!needs_leading_space("'/a b.png'", Some('@')));
        assert!(!needs_leading_space("'word'", Some('d')));
    }

    #[test]
    fn bursts_turn_enter_into_a_newline() {
        let start = Instant::now();
        let mut burst = PasteBurst::default();
        for step in 0..3 {
            burst.note_char(start + Duration::from_millis(step * 4));
        }
        assert!(burst.in_burst(start + Duration::from_millis(14)));
        assert!(!burst.in_burst(start + Duration::from_millis(500)));
        let mut slow = PasteBurst::default();
        for step in 0..5 {
            slow.note_char(start + Duration::from_millis(step * 100));
        }
        assert!(!slow.in_burst(start + Duration::from_millis(405)));
    }

    #[test]
    fn splits_dropped_paths() {
        assert_eq!(
            split_path_words(r"/a/b\ c.png '/d e/f.png' plain.jpg"),
            vec!["/a/b c.png", "/d e/f.png", "plain.jpg"]
        );
        assert_eq!(quote_if_needed("/a/b.png"), "/a/b.png");
        assert_eq!(quote_if_needed("/a b/it's.png"), "'/a b/it'\\''s.png'");
    }

    #[test]
    fn image_paths_need_existing_files() {
        let dir = std::env::temp_dir().join(format!("octocode-tui-paste-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let image = dir.join("shot one.PNG");
        let _ = std::fs::write(&image, b"png");
        let quoted = format!("'{}'", image.display());
        assert_eq!(pasted_image_paths(&quoted, &dir), Some(vec![image.clone()]));
        assert_eq!(
            pasted_image_paths(&image.display().to_string(), &dir),
            Some(vec![image.clone()])
        );
        assert_eq!(pasted_image_paths("notes.txt", &dir), None);
        assert_eq!(pasted_image_paths("missing.png", &dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
