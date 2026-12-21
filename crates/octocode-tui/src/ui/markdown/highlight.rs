//! Code highlighting with syntect (pure-Rust `fancy-regex` backend), mapped to the `syntax*` theme tokens.
//!
//! The syntax set loads once (`warm` starts it on a background thread; a first highlight that arrives earlier loads it
//! itself). Scopes map to the TypeScript hljs theme: comment, keyword, function, variable,
//! string, number, type, operator, punctuation, diff additions and removals. Text with no mapped scope keeps the
//! terminal colour. Languages are resolved like `resolveLanguage` (first word of the info string, aliases); unknown
//! languages, oversized code (over 2000 lines, 256 KiB or a 4 KiB line) and parser failures draw in `mdCodeBlock`.
//! A block with no language is coloured only when its shape settles it (one JSON document, a unified diff). Results
//! are cached per (language, code) as theme-independent token runs.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, OnceLock};

use ratatui::text::{Line, Span};
use syntect::parsing::{ParseState, Scope, ScopeStack, SyntaxReference, SyntaxSet};

use crate::theme::{Theme, Token};
use crate::ui::component::Ctx;

const MAX_LINES: usize = 2000;
const MAX_BYTES: usize = 256 * 1024;
const MAX_LINE_BYTES: usize = 4096;
/// `HighlightCache` defaults.
const CACHE_ENTRIES: usize = 2048;
const CACHE_CHARS: usize = 8 * 1024 * 1024;

fn syntaxes() -> &'static SyntaxSet {
    static SET: OnceLock<SyntaxSet> = OnceLock::new();
    SET.get_or_init(SyntaxSet::load_defaults_newlines)
}

/// Loads the syntax set on a background thread so the first code block does not pay for it.
pub fn warm() {
    let _ = std::thread::Builder::new()
        .name("octocode-syntax-warm".into())
        .spawn(|| {
            let _ = syntaxes();
        });
}

/// Fence names models write that the grammars do not register, mapped to the language that fits.
fn alias(name: &str) -> &str {
    match name {
        "console" | "shell" | "shellsession" | "zsh" | "sh" => "bash",
        "yml" => "yaml",
        "jsonc" | "json5" | "jsonl" | "ndjson" => "json",
        "vue" | "svelte" | "astro" | "html" | "svg" => "xml",
        "hcl" | "tf" | "terraform" | "conf" | "env" | "dotenv" => "ini",
        "mdx" | "md" => "markdown",
        "patch" => "diff",
        "jsx" | "js" | "mjs" | "cjs" => "javascript",
        "tsx" | "ts" | "mts" | "cts" => "typescript",
        "docker" => "dockerfile",
        "make" => "makefile",
        "py" => "python",
        "rs" => "rust",
        "rb" => "ruby",
        "c++" | "cc" => "cpp",
        "c#" | "cs" => "csharp",
        "kt" => "kotlin",
        other => other,
    }
}

/// The grammar tokens to try for a canonical language name, in order.
fn grammar_tokens(language: &str) -> &'static [&'static str] {
    match language {
        "bash" => &["sh", "bash"],
        "yaml" => &["yaml"],
        "json" => &["json"],
        "xml" => &["html", "xml"],
        "markdown" => &["md"],
        "diff" => &["diff"],
        "javascript" => &["js"],
        "typescript" => &["js"],
        "python" => &["py"],
        "rust" => &["rs"],
        "ruby" => &["rb"],
        "cpp" => &["cpp"],
        "csharp" => &["cs"],
        "c" => &["c"],
        "go" => &["go"],
        "java" => &["java"],
        "kotlin" => &["java"],
        "php" => &["php"],
        "sql" => &["sql"],
        "css" => &["css"],
        "makefile" => &["make"],
        "perl" => &["pl"],
        "lua" => &["lua"],
        "scala" => &["scala"],
        "groovy" => &["groovy"],
        "ini" => &["ini"],
        "dockerfile" => &["Dockerfile"],
        _ => &[],
    }
}

/// The canonical language for a fence info string (`ts title=x` gives `typescript`); `None` when no grammar fits.
pub fn resolve_language(name: &str) -> Option<String> {
    let first = name
        .trim()
        .split(|ch: char| ch.is_whitespace() || ch == '{' || ch == ',')
        .next()?
        .to_ascii_lowercase();
    if first.is_empty() {
        return None;
    }
    let canonical = alias(&first).to_string();
    find_syntax(&canonical).map(|_| canonical)
}

