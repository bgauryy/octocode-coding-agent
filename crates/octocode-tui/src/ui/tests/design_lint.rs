//! The design-system ratchet: counts literal colours, modifiers, glyphs and spacing constants in `src/ui` outside
//! their owners. The ceilings only go down; when a count drops, lower its ceiling in the same change.

use std::fs;
use std::path::{Path, PathBuf};

/// Files that own raw glyphs, colours or modifiers by design (art, canvases, protocol-mirroring tables).
const GLYPH_OWNERS: &[&str] = &[
    "banner.rs",
    "mermaid/",
    "rich/chart.rs",
    "rich/gauge.rs",
    "rich/canvas.rs",
    "rich/image.rs",
    "accessibility.rs",
    "markdown/ast.rs",
];
const COLOR_OWNERS: &[&str] = &[];
/// Test-only submodules mounted via `#[cfg(test)] mod …;` from a parent file.
const TEST_ONLY_MODULES: &[&str] = &["cells/inventory.rs", "cells/probes.rs"];
/// Text modifiers are chosen by `Emphasis`; the SGR decoder and the cell reader name them because they mirror the
/// terminal wire. `src/theme*` is the token layer. Every other production file under `src/` is scanned.
const MODIFIER_OWNERS: &[&str] = &[
    "ui/design.rs",
    "text/ansi.rs",
    "terminal/inline.rs",
    "theme",
];

/// Non-ASCII string or char literals outside `GLYPH_OWNERS`.
const MAX_GLYPH_LITERALS: usize = 0;
/// `Color::` uses outside `COLOR_OWNERS`.
const MAX_COLOR_LITERALS: usize = 0;
/// `Modifier::` uses outside `MODIFIER_OWNERS`.
const MAX_MODIFIER_USES: usize = 0;
/// `const *GAP|PAD|INDENT` declarations outside `design.rs`.
const MAX_PRIVATE_SPACING: usize = 0;

fn sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            if path.file_name().is_some_and(|n| n != "tests") {
                sources(&path, out);
            }
        } else if path.extension().is_some_and(|e| e == "rs") {
            let name = path.file_name().unwrap().to_string_lossy();
            if !(name == "tests.rs" || name.ends_with("_tests.rs") || name == "fixtures.rs") {
                out.push(path);
            }
        }
    }
}

