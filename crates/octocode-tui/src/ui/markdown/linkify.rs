//! File references and link targets in Markdown text: a hand-written port of
//! `packages/tui/src/components/markdown/linkify.ts` and `markdownReferenceUrl`.
//! `src/a.ts`, `~/x/b.md`, `src/a.ts:12[:3]` and `main.ts:4` are references; versions (`v1.2.3`), times (`12:30`),
//! names (`Node.js`), URLs and emails are not. Bare URLs, `www.` hosts and emails are GFM autolinks, found with the
//! rules `marked` 18 uses (`url`, `_backpedal`, `email`), since `pulldown-cmark` has no extended autolinks.

use std::ops::Range;
use std::path::{Component, Path, PathBuf};

use crate::ui::rich::link::destination;

/// A file path found in text, with its `:line[:col]` when written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileReference {
    /// Byte range of the whole reference (line and column included).
    pub range: Range<usize>,
    /// The path as written, without line or column.
    pub path: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
}

/// Extensions that count as a file without a directory part when a line number follows.
const BARE_FILE_EXTENSIONS: &[&str] = &[
    "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "md", "mdx", "py", "rb",
    "rs", "go", "java", "kt", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "php", "sh", "bash",
    "zsh", "yml", "yaml", "toml", "xml", "html", "css", "scss", "vue", "svelte", "sql", "lock",
    "txt", "log", "ini", "cfg", "conf", "env",
];

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// Characters of a path run: `[\w.+~\\/-]`.
fn is_path_char(byte: u8) -> bool {
    is_word(byte) || matches!(byte, b'.' | b'+' | b'~' | b'\\' | b'/' | b'-')
}

/// Characters that may not precede a reference: `[\w./\\@:~+-]`.
fn blocks_start(byte: u8) -> bool {
    is_word(byte) || matches!(byte, b'.' | b'/' | b'\\' | b'@' | b':' | b'~' | b'+' | b'-')
}

fn digits_end(bytes: &[u8], from: usize) -> usize {
    let mut end = from;
    while bytes.get(end).is_some_and(u8::is_ascii_digit) {
        end += 1;
    }
    end
}

/// The reference's tail check `(?![\w/@\\]|:\d|\.\w)`.
fn tail_ok(bytes: &[u8], end: usize) -> bool {
    match bytes.get(end) {
        None => true,
        Some(&next) if is_word(next) || matches!(next, b'/' | b'@' | b'\\') => false,
        Some(b':') => !bytes.get(end + 1).is_some_and(u8::is_ascii_digit),
        Some(b'.') => !bytes.get(end + 1).is_some_and(|byte| is_word(*byte)),
        Some(_) => true,
    }
}

struct RunMatch {
    end: usize,
    path_end: usize,
    line: Option<u32>,
    column: Option<u32>,
}

/// Matches one path run `bytes[start..run_end]` as the regex would: the last dot that leaves a valid extension and tail.
fn match_run(bytes: &[u8], start: usize, run_end: usize) -> Option<RunMatch> {
    for dot in (start + 1..run_end).rev() {
        if bytes[dot] != b'.' || !(is_word(bytes[dot - 1]) || bytes[dot - 1] == b'-') {
            continue;
        }
        if !bytes.get(dot + 1).is_some_and(u8::is_ascii_alphabetic) {
            continue;
        }
        let mut ext_end = dot + 1;
        while bytes.get(ext_end).is_some_and(|byte| is_word(*byte)) {
            ext_end += 1;
        }
        if ext_end - (dot + 1) > 10 {
            continue;
        }
        // Optional `:line[:col]`, longest first.
        if bytes.get(ext_end) == Some(&b':') {
            let line_end = digits_end(bytes, ext_end + 1);
            if line_end > ext_end + 1 {
                let line = parse_number(bytes, ext_end + 1, line_end);
                if bytes.get(line_end) == Some(&b':') {
                    let col_end = digits_end(bytes, line_end + 1);
                    if col_end > line_end + 1 && tail_ok(bytes, col_end) {
                        return Some(RunMatch {
                            end: col_end,
                            path_end: ext_end,
                            line: Some(line),
                            column: Some(parse_number(bytes, line_end + 1, col_end)),
                        });
                    }
                }
                if tail_ok(bytes, line_end) {
                    return Some(RunMatch {
                        end: line_end,
                        path_end: ext_end,
                        line: Some(line),
                        column: None,
                    });
                }
            }
        }
        if tail_ok(bytes, ext_end) {
            return Some(RunMatch {
                end: ext_end,
                path_end: ext_end,
                line: None,
                column: None,
            });
        }
    }
    None
}