fn find_syntax(language: &str) -> Option<&'static SyntaxReference> {
    let set = syntaxes();
    for token in grammar_tokens(language) {
        if let Some(syntax) = set.find_syntax_by_token(token) {
            return Some(syntax);
        }
    }
    set.find_syntax_by_token(language)
        .filter(|syntax| syntax.name != "Plain Text")
}

/// The language of a block that names none, when its shape settles it: one JSON document, or a unified diff.
pub fn guess_language(code: &str) -> Option<&'static str> {
    if !is_highlightable(code) {
        return None;
    }
    let trimmed = code.trim();
    if (trimmed.starts_with('{') || trimmed.starts_with('['))
        && serde_json::from_str::<serde_json::Value>(trimmed).is_ok()
    {
        return Some("json");
    }
    is_unified_diff(code).then_some("diff")
}

fn is_unified_diff(code: &str) -> bool {
    let lines: Vec<&str> = code.lines().collect();
    lines.iter().enumerate().any(|(index, line)| {
        hunk_head(line)
            || diff_git_head(line)
            || (line.starts_with("--- ")
                && line.len() > 4
                && lines
                    .get(index + 1)
                    .is_some_and(|next| next.starts_with("+++ ") && next.len() > 4))
    })
}

fn hunk_head(line: &str) -> bool {
    let Some(rest) = line.strip_prefix("@@ -") else {
        return false;
    };
    let mut parts = rest.splitn(2, " +");
    let old = parts.next().unwrap_or("");
    let Some(new) = parts.next() else {
        return false;
    };
    let range = |text: &str| {
        let mut pieces = text.split(',');
        pieces
            .next()
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            && pieces
                .next()
                .is_none_or(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    };
    let (new_range, tail) = new.split_once(' ').unwrap_or((new, ""));
    range(old) && range(new_range) && tail.starts_with("@@")
}

fn diff_git_head(line: &str) -> bool {
    line.strip_prefix("diff --git ")
        .is_some_and(|rest| rest.split_whitespace().count() >= 2)
}

/// Whether `code` is small enough to highlight.
pub fn is_highlightable(code: &str) -> bool {
    code.len() <= MAX_BYTES
        && code.split('\n').count() <= MAX_LINES
        && code.split('\n').all(|line| line.len() <= MAX_LINE_BYTES)
}

type Run = (Option<Token>, String);
type Lines = Vec<Vec<Run>>;

struct Rules(Vec<(Scope, Option<Token>)>);

fn rules() -> &'static Rules {
    static RULES: OnceLock<Rules> = OnceLock::new();
    RULES.get_or_init(|| {
        let table: &[(&str, Token)] = &[
            ("markup.inserted", Token::ToolDiffAdded),
            ("markup.deleted", Token::ToolDiffRemoved),
            ("meta.diff", Token::Muted),
            ("markup.changed", Token::Muted),
            ("markup.heading", Token::SyntaxFunction),
            ("markup.raw", Token::SyntaxString),
            ("constant.numeric", Token::SyntaxNumber),
            ("constant", Token::SyntaxNumber),
            ("keyword.operator", Token::SyntaxOperator),
            ("keyword", Token::SyntaxKeyword),
            ("storage.type.primitive", Token::SyntaxType),
            ("storage.modifier", Token::SyntaxKeyword),
            ("storage.type", Token::SyntaxKeyword),
            ("storage", Token::SyntaxKeyword),
            ("entity.name.function", Token::SyntaxFunction),
            ("entity.name.section", Token::SyntaxFunction),
            ("entity.name.tag", Token::SyntaxPunctuation),
            ("entity.name", Token::SyntaxType),
            ("entity.other.inherited-class", Token::SyntaxType),
            ("entity.other.attribute-name", Token::SyntaxVariable),
            ("support.function", Token::SyntaxFunction),
            ("support.type", Token::SyntaxType),
            ("support.class", Token::SyntaxType),
            ("support.constant", Token::SyntaxNumber),
            ("support", Token::SyntaxType),
            ("variable.function", Token::SyntaxFunction),
            ("variable", Token::SyntaxVariable),
            ("punctuation", Token::SyntaxPunctuation),
        ];
        Rules(
            table
                .iter()
                .filter_map(|(name, token)| {
                    Scope::new(name).ok().map(|scope| (scope, Some(*token)))
                })
                .collect(),
        )
    })
}