/// Strips `//` line comments and nested `/* ... */` block comments while preserving string literals, raw strings
/// (`r#*"..."#*`), and char literals verbatim. Newlines inside block comments are preserved so line numbers match.
fn strip_comments(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    let mut block_depth = 0usize;
    while i < bytes.len() {
        if block_depth > 0 {
            if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                block_depth += 1;
                i += 2;
            } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                block_depth -= 1;
                i += 2;
            } else {
                if bytes[i] == b'\n' {
                    out.push('\n');
                }
                i += 1;
            }
            continue;
        }
        // Line comment `// ... \n`
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment `/* ... */`
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            block_depth = 1;
            i += 2;
            continue;
        }
        // Raw string literal `r#*"..."#*` or `br#*"..."#*`
        if bytes[i] == b'r'
            && (i == 0
                || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_')
                || (bytes[i - 1] == b'b'
                    && (i == 1 || !(bytes[i - 2].is_ascii_alphanumeric() || bytes[i - 2] == b'_'))))
        {
            let mut j = i + 1;
            let mut hashes = 0usize;
            while j < bytes.len() && bytes[j] == b'#' {
                hashes += 1;
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'"' {
                out.push_str(&text[i..=j]);
                i = j + 1;
                while i < bytes.len() {
                    if bytes[i] == b'"'
                        && i + 1 + hashes <= bytes.len()
                        && bytes[i + 1..i + 1 + hashes].iter().all(|&b| b == b'#')
                    {
                        out.push_str(&text[i..i + 1 + hashes]);
                        i += 1 + hashes;
                        break;
                    }
                    let ch = text[i..].chars().next().unwrap();
                    out.push(ch);
                    i += ch.len_utf8();
                }
                continue;
            }
        }
        // Normal string literal `"..."`
        if bytes[i] == b'"' {
            out.push('"');
            i += 1;
            while i < bytes.len() {
                let ch = text[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
                if ch == '\\' && i < bytes.len() {
                    let esc = text[i..].chars().next().unwrap();
                    out.push(esc);
                    i += esc.len_utf8();
                } else if ch == '"' {
                    break;
                }
            }
            continue;
        }
        // Char literal `'...'` (skip lifetimes like `'a` or `'static`)
        if bytes[i] == b'\'' {
            let rest = &text[i..];
            if let Some(len) = char_literal_byte_len(rest) {
                out.push_str(&rest[..len]);
                i += len;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Byte length of a Rust char literal starting at `s` (`'x'`, `'\n'`, `'\x7f'`, `'\u{21b3}'`), or `None` for a lifetime.
fn char_literal_byte_len(s: &str) -> Option<usize> {
    let mut chars = s.char_indices();
    let (_, first) = chars.next()?;
    if first != '\'' {
        return None;
    }
    let (_, next) = chars.next()?;
    if next == '\\' {
        let (_, esc) = chars.next()?;
        if esc == 'u' {
            let (_, open) = chars.next()?;
            if open != '{' {
                return None;
            }
            for (_, ch) in chars.by_ref() {
                if ch == '}' {
                    let (end_idx, close) = chars.next()?;
                    return (close == '\'').then_some(end_idx + 1);
                }
                if !ch.is_ascii_hexdigit() && ch != '_' {
                    return None;
                }
            }
            None
        } else if esc == 'x' {
            let _ = chars.next()?;
            let _ = chars.next()?;
            let (end_idx, close) = chars.next()?;
            (close == '\'').then_some(end_idx + 1)
        } else {
            let (end_idx, close) = chars.next()?;
            (close == '\'').then_some(end_idx + 1)
        }
    } else if next != '\'' && next != '\n' && next != '\r' {
        let (end_idx, close) = chars.next()?;
        (close == '\'').then_some(end_idx + 1)
    } else {
        None
    }
}

/// The production text of a file: `#[cfg(test)]` items and `//` / `/* */` comments removed.
fn production(text: &str) -> String {
    let mut without_tests = String::new();
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("#[cfg(test)]") {
            let mut depth = 0i32;
            let mut opened = false;
            for next in lines.by_ref() {
                for ch in next.chars() {
                    match ch {
                        '{' => {
                            depth += 1;
                            opened = true;
                        }
                        '}' => depth -= 1,
                        _ => {}
                    }
                }
                if (opened && depth <= 0) || (!opened && next.trim_end().ends_with(';')) {
                    break;
                }
            }
            continue;
        }
        without_tests.push_str(line);
        without_tests.push('\n');
    }
    strip_comments(&without_tests)
}

/// Non-rendering Unicode format/separator/variation-selector code points stripped during sanitization, never drawn.
fn is_invisible_format_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{2028}' | '\u{2029}' | '\u{fe0e}' | '\u{fe0f}' | '\u{feff}'
    )
}

/// Whether the interior of a non-raw Rust string or char literal contains any drawn non-ASCII character, either
/// literally or via a `\u{...}` Unicode escape.
fn literal_has_non_ascii(inner: &str, unescape: bool) -> bool {
    let chars: Vec<char> = inner.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if !ch.is_ascii() && !is_invisible_format_char(ch) {
            return true;
        }
        if unescape && ch == '\\' && i + 1 < chars.len() {
            if chars[i + 1] == 'u' && chars.get(i + 2) == Some(&'{') {
                let mut j = i + 3;
                let mut hex = String::new();
                while j < chars.len() && chars[j] != '}' {
                    if chars[j] != '_' {
                        hex.push(chars[j]);
                    }
                    j += 1;
                }
                if j < chars.len()
                    && chars[j] == '}'
                    && let Ok(code) = u32::from_str_radix(&hex, 16)
                    && let Some(decoded) = char::from_u32(code)
                {
                    if !decoded.is_ascii() && !is_invisible_format_char(decoded) {
                        return true;
                    }
                    i = j + 1;
                    continue;
                }
            }
            i += 2;
            continue;
        }
        i += 1;
    }
    false
}