fn parse_number(bytes: &[u8], from: usize, to: usize) -> u32 {
    std::str::from_utf8(&bytes[from..to])
        .ok()
        .and_then(|digits| digits.parse().ok())
        .unwrap_or(u32::MAX)
}

/// The file paths in `text`: `src/a.ts`, `~/x/b.md`, `src/a.ts:12[:3]`, `main.ts:4`.
pub fn find_file_references(text: &str) -> Vec<FileReference> {
    let mut found = Vec::new();
    if !text.contains([':', '\\', '/']) {
        return found;
    }
    let bytes = text.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() {
        if !is_path_char(bytes[index]) {
            index += 1;
            continue;
        }
        let start = index;
        let mut run_end = index;
        while bytes.get(run_end).is_some_and(|byte| is_path_char(*byte)) {
            run_end += 1;
        }
        let allowed = start == 0 || !blocks_start(bytes[start - 1]);
        let matched = if allowed {
            match_run(bytes, start, run_end)
        } else {
            None
        };
        let Some(found_match) = matched else {
            index = run_end;
            continue;
        };
        index = found_match.end;
        let path = &text[start..found_match.path_end];
        let has_directory = path.contains(['/', '\\']);
        match found_match.line {
            None => {
                if has_directory {
                    found.push(FileReference {
                        range: start..found_match.end,
                        path: path.to_string(),
                        line: None,
                        column: None,
                    });
                }
            }
            Some(line) => {
                let extension = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
                if !has_directory && !BARE_FILE_EXTENSIONS.contains(&extension.as_str()) {
                    continue;
                }
                if line < 1 {
                    continue;
                }
                found.push(FileReference {
                    range: start..found_match.end,
                    path: path.to_string(),
                    line: Some(line),
                    column: found_match.column,
                });
            }
        }
    }
    found
}