fn token_for(stack: &[Scope]) -> Option<Token> {
    static COMMENT: OnceLock<Option<Scope>> = OnceLock::new();
    static STRING: OnceLock<Option<Scope>> = OnceLock::new();
    let comment = COMMENT.get_or_init(|| Scope::new("comment").ok());
    let string = STRING.get_or_init(|| Scope::new("string").ok());
    if let Some(comment) = comment
        && stack.iter().any(|scope| comment.is_prefix_of(*scope))
    {
        return Some(Token::SyntaxComment);
    }
    if let Some(string) = string
        && stack.iter().any(|scope| string.is_prefix_of(*scope))
    {
        return Some(Token::SyntaxString);
    }
    for scope in stack.iter().rev() {
        for (rule, token) in &rules().0 {
            if rule.is_prefix_of(*scope) {
                return *token;
            }
        }
    }
    None
}

/// The runs of one source line, advancing the parser and scope stack past it.
fn tokenize_line(
    set: &SyntaxSet,
    state: &mut ParseState,
    stack: &mut ScopeStack,
    line: &str,
) -> Option<Vec<Run>> {
    let with_newline = format!("{line}\n");
    let ops = state.parse_line(&with_newline, set).ok()?;
    let mut runs: Vec<Run> = Vec::new();
    let mut previous = 0usize;
    let push = |token: Option<Token>, text: &str, runs: &mut Vec<Run>| {
        let text = text.trim_end_matches('\n');
        if text.is_empty() {
            return;
        }
        match runs.last_mut() {
            Some((last, existing)) if *last == token => existing.push_str(text),
            _ => runs.push((token, text.to_string())),
        }
    };
    for (position, op) in ops {
        if position > previous {
            push(
                token_for(stack.as_slice()),
                &with_newline[previous..position],
                &mut runs,
            );
        }
        stack.apply(&op).ok()?;
        previous = position;
    }
    if previous < with_newline.len() {
        push(
            token_for(stack.as_slice()),
            &with_newline[previous..],
            &mut runs,
        );
    }
    Some(runs)
}

/// The parser as a growing code block left it after its complete lines: `prefix` is the code up to and including the
/// last of them, `lines` their runs.
#[derive(Clone)]
struct Checkpoint {
    language: String,
    prefix: String,
    state: ParseState,
    stack: ScopeStack,
    lines: Lines,
}

impl Checkpoint {
    fn start(language: &str, syntax: &SyntaxReference) -> Self {
        Self {
            language: language.to_string(),
            prefix: String::new(),
            state: ParseState::new(syntax),
            stack: ScopeStack::new(),
            lines: Vec::new(),
        }
    }

    /// Takes in the complete lines of `code` past the prefix and returns the runs of all its lines. `None` when the
    /// parser fails.
    fn advance(&mut self, code: &str) -> Option<Lines> {
        let set = syntaxes();
        let mut rest = &code[self.prefix.len()..];
        while let Some(end) = rest.find('\n') {
            let runs = tokenize_line(set, &mut self.state, &mut self.stack, &rest[..end])?;
            self.lines.push(runs);
            self.prefix.push_str(&rest[..=end]);
            rest = &rest[end + 1..];
        }
        // The partial last line is read on a copy: the next delta may extend it.
        let (mut state, mut stack) = (self.state.clone(), self.stack.clone());
        let mut out = self.lines.clone();
        out.push(tokenize_line(set, &mut state, &mut stack, rest)?);
        Some(out)
    }
}

/// Maximum concurrent streaming code blocks kept in the incremental highlight checkpoint ring.
const MAX_CHECKPOINTS: usize = 4;

/// Checkpoints of the most recently growing code blocks: concurrent streaming blocks (e.g. an assistant code fence
/// alongside a streaming tool block) each advance by only their new lines instead of evicting one another.
fn checkpoint() -> &'static Mutex<Vec<Checkpoint>> {
    static SLOTS: OnceLock<Mutex<Vec<Checkpoint>>> = OnceLock::new();
    SLOTS.get_or_init(|| Mutex::new(Vec::new()))
}

