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
    "editor/skill_words.rs",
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

/// The production text of a file: `#[cfg(test)]` items and comments removed.
fn production(text: &str) -> String {
    let mut out = String::new();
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
        if trimmed.starts_with("//") {
            continue;
        }
        out.push_str(line.split(" // ").next().unwrap_or(line));
        out.push('\n');
    }
    out
}

/// Count of string or char literals holding a non-ASCII character.
fn non_ascii_literals(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '"' => {
                let start = i;
                i += 1;
                while i < chars.len() && chars[i] != '"' {
                    if chars[i] == '\\' {
                        i += 1;
                    }
                    i += 1;
                }
                let literal: String = chars[start..(i + 1).min(chars.len())].iter().collect();
                if !literal.is_ascii() {
                    found.push(literal);
                }
            }
            '\'' => {
                // A char literal, not a lifetime: `'x'` or `'\n'`.
                let close = if chars.get(i + 1) == Some(&'\\') {
                    i + 3
                } else {
                    i + 2
                };
                if chars.get(close) == Some(&'\'') {
                    let literal: String = chars[i..=close].iter().collect();
                    if !literal.is_ascii() {
                        found.push(literal);
                    }
                    i = close;
                }
            }
            _ => {}
        }
        i += 1;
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
        "non-ASCII literals grew: route them through GlyphSet"
    );
    assert!(
        t.colors.len() == MAX_COLOR_LITERALS,
        "Color:: literals grew: use a Token"
    );
    assert!(
        t.rgb_outside_theme.is_empty(),
        "raw Color::Rgb outside theme/: {:?}",
        t.rgb_outside_theme
    );
    assert!(
        t.modifiers.len() == MAX_MODIFIER_USES,
        "Modifier:: uses grew: use design Emphasis"
    );
    assert!(
        t.spacing.len() == MAX_PRIVATE_SPACING,
        "private spacing constants grew: use design::space"
    );
}