/// `text` when it is a single `http:`, `https:` or `file:` URL and nothing else, normalized.
pub fn whole_url(text: &str) -> Option<String> {
    let trimmed = text.trim();
    let lower = trimmed.to_ascii_lowercase();
    let scheme_ok = ["http://", "https://", "file://"]
        .iter()
        .any(|scheme| lower.starts_with(scheme));
    if !scheme_ok || trimmed.contains(char::is_whitespace) {
        return None;
    }
    url::Url::parse(trimmed).ok().map(|url| url.to_string())
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// A `file://` URL for `path`: absolute paths as written, `~/` from the home directory, others from `cwd`.
pub fn file_reference_url(
    path: &str,
    cwd: &str,
    home: Option<&str>,
    line: Option<u32>,
    column: Option<u32>,
) -> Option<String> {
    let absolute = if let Some(rest) = path.strip_prefix("~/") {
        Path::new(home?).join(rest)
    } else if Path::new(path).is_absolute() {
        PathBuf::from(path)
    } else {
        Path::new(cwd).join(path)
    };
    let mut url = url::Url::from_file_path(normalize(&absolute)).ok()?;
    if let Some(line) = line.filter(|line| *line > 0) {
        let fragment = match column.filter(|column| *column > 0) {
            Some(column) => format!("L{line}:{column}"),
            None => format!("L{line}"),
        };
        url.set_fragment(Some(&fragment));
    }
    Some(url.to_string())
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = text.get(index + 1..index + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// A link's full destination (`markdownReferenceUrl`): a whole file reference, an absolute URL, or a path relative to
/// `cwd`. `None` for empty, control-character and `#anchor` targets.
pub fn markdown_reference_url(target: &str, cwd: &str, home: Option<&str>) -> Option<String> {
    if target.is_empty() || target.starts_with('#') || target.chars().any(char::is_control) {
        return None;
    }
    if let Some(reference) = find_file_references(target).first()
        && reference.range == (0..target.len())
    {
        return file_reference_url(&reference.path, cwd, home, reference.line, reference.column);
    }
    let bytes = target.as_bytes();
    let scheme_len = bytes
        .iter()
        .position(|byte| {
            !(byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'.' | b'-' | b'_'))
        })
        .unwrap_or(bytes.len());
    let has_scheme = scheme_len > 0
        && bytes[0].is_ascii_alphabetic()
        && bytes.get(scheme_len) == Some(&b':')
        && !(scheme_len == 1 && matches!(bytes.get(2), Some(b'\\' | b'/')));
    if has_scheme {
        return url::Url::parse(target).ok().map(|url| url.to_string());
    }
    let (path, hash) = match target.find('#') {
        Some(at) => (&target[..at], Some(&target[at + 1..])),
        None => (target, None),
    };
    let path = percent_decode(path)?;
    let mut url = url::Url::parse(&file_reference_url(&path, cwd, home, None, None)?).ok()?;
    if let Some(hash) = hash {
        url.set_fragment(Some(hash));
    }
    Some(url.to_string())
}

/// The link target of a code span that holds only a file path or only a URL.
pub fn code_span_url(text: &str, cwd: &str, home: Option<&str>) -> Option<String> {
    if let Some(only) = find_file_references(text).first()
        && only.range == (0..text.len())
    {
        return file_reference_url(&only.path, cwd, home, only.line, only.column);
    }
    whole_url(text)
}

/// A GFM autolink found in plain text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Autolink {
    /// Byte range of the shown text.
    pub range: Range<usize>,
    /// The link's `href`: the URL, `http://` before a `www.` host, `mailto:` before an email.
    pub href: String,
}

/// Characters of an email's local part: `[A-Za-z0-9._+-]`.
fn is_email_local(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+' | b'-')
}

/// Characters of an email's domain labels: `[a-zA-Z0-9-_]`.
fn is_domain_label(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')
}

/// The end of an email domain starting at `from` (just past the `@`):
/// `[a-zA-Z0-9-_]+(?:\.[a-zA-Z0-9-_]*[a-zA-Z0-9])+(?![\w-])`, longest match in O(L).
fn email_domain_end(bytes: &[u8], from: usize) -> Option<usize> {
    let mut pos = from;
    while bytes.get(pos).is_some_and(|&byte| is_domain_label(byte)) {
        pos += 1;
    }
    if pos == from {
        return None;
    }
    let mut last_valid = None;
    while bytes.get(pos) == Some(&b'.') {
        pos += 1;
        let label_start = pos;
        while bytes.get(pos).is_some_and(|&byte| is_domain_label(byte)) {
            pos += 1;
        }
        if pos == label_start || !bytes[pos - 1].is_ascii_alphanumeric() {
            break;
        }
        last_valid = Some(pos);
    }
    last_valid
}

/// `marked`'s `_backpedal` rule in O(L): trims trailing punctuation, unbalanced `)` / `(`, and trailing HTML
/// entities (`&name;`) using a single pre-count of parentheses.
fn backpedal(url: &str) -> &str {
    let bytes = url.as_bytes();
    let mut opens = 0usize;
    let mut closes = 0usize;
    for &byte in bytes {
        if byte == b'(' {
            opens += 1;
        } else if byte == b')' {
            closes += 1;
        }
    }
    let mut end = bytes.len();
    while end > 0 {
        let last = bytes[end - 1];
        if b"?!.,:*_'\"~".contains(&last) {
            end -= 1;
            continue;
        }
        if last == b')' {
            if closes > opens {
                closes -= 1;
                end -= 1;
                continue;
            }
            break;
        }
        if last == b'(' {
            if opens > closes {
                opens -= 1;
                end -= 1;
                continue;
            }
            break;
        }
        if last == b';' {
            let mut pos = end - 1;
            while pos > 0 && bytes[pos - 1].is_ascii_alphanumeric() {
                pos -= 1;
            }
            if pos < end - 1 && pos > 0 && bytes[pos - 1] == b'&' {
                end = pos - 1;
                continue;
            }
            break;
        }
        break;
    }
    &url[..end]
}

/// The length of a `http://`, `https://` or `ftp://` prefix (any case) at the start of `rest`.
fn protocol_len(rest: &[u8]) -> Option<usize> {
    let lower = |index: usize| rest.get(index).map(u8::to_ascii_lowercase);
    let scheme = if lower(0) == Some(b'h')
        && lower(1) == Some(b't')
        && lower(2) == Some(b't')
        && lower(3) == Some(b'p')
    {
        if lower(4) == Some(b's') { 5 } else { 4 }
    } else if lower(0) == Some(b'f') && lower(1) == Some(b't') && lower(2) == Some(b'p') {
        3
    } else {
        return None;
    };
    rest.get(scheme..scheme + 3)
        .is_some_and(|sep| sep == b"://")
        .then_some(scheme + 3)
}

/// An email starting exactly at `start`: `local@domain`.
fn email_at(bytes: &[u8], start: usize) -> Option<usize> {
    let mut at = start;
    while bytes.get(at).is_some_and(|byte| is_email_local(*byte)) {
        at += 1;
    }
    if at == start || bytes.get(at) != Some(&b'@') {
        return None;
    }
    email_domain_end(bytes, at + 1)
}

/// A URL autolink (`http(s)://`, `ftp://`, `www.`, `mailto:`/`xmpp:` email) starting at byte `start`.
fn url_at(text: &str, start: usize) -> Option<Autolink> {
    let bytes = text.as_bytes();
    let rest = &bytes[start..];
    for scheme in ["mailto:", "xmpp:"] {
        if rest.starts_with(scheme.as_bytes())
            && let Some(mut end) = email_at(bytes, start + scheme.len())
        {
            if scheme == "xmpp:" && bytes.get(end) == Some(&b'/') {
                let resource = bytes[end + 1..]
                    .iter()
                    .take_while(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'@' | b'.'))
                    .count();
                if resource > 0 {
                    end += 1 + resource;
                }
            }
            let shown = backpedal(&text[start..end]);
            return Some(Autolink {
                range: start..start + shown.len(),
                href: shown.to_string(),
            });
        }
    }
    let www = rest.starts_with(b"www.")
        && (start == 0
            || text[..start].chars().next_back().is_some_and(|before| {
                before.is_whitespace() || matches!(before, '*' | '_' | '~' | '(')
            }));
    let prefix = if www { 4 } else { protocol_len(rest)? };
    if !rest
        .get(prefix)
        .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
    {
        return None;
    }
    let tail = &text[start + prefix..];
    let end = start
        + prefix
        + tail
            .find(|ch: char| ch.is_whitespace() || ch == '<')
            .unwrap_or(tail.len());
    let shown = backpedal(&text[start..end]);
    let href = if www {
        format!("http://{shown}")
    } else {
        shown.to_string()
    };
    Some(Autolink {
        range: start..start + shown.len(),
        href,
    })
}