/// Count of string or char literals holding a drawn non-ASCII character (literal or `\u{...}` escape).
fn non_ascii_literals(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        // Raw string literal `r#*"..."#*`
        if bytes[i] == b'r'
            && (i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_'))
        {
            let mut j = i + 1;
            let mut hashes = 0usize;
            while j < bytes.len() && bytes[j] == b'#' {
                hashes += 1;
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'"' {
                let content_start = j + 1;
                let mut k = content_start;
                while k < bytes.len() {
                    if bytes[k] == b'"'
                        && k + 1 + hashes <= bytes.len()
                        && bytes[k + 1..k + 1 + hashes].iter().all(|&b| b == b'#')
                    {
                        let inner = &text[content_start..k];
                        if literal_has_non_ascii(inner, false) {
                            found.push(text[i..k + 1 + hashes].to_string());
                        }
                        i = k + 1 + hashes;
                        break;
                    }
                    k += text[k..].chars().next().unwrap().len_utf8();
                }
                continue;
            }
        }
        if bytes[i] == b'"' {
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i] != b'"' {
                let ch = text[i..].chars().next().unwrap();
                i += ch.len_utf8();
                if ch == '\\' && i < bytes.len() {
                    i += text[i..].chars().next().unwrap().len_utf8();
                }
            }
            let end = (i + 1).min(bytes.len());
            let inner = &text[start + 1..i.min(bytes.len())];
            if literal_has_non_ascii(inner, true) {
                found.push(text[start..end].to_string());
            }
            i = end;
            continue;
        }
        if bytes[i] == b'\''
            && let Some(len) = char_literal_byte_len(&text[i..])
        {
            let literal = &text[i..i + len];
            let inner = &literal[1..literal.len() - 1];
            if literal_has_non_ascii(inner, true) {
                found.push(literal.to_string());
            }
            i += len;
            continue;
        }
        i += text[i..].chars().next().unwrap().len_utf8();
    }
    found
}

fn owned(rel: &str, owners: &[&str]) -> bool {
    owners
        .iter()
        .any(|owner| rel.ends_with(owner) || rel.contains(owner))
}

struct Tally {
    glyphs: Vec<(String, String)>,
    colors: Vec<String>,
    rgb_outside_theme: Vec<String>,
    color_math_outside_theme: Vec<String>,
    modifiers: Vec<String>,
    spacing: Vec<String>,
}