/// The runs of `code`, and whether they continued a checkpoint (a growing block, not worth a cache entry).
fn tokenize_growing(code: &str, language: &str, syntax: &SyntaxReference) -> Option<(Lines, bool)> {
    let mut guard = checkpoint().lock().ok()?;
    continue_from(&mut guard, code, language, syntax)
}

fn continue_from(
    slots: &mut Vec<Checkpoint>,
    code: &str,
    language: &str,
    syntax: &SyntaxReference,
) -> Option<(Lines, bool)> {
    // Pick the matching slot with the longest prefix so multiple concurrent blocks do not thrash each other.
    let best = slots
        .iter()
        .enumerate()
        .filter(|(_, held)| held.language == language && code.starts_with(&held.prefix))
        .max_by_key(|(_, held)| held.prefix.len())
        .map(|(index, _)| index);
    let held = best.map(|index| slots.remove(index));
    let continued = held.as_ref().is_some_and(|held| !held.prefix.is_empty());
    let mut base = held.unwrap_or_else(|| Checkpoint::start(language, syntax));
    // A failed parse leaves no checkpoint behind.
    let lines = base.advance(code)?;
    slots.push(base);
    if slots.len() > MAX_CHECKPOINTS {
        slots.remove(0);
    }
    Some((lines, continued))
}

/// Recent token runs, least recently used evicted first, bounded by entry count and by size (key plus runs plus a
/// per-line allowance, as `HighlightCache` counts it). Each entry keeps the size it was charged, so eviction returns
/// exactly what insertion took.
struct Cache {
    entries: HashMap<Key, Entry>,
    /// Keys by last use, oldest first.
    order: BTreeMap<u64, Key>,
    clock: u64,
    chars: usize,
    max_entries: usize,
    max_chars: usize,
}

/// A cached block: a 64-bit hash of its language and code, and the bytes the key stands for (language, separator and
/// code), so a lookup copies nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct Key {
    hash: u64,
    charge: usize,
}

impl Key {
    fn of(language: &str, code: &str) -> Self {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        language.hash(&mut hasher);
        code.hash(&mut hasher);
        Self {
            hash: hasher.finish(),
            charge: language.len() + 1 + code.len(),
        }
    }
}

struct Entry {
    language: Box<str>,
    code: Box<str>,
    lines: Arc<Lines>,
    size: usize,
    used: u64,
}

impl Cache {
    fn new(max_entries: usize, max_chars: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: BTreeMap::new(),
            clock: 0,
            chars: 0,
            max_entries,
            max_chars,
        }
    }

    fn tick(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    fn get(&mut self, key: &Key, language: &str, code: &str) -> Option<Arc<Lines>> {
        let matches = self.entries.get(key).is_some_and(|entry| {
            entry.language.as_ref() == language && entry.code.as_ref() == code
        });
        if !matches {
            return None;
        }
        let now = self.tick();
        let entry = self.entries.get_mut(key)?;
        let previous = std::mem::replace(&mut entry.used, now);
        let lines = entry.lines.clone();
        if let Some(moved) = self.order.remove(&previous) {
            self.order.insert(now, moved);
        }
        Some(lines)
    }

    fn insert(&mut self, key: Key, language: &str, code: &str, lines: Arc<Lines>) {
        if let Some(previous) = self.entries.remove(&key) {
            self.chars = self.chars.saturating_sub(previous.size);
            self.order.remove(&previous.used);
        }
        let size = key.charge
            + lines
                .iter()
                .map(|runs| runs.iter().map(|(_, text)| text.len()).sum::<usize>() + 8)
                .sum::<usize>();
        if size > self.max_chars {
            return;
        }
        let used = self.tick();
        self.chars += size;
        self.order.insert(used, key);
        self.entries.insert(
            key,
            Entry {
                language: language.into(),
                code: code.into(),
                lines,
                size,
                used,
            },
        );
        while self.entries.len() > self.max_entries || self.chars > self.max_chars {
            let Some((_, oldest)) = self.order.pop_first() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.chars = self.chars.saturating_sub(removed.size);
            }
        }
    }
}

fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Cache::new(CACHE_ENTRIES, CACHE_CHARS)))
}