/// The GFM autolinks in `text`, in order and not overlapping: URLs, `www.` hosts and emails.
pub fn find_autolinks(text: &str) -> Vec<Autolink> {
    let bytes = text.as_bytes();
    let mut found = Vec::new();
    let mut consumed = 0usize;
    let mut at = 0usize;
    while at < bytes.len() {
        // Only ASCII scheme initials can start a URL. They and '@' are always
        // UTF-8 boundaries, so the scan can skip other bytes without decoding.
        if matches!(bytes[at], b'h' | b'H' | b'f' | b'F' | b'w' | b'm' | b'x')
            && let Some(link) = url_at(text, at)
        {
            at = link.range.end.max(at + 1);
            consumed = at;
            found.push(link);
            continue;
        }
        if bytes[at] == b'@' {
            let mut start = at;
            while start > consumed && is_email_local(bytes[start - 1]) {
                start -= 1;
            }
            if start < at
                && let Some(end) = email_domain_end(bytes, at + 1)
            {
                found.push(Autolink {
                    range: start..end,
                    href: format!("mailto:{}", &text[start..end]),
                });
                at = end;
                consumed = end;
                continue;
            }
        }
        at += 1;
    }
    found
}

/// What a stretch of plain text is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Segment {
    Plain(Range<usize>),
    /// A GFM autolink: underlined link text, drawn like a Markdown link to `href`.
    Url {
        range: Range<usize>,
        href: String,
    },
    /// A file reference: link-coloured text.
    File(FileReference),
}