fn tally() -> Tally {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/ui");
    let mut files = Vec::new();
    sources(&root, &mut files);
    let mut tally = Tally {
        glyphs: vec![],
        colors: vec![],
        rgb_outside_theme: vec![],
        color_math_outside_theme: vec![],
        modifiers: vec![],
        spacing: vec![],
    };
    for path in files {
        let rel = path
            .strip_prefix(&root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        if owned(&rel, TEST_ONLY_MODULES) {
            continue;
        }
        let text = production(&fs::read_to_string(&path).unwrap());
        if !owned(&rel, GLYPH_OWNERS) {
            let text: String = text
                .lines()
                .filter(|line| !line.trim_start().starts_with("const HOST_"))
                .collect::<Vec<_>>()
                .join("\n");
            for literal in non_ascii_literals(&text) {
                tally.glyphs.push((rel.clone(), literal));
            }
        }
        for (n, line) in text.lines().enumerate() {
            // Host protocol text the client only compares against is named `HOST_*`.
            if !owned(&rel, COLOR_OWNERS) && line.contains("Color::") {
                tally.colors.push(format!("{rel}:{}", n + 1));
            }
            let t = line.trim_start();
            if rel != "design.rs"
                && (t.starts_with("const ")
                    || t.starts_with("pub const ")
                    || t.starts_with("pub(super) const ")
                    || t.starts_with("pub(crate) const "))
            {
                let name = t.split(':').next().unwrap_or("");
                let timing = name.ends_with("_MS");
                if !timing
                    && !owned(&rel, &["mermaid/"])
                    && (name.contains("GAP") || name.contains("PAD") || name.contains("INDENT"))
                {
                    tally.spacing.push(format!("{rel}:{}", n + 1));
                }
            }
        }
    }
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut all = Vec::new();
    sources(&src, &mut all);
    for path in all {
        let rel = path
            .strip_prefix(&src)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let prod = production(&fs::read_to_string(&path).unwrap());
        if !owned(&rel, &["theme"]) {
            for (n, line) in prod.lines().enumerate() {
                if line.contains("mix_srgb") || line.contains("mix_oklch") {
                    tally
                        .color_math_outside_theme
                        .push(format!("{rel}:{}", n + 1));
                }
            }
        }
        if !owned(&rel, &["theme", "text/ansi.rs"]) {
            for (n, line) in prod.lines().enumerate() {
                if line.contains("Color::Rgb") {
                    tally.rgb_outside_theme.push(format!("{rel}:{}", n + 1));
                }
            }
        }
        if owned(&rel, MODIFIER_OWNERS) {
            continue;
        }
        for (n, line) in prod.lines().enumerate() {
            if line.contains("Modifier::") {
                tally.modifiers.push(format!("{rel}:{}", n + 1));
            }
        }
    }
    tally
}

#[test]
fn literal_counts_only_go_down() {
    let t = tally();
    if std::env::var_os("DESIGN_LINT_DUMP").is_some() {
        for (f, l) in &t.glyphs {
            eprintln!("GLYPH {f} {l}");
        }
        for l in &t.colors {
            eprintln!("COLOR {l}");
        }
        for l in &t.modifiers {
            eprintln!("MOD {l}");
        }
        for l in &t.spacing {
            eprintln!("SPACE {l}");
        }
    }
    eprintln!(
        "design_lint glyphs={} colors={} modifiers={} spacing={}",
        t.glyphs.len(),
        t.colors.len(),
        t.modifiers.len(),
        t.spacing.len()
    );
    assert!(
        t.glyphs.len() == MAX_GLYPH_LITERALS,
        "non-ASCII literals grew: route them through GlyphSet: {:?}",
        t.glyphs
    );
    assert!(
        t.colors.len() == MAX_COLOR_LITERALS,
        "Color:: literals grew: use a Token: {:?}",
        t.colors
    );
    assert!(
        t.rgb_outside_theme.is_empty(),
        "raw Color::Rgb outside theme/: {:?}",
        t.rgb_outside_theme
    );
    assert!(
        t.color_math_outside_theme.is_empty(),
        "mix_srgb/mix_oklch outside theme/: {:?}",
        t.color_math_outside_theme
    );
    assert!(
        t.modifiers.len() == MAX_MODIFIER_USES,
        "Modifier:: uses grew: use design Emphasis: {:?}",
        t.modifiers
    );
    assert!(
        t.spacing.len() == MAX_PRIVATE_SPACING,
        "private spacing constants grew: use design::space: {:?}",
        t.spacing
    );
}

/// The design page states what ships: every state's marks and colour role, and every motion duration.
#[test]
fn the_design_page_states_the_shipped_marks_and_timings() {
    use crate::protocol::UiState;
    use crate::theme::{glyphs, state};

    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/terminal-design-system/TOKENS.md");
    let page = fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path:?}: {error}"));
    // The formatter pads table columns; only the cells matter.
    let page = page.split_whitespace().collect::<Vec<_>>().join(" ");
    for (name, ui) in [
        ("Pending", UiState::Pending),
        ("Running", UiState::Running),
        ("Waiting", UiState::Waiting),
        ("Done", UiState::Done),
        ("Failed", UiState::Failed),
        ("Stopped", UiState::Stopped),
    ] {
        let spec = state::spec(&ui);
        let row = format!(
            "| {name} | `{}` | `{}` | `{}` | `{}` |",
            spec.light,
            spec.outcome,
            spec.light_ascii,
            spec.token.name()
        );
        assert!(page.contains(&row), "TOKENS.md lacks the state row {row}");
    }
    for (name, value) in [
        ("MOTION_STEP", glyphs::MOTION_STEP),
        ("SPINNER_DELAY", glyphs::SPINNER_DELAY),
        ("FLASH", glyphs::FLASH),
        ("GLOW_FRAME", glyphs::GLOW_FRAME),
        ("FADE_IN", glyphs::FADE_IN),
        ("TOAST_CONFIRM", glyphs::TOAST_CONFIRM),
        ("TOAST_HINT", glyphs::TOAST_HINT),
        ("TOAST_ERROR", glyphs::TOAST_ERROR),
        ("UNFOCUSED_DECOR", glyphs::UNFOCUSED_DECOR),
        ("WAITING_STEP", glyphs::WAITING_STEP),
        ("BANNER_REVEAL", glyphs::BANNER_REVEAL),
        ("BANNER_FRAME", glyphs::BANNER_FRAME),
    ] {
        let row = format!("| `{name}` | {} ms |", value.as_millis());
        assert!(page.contains(&row), "TOKENS.md lacks the motion row {row}");
    }
}

#[test]
fn unescapes_unicode_escapes_and_strips_block_comments() {
    assert_eq!(
        non_ascii_literals(r#"let s = "\u{21b3}"; let c = '\u{21b3}';"#),
        vec![r#""\u{21b3}""#, r#"'\u{21b3}'"#]
    );
    assert!(non_ascii_literals(r#"let ok = "\u{1b}[31m"; let sep = '\u{fe0f}';"#).is_empty());
    let cleaned = production(
        r#"
        let url = "https://example.com"; // comment with "→"
        /* outer /* nested "→" */ block "→" */
        let after = "ok";//no-space comment "→"
        "#,
    );
    assert!(cleaned.contains("\"https://example.com\""));
    assert!(cleaned.contains("\"ok\""));
    assert!(non_ascii_literals(&cleaned).is_empty());
}