fn cached(language: &str, code: &str) -> Option<Arc<Lines>> {
    let key = Key::of(language, code);
    if let Ok(mut guard) = cache().lock()
        && let Some(hit) = guard.get(&key, language, code)
    {
        return Some(hit);
    }
    let syntax = find_syntax(language)?;
    let (lines, continued) = tokenize_growing(code, language, syntax)?;
    let lines = Arc::new(lines);
    // Each step of a growing block would add its own copy of the block to the cache.
    if !continued && let Ok(mut guard) = cache().lock() {
        guard.insert(key, language, code, lines.clone());
    }
    Some(lines)
}

/// `code` as styled lines (one per source line, no wrapping).
pub fn highlight_lines(code: &str, language: &str, theme: &Theme) -> Vec<Line<'static>> {
    let plain = theme.style(Token::MdCodeBlock);
    if is_highlightable(code)
        && let Some(resolved) = resolve_language(language).or_else(|| {
            language
                .trim()
                .is_empty()
                .then(|| guess_language(code).map(str::to_string))
                .flatten()
        })
        && let Some(lines) = cached(&resolved, code)
    {
        return lines
            .iter()
            .map(|runs| {
                Line::from(
                    runs.iter()
                        .map(|(token, text)| {
                            let style = token.map_or(plain, |token| theme.style(token));
                            Span::styled(text.clone(), style)
                        })
                        .collect::<Vec<_>>(),
                )
            })
            .collect();
    }
    code.split('\n')
        .map(|line| Line::from(Span::styled(line.to_string(), plain)))
        .collect()
}

/// `code` as styled lines in the context's theme.
pub fn highlight(code: &str, language: &str, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
    highlight_lines(code, language, ctx.theme)
}

/// Stateful line-by-line highlighter advancing one `ParseState` and `ScopeStack` across context and changed diff lines.
#[derive(Clone)]
pub struct LineHighlighter {
    state: ParseState,
    stack: ScopeStack,
}

impl LineHighlighter {
    pub fn new(language: &str) -> Option<Self> {
        let resolved = resolve_language(language)?;
        let syntax = find_syntax(&resolved)?;
        Some(Self {
            state: ParseState::new(syntax),
            stack: ScopeStack::new(),
        })
    }