/// Splits `text` into plain pieces, autolinks and file references, in order; the pieces joined are `text` unchanged.
pub fn segments(text: &str) -> Vec<Segment> {
    let mut out = Vec::new();
    let mut at = 0usize;
    let mut gaps = Vec::new();
    for link in find_autolinks(text) {
        gaps.push((at..link.range.start, Some(link.clone())));
        at = link.range.end;
    }
    gaps.push((at..text.len(), None));
    for (gap, url) in gaps {
        let slice = &text[gap.clone()];
        let mut cursor = 0usize;
        for reference in find_file_references(slice) {
            if reference.range.start > cursor {
                out.push(Segment::Plain(
                    gap.start + cursor..gap.start + reference.range.start,
                ));
            }
            cursor = reference.range.end;
            out.push(Segment::File(FileReference {
                range: gap.start + reference.range.start..gap.start + reference.range.end,
                ..reference
            }));
        }
        if cursor < slice.len() {
            out.push(Segment::Plain(gap.start + cursor..gap.end));
        }
        if let Some(link) = url {
            out.push(Segment::Url {
                range: link.range,
                href: link.href,
            });
        }
    }
    out
}

/// The OSC-8-safe destination of a link target: `http`, `https`, `mailto` or `file` only.
pub fn safe_destination(url: &str) -> Option<String> {
    destination(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refs(text: &str) -> Vec<(String, Option<u32>, Option<u32>)> {
        find_file_references(text)
            .into_iter()
            .map(|reference| {
                (
                    text[reference.range].to_string(),
                    reference.line,
                    reference.column,
                )
            })
            .collect()
    }

    #[test]
    fn finds_paths_with_lines_and_columns() {
        assert_eq!(
            refs("see src/a.ts:12:3 and ~/x/b.md."),
            vec![
                ("src/a.ts:12:3".into(), Some(12), Some(3)),
                ("~/x/b.md".into(), None, None)
            ]
        );
        assert_eq!(refs("main.ts:4"), vec![("main.ts:4".into(), Some(4), None)]);
        assert_eq!(refs("./a/b.rs"), vec![("./a/b.rs".into(), None, None)]);
    }

    #[test]
    fn rejects_versions_hosts_times_and_names() {
        assert!(refs("v1.2.3 and 12:30").is_empty());
        assert!(refs("Node.js uses example.com:8080 /").is_empty());
        assert!(refs("mail me@host.com/x.txt").is_empty());
        assert!(refs("https://example.com/a/b.ts").is_empty());
        assert!(refs("a.ts:0").is_empty());
        assert!(refs("name.txt without directory or line").is_empty());
    }

    #[test]
    fn builds_file_urls_against_cwd_and_home() {
        assert_eq!(
            file_reference_url("src/a.ts", "/w", None, Some(12), Some(3)).as_deref(),
            Some("file:///w/src/a.ts#L12:3")
        );
        assert_eq!(
            file_reference_url("~/n.md", "/w", Some("/home/u"), None, None).as_deref(),
            Some("file:///home/u/n.md")
        );
        assert_eq!(
            file_reference_url("../x/y.ts", "/w/p", None, None, None).as_deref(),
            Some("file:///w/x/y.ts")
        );
        assert!(file_reference_url("~/n.md", "/w", None, None, None).is_none());
    }

    #[test]
    fn reference_urls_follow_the_node_rules() {
        assert_eq!(
            markdown_reference_url("https://a.dev/x", "/w", None).as_deref(),
            Some("https://a.dev/x")
        );
        assert_eq!(
            markdown_reference_url("docs/guide.md#top", "/w", None).as_deref(),
            Some("file:///w/docs/guide.md#top")
        );
        assert_eq!(markdown_reference_url("#anchor", "/w", None), None);
        assert_eq!(markdown_reference_url("", "/w", None), None);
        assert_eq!(
            markdown_reference_url("src/a.ts:9", "/w", None).as_deref(),
            Some("file:///w/src/a.ts#L9")
        );
    }

    #[test]
    fn segments_cover_the_text_in_order() {
        let text = "go to https://x.dev/a, then src/a.ts:3 now";
        let parts = segments(text);
        let joined: String = parts
            .iter()
            .map(|part| match part {
                Segment::Plain(range) | Segment::Url { range, .. } => &text[range.clone()],
                Segment::File(reference) => &text[reference.range.clone()],
            })
            .collect();
        assert_eq!(joined, text);
        assert!(parts.iter().any(|part| matches!(part, Segment::Url { .. })));
        assert!(parts.iter().any(|part| matches!(part, Segment::File(_))));
    }

    fn links(text: &str) -> Vec<(String, String)> {
        find_autolinks(text)
            .into_iter()
            .map(|link| (text[link.range].to_string(), link.href))
            .collect()
    }

    fn pair(shown: &str, href: &str) -> (String, String) {
        (shown.to_string(), href.to_string())
    }

    /// Link tokens `marked` 18 produces for the same text.
    #[test]
    fn autolinks_follow_the_marked_rules() {
        assert_eq!(
            links("see https://x.dev/a. and (https://y.dev/b)"),
            [
                pair("https://x.dev/a", "https://x.dev/a"),
                pair("https://y.dev/b", "https://y.dev/b")
            ]
        );
        assert_eq!(
            links("https://en.wikipedia.org/wiki/Foo_(bar) more"),
            [pair(
                "https://en.wikipedia.org/wiki/Foo_(bar)",
                "https://en.wikipedia.org/wiki/Foo_(bar)"
            )]
        );
        assert_eq!(
            links("Visit www.x.com."),
            [pair("www.x.com", "http://www.x.com")]
        );
        assert!(links("awww.x.com").is_empty());
        assert_eq!(
            links("(www.x.com/p?q=1&r=2)"),
            [pair("www.x.com/p?q=1&r=2", "http://www.x.com/p?q=1&r=2")]
        );
        assert_eq!(
            links("see https://x.dev/?a=1&amp;"),
            [pair("https://x.dev/?a=1", "https://x.dev/?a=1")]
        );
        assert_eq!(
            links("HTTPS://X.DEV/Path"),
            [pair("HTTPS://X.DEV/Path", "HTTPS://X.DEV/Path")]
        );
        assert_eq!(
            links("foo!bar@x.dev and mailto:me@y.dev"),
            [
                pair("bar@x.dev", "mailto:bar@x.dev"),
                pair("mailto:me@y.dev", "mailto:me@y.dev")
            ]
        );
        assert!(links("me@x.dev- user@host 日本 https://").is_empty());
        assert_eq!(links("a.b@c.d.e!"), [pair("a.b@c.d.e", "mailto:a.b@c.d.e")]);
        // Multi-byte text around a link keeps the byte ranges on char boundaries.
        assert_eq!(
            links("日本 https://x.dev/日本。 end"),
            [pair("https://x.dev/日本。", "https://x.dev/日本。")]
        );
    }

    #[test]
    fn code_span_urls() {
        assert_eq!(
            code_span_url("src/a.ts:5", "/w", None).as_deref(),
            Some("file:///w/src/a.ts#L5")
        );
        assert_eq!(
            code_span_url("https://x.dev", "/w", None).as_deref(),
            Some("https://x.dev/")
        );
        assert_eq!(code_span_url("let x = 1", "/w", None), None);
    }

    #[test]
    fn multibyte_text_keeps_autolink_offsets_and_mixed_case_protocols() {
        assert_eq!(
            links("🦀猫HTTP://x.dev 日本語FtP://x.dev 🦀a@b.dev"),
            [
                pair("HTTP://x.dev", "HTTP://x.dev"),
                pair("FtP://x.dev", "FtP://x.dev"),
                pair("a@b.dev", "mailto:a@b.dev"),
            ]
        );
    }

    #[test]
    fn pathological_50kb_email_and_paren_url_finish_under_50ms() {
        let mut at_input = String::with_capacity(50_010);
        at_input.push_str("u@a");
        at_input.extend(std::iter::repeat_n('-', 50_000));
        let start = std::time::Instant::now();
        assert!(find_autolinks(&at_input).is_empty());
        assert!(
            start.elapsed() < std::time::Duration::from_millis(50),
            "50KB @ input took {:?}",
            start.elapsed()
        );

        let mut paren_input = String::with_capacity(50_030);
        paren_input.extend(std::iter::repeat_n('(', 25_000));
        paren_input.push_str("http://example.com/");
        paren_input.extend(std::iter::repeat_n('(', 25_000));
        let start = std::time::Instant::now();
        let found = find_autolinks(&paren_input);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].href, "http://example.com/");
        assert!(
            start.elapsed() < std::time::Duration::from_millis(50),
            "50KB ( input took {:?}",
            start.elapsed()
        );
    }
}