    pub fn highlight_line(&mut self, line: &str, theme: &Theme) -> Option<Vec<Span<'static>>> {
        if line.len() > MAX_LINE_BYTES {
            return None;
        }
        let runs = tokenize_line(syntaxes(), &mut self.state, &mut self.stack, line)?;
        let plain = theme.style(Token::MdCodeBlock);
        Some(
            runs.into_iter()
                .map(|(token, text)| {
                    let style = token.map_or(plain, |token| theme.style(token));
                    Span::styled(text, style)
                })
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::ColorMode;

    fn theme() -> Theme {
        Theme::octocode_dark(ColorMode::TrueColor)
    }

    fn text(line: &Line<'_>) -> String {
        line.spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect()
    }

    #[test]
    fn resolves_languages_like_the_host() {
        assert_eq!(resolve_language("rs").as_deref(), Some("rust"));
        assert_eq!(
            resolve_language("ts title=x").as_deref(),
            Some("typescript")
        );
        assert_eq!(resolve_language("PY").as_deref(), Some("python"));
        assert_eq!(resolve_language("{1,3}"), None);
        assert_eq!(resolve_language("nosuchlang"), None);
        assert_eq!(resolve_language(""), None);
    }

    #[test]
    fn colours_keywords_strings_and_comments_by_token() {
        let theme = theme();
        let lines = highlight_lines("fn main() { let s = \"hi\"; } // done", "rust", &theme);
        assert_eq!(lines.len(), 1);
        assert_eq!(text(&lines[0]), "fn main() { let s = \"hi\"; } // done");
        let style_of = |needle: &str| {
            lines[0]
                .spans
                .iter()
                .find(|span| span.content.contains(needle))
                .map(|span| span.style)
        };
        assert_eq!(style_of("fn"), Some(theme.style(Token::SyntaxKeyword)));
        assert_eq!(style_of("\"hi\""), Some(theme.style(Token::SyntaxString)));
        assert_eq!(style_of("// done"), Some(theme.style(Token::SyntaxComment)));
    }

    #[test]
    fn unknown_language_uses_the_code_block_colour() {
        let theme = theme();
        let lines = highlight_lines("a b\nc", "nosuchlang", &theme);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].spans[0].style, theme.style(Token::MdCodeBlock));
    }

    #[test]
    fn untagged_json_and_diffs_are_recognised() {
        assert_eq!(guess_language("{\"a\": [1, 2]}"), Some("json"));
        assert_eq!(guess_language("@@ -1,2 +1,3 @@\n a"), Some("diff"));
        assert_eq!(guess_language("--- a/x\n+++ b/x\n"), Some("diff"));
        assert_eq!(guess_language("- item\n- other"), None);
        assert_eq!(guess_language("just words"), None);
        let theme = theme();
        let diff = highlight_lines("@@ -1 +1 @@\n-old\n+new", "", &theme);
        assert_eq!(diff.len(), 3);
        assert!(
            diff[2]
                .spans
                .iter()
                .any(|span| span.style == theme.style(Token::ToolDiffAdded))
        );
        assert!(
            diff[1]
                .spans
                .iter()
                .any(|span| span.style == theme.style(Token::ToolDiffRemoved))
        );
    }

    #[test]
    fn oversized_blocks_are_not_highlighted() {
        let long = "x".repeat(MAX_LINE_BYTES + 1);
        assert!(!is_highlightable(&long));
        assert!(!is_highlightable(&"a\n".repeat(MAX_LINES + 1)));
        assert!(is_highlightable("small\ncode"));
        let theme = theme();
        let lines = highlight_lines(&long, "rust", &theme);
        assert_eq!(lines[0].spans[0].style, theme.style(Token::MdCodeBlock));
    }

    fn runs(text: &str) -> Arc<Lines> {
        Arc::new(
            text.split('\n')
                .map(|line| vec![(Some(Token::SyntaxKeyword), line.to_string())])
                .collect(),
        )
    }

    #[test]
    fn the_cache_evicts_the_least_recently_used_and_keeps_an_exact_size() {
        let key = |code: &str| Key::of("rust", code);
        let mut cache = Cache::new(2, 1_000_000);
        cache.insert(key("a"), "rust", "a", runs("1"));
        cache.insert(key("b"), "rust", "b", runs("2"));
        assert!(cache.get(&key("a"), "rust", "a").is_some());
        cache.insert(key("c"), "rust", "c", runs("3"));
        assert!(
            cache.get(&key("b"), "rust", "b").is_none(),
            "b was the least recently used"
        );
        assert!(cache.get(&key("a"), "rust", "a").is_some());
        assert!(cache.get(&key("c"), "rust", "c").is_some());
        assert_ne!(Key::of("rust", "a"), Key::of("python", "a"));

        // A colliding 64-bit hash + charge never returns another block's source tokens.
        let colliding = Key {
            hash: 0xdead_beef,
            charge: 10,
        };
        cache.insert(colliding, "rust", "let a", runs("let a"));
        assert!(cache.get(&colliding, "rust", "let b").is_none());
        assert!(cache.get(&colliding, "ruby", "let a").is_none());
        assert_eq!(cache.get(&colliding, "rust", "let a"), Some(runs("let a")));

        // Thousands of multi-line blocks through a small cache: the charged size always equals the live entries, so
        // the cache never drifts into evicting everything.
        let mut small = Cache::new(8, 400);
        for index in 0..5000 {
            let code = format!("k{index}");
            small.insert(key(&code), "rust", &code, runs(&"line\n".repeat(index % 9)));
            let live: usize = small.entries.values().map(|entry| entry.size).sum();
            assert_eq!(small.chars, live);
            assert!(small.chars <= 400 && small.entries.len() <= 8);
            assert_eq!(small.order.len(), small.entries.len());
        }
        assert!(
            small.get(&key("k4999"), "rust", "k4999").is_some(),
            "the newest block is still cached"
        );
        // A block larger than the whole budget is not cached.
        let huge = "x".repeat(500);
        small.insert(key(&huge), "rust", &huge, runs(&huge));
        assert!(small.get(&key(&huge), "rust", &huge).is_none());
    }

    #[test]
    fn a_second_call_hits_the_cache_and_matches() {
        let theme = theme();
        let first = highlight_lines("let x = 1;", "javascript", &theme);
        let second = highlight_lines("let x = 1;", "javascript", &theme);
        assert_eq!(first, second);
    }

    fn line_texts(lines: &[Line<'_>]) -> Vec<String> {
        lines.iter().map(text).collect()
    }

    /// Runs of every line of `code` parsed from its first line, the reference a checkpoint must equal.
    fn fresh(code: &str, language: &str) -> Lines {
        let syntax = find_syntax(language).expect("syntax");
        Checkpoint::start(language, syntax)
            .advance(code)
            .expect("parse")
    }

    #[test]
    fn a_growing_block_continues_from_its_checkpoint_and_equals_a_fresh_parse() {
        let source = "fn main() {\n    let s = \"multi\n    line\";\n    /* open\n comment */\n    let x = 1;\n}\n";
        let mut grown = String::new();
        for ch in source.chars() {
            grown.push(ch);
            let lines = cached("rust", &grown).expect("highlighted");
            assert_eq!(*lines, fresh(&grown, "rust"), "after {grown:?}");
        }
    }

    #[test]
    fn growing_steps_continue_the_checkpoint_and_a_different_block_restarts_it() {
        let syntax = find_syntax("python").expect("syntax");
        let mut slots = Vec::new();
        let mut code = String::from("# start\n");
        let (_, first) = continue_from(&mut slots, &code, "python", syntax).expect("first");
        assert!(!first, "nothing to continue yet");
        for i in 0..40 {
            code.push_str(&format!("x_{i} = {i}\n"));
            let (lines, continued) =
                continue_from(&mut slots, &code, "python", syntax).expect("step");
            assert!(continued, "step {i}");
            assert_eq!(lines, fresh(&code, "python"));
        }
        let (_, other) = continue_from(&mut slots, "y = 1\n", "python", syntax).expect("other");
        assert!(
            !other,
            "a block that does not extend the prefix starts over"
        );
    }

    #[test]
    fn two_interleaved_growing_blocks_both_continue_their_checkpoints() {
        let py = find_syntax("python").expect("python");
        let rs = find_syntax("rust").expect("rust");
        let mut slots = Vec::new();
        let mut a = String::from("# block a\n");
        let mut b = String::from("// block b\n");
        assert!(!continue_from(&mut slots, &a, "python", py).expect("a0").1);
        assert!(!continue_from(&mut slots, &b, "rust", rs).expect("b0").1);
        for i in 0..10 {
            a.push_str(&format!("a_{i} = {i}\n"));
            b.push_str(&format!("let b_{i} = {i};\n"));
            let (lines_a, cont_a) = continue_from(&mut slots, &a, "python", py).expect("a step");
            let (lines_b, cont_b) = continue_from(&mut slots, &b, "rust", rs).expect("b step");
            assert!(cont_a, "python block step {i} should hit checkpoint");
            assert!(cont_b, "rust block step {i} should hit checkpoint");
            assert_eq!(lines_a, fresh(&a, "python"));
            assert_eq!(lines_b, fresh(&b, "rust"));
        }
    }

    #[test]
    fn a_block_that_does_not_extend_the_checkpoint_parses_afresh() {
        cached("rust", "let a = 1;\nlet b = 2;\n").expect("first");
        let other = "// other\nlet c = 3;";
        let lines = cached("rust", other).expect("second");
        assert_eq!(*lines, fresh(other, "rust"));
        let theme = theme();
        assert_eq!(
            line_texts(&highlight_lines(other, "rust", &theme)),
            vec!["// other", "let c = 3;"]
        );
    }

    #[test]
    fn unmapped_syntax_scopes_use_md_code_block_style() {
        let theme = theme();
        let lines = highlight_lines("   plain_ident   ", "rust", &theme);
        assert_eq!(lines.len(), 1);
        assert!(
            lines[0].spans.iter().all(
                |span| span.style == theme.style(Token::MdCodeBlock) || span.style.fg.is_some()
            ),
            "unmapped scopes must inherit Token::MdCodeBlock: {:?}",
            lines[0].spans
        );
        assert!(
            lines[0]
                .spans
                .iter()
                .any(|span| span.style == theme.style(Token::MdCodeBlock)),
            "whitespace/unmapped tokens should use Token::MdCodeBlock: {:?}",
            lines[0].spans
        );
    }
}
