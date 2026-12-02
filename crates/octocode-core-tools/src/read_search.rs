//! Native `read` and `search` tools backed by `ignore` + `regex`, automatically
//! crediting per-agent `FileGuard` reads.

use ignore::WalkBuilder;
use octocode_core_policy::file_guard::{
    FileGuard, KnownContent, LineRange, canonicalize_tool_path, line_count, sha256_hex,
};
use regex::RegexBuilder;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

const DEFAULT_READ_LIMIT: usize = 800;
const MAX_READ_BYTES: usize = 64 * 1024;
const DEFAULT_SEARCH_MAX_RESULTS: usize = 100;

#[derive(Clone, Debug)]
pub struct ToolExecutionOutput {
    pub content: String,
    pub is_error: bool,
    pub details: Option<Value>,
}

/// Execute the native `read` tool and credit `guard` with exact whole/range coverage.
pub fn execute_read(input: &Value, cwd: &Path, guard: &mut FileGuard) -> ToolExecutionOutput {
    let Some(raw_path) = input
        .get("path")
        .or_else(|| input.get("file_path"))
        .and_then(Value::as_str)
    else {
        return ToolExecutionOutput {
            content: "Missing required string parameter `path`.".to_owned(),
            is_error: true,
            details: None,
        };
    };

    let offset = input
        .get("offset")
        .or_else(|| input.get("startLine"))
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(1)
        .max(1);
    let limit = input
        .get("limit")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(DEFAULT_READ_LIMIT)
        .clamp(1, 2000);

    let resolved = canonicalize_tool_path(cwd, Path::new(raw_path));
    let bytes = match fs::read(&resolved) {
        Ok(b) => b,
        Err(err) => {
            return ToolExecutionOutput {
                content: format!("Cannot read `{raw_path}`: {err}"),
                is_error: true,
                details: None,
            };
        }
    };

    let Ok(text) = std::str::from_utf8(&bytes) else {
        return ToolExecutionOutput {
            content: format!("`{raw_path}` is binary ({} bytes).", bytes.len()),
            is_error: false,
            details: Some(json!({ "binary": true, "bytes": bytes.len() })),
        };
    };

    let total_lines = line_count(&bytes);
    if total_lines == 0 {
        let digest = sha256_hex(&bytes);
        guard.record_read(
            &resolved,
            Some(KnownContent {
                sha256: digest.clone(),
                size: 0,
            }),
            false,
            None,
        );
        return ToolExecutionOutput {
            content: "(empty file)".to_owned(),
            is_error: false,
            details: Some(json!({
                "path": raw_path,
                "totalLines": 0,
                "whole": true,
                "sha256": digest,
                "size": 0_u64,
            })),
        };
    }

    let lines: Vec<&str> = text.lines().collect();
    if offset > lines.len() {
        return ToolExecutionOutput {
            content: format!(
                "`{raw_path}` has {} lines; requested offset {offset} is past EOF.",
                lines.len()
            ),
            is_error: true,
            details: None,
        };
    }

    let mut out = String::new();
    let mut last_shown = offset;
    for (idx, line) in lines.iter().enumerate().skip(offset - 1).take(limit) {
        let line_no = idx + 1;
        let formatted = format!("{line_no}: {line}\n");
        if !out.is_empty() && out.len().saturating_add(formatted.len()) > MAX_READ_BYTES {
            break;
        }
        out.push_str(&formatted);
        last_shown = line_no;
    }

    let whole = offset == 1 && last_shown >= lines.len();
    let digest = sha256_hex(&bytes);
    let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    guard.record_read(
        &resolved,
        Some(KnownContent {
            sha256: digest.clone(),
            size,
        }),
        !whole,
        (!whole).then_some(LineRange {
            from: offset,
            to: last_shown,
        }),
    );

    if !whole {
        out.push_str(&format!(
            "\n[Showing lines {offset}-{last_shown} of {}; pass offset={} to continue]",
            lines.len(),
            last_shown + 1
        ));
    }

    ToolExecutionOutput {
        content: out,
        is_error: false,
        details: Some(json!({
            "path": raw_path,
            "from": offset,
            "to": last_shown,
            "totalLines": lines.len(),
            "whole": whole,
            "sha256": digest,
            "size": size,
        })),
    }
}

/// Execute `.gitignore`-aware regex search across `cwd` (or a scoped `path` subdirectory/file).
pub fn execute_search(input: &Value, cwd: &Path) -> ToolExecutionOutput {
    let Some(pattern) = input
        .get("pattern")
        .or_else(|| input.get("query"))
        .and_then(Value::as_str)
    else {
        return ToolExecutionOutput {
            content: "Missing required string parameter `pattern`.".to_owned(),
            is_error: true,
            details: None,
        };
    };

    let case_insensitive = input
        .get("caseInsensitive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let regex = match RegexBuilder::new(pattern)
        .case_insensitive(case_insensitive)
        .build()
    {
        Ok(re) => re,
        Err(err) => {
            return ToolExecutionOutput {
                content: format!("Invalid regex `{pattern}`: {err}"),
                is_error: true,
                details: None,
            };
        }
    };

    let scope = input.get("path").and_then(Value::as_str).map_or_else(
        || cwd.to_path_buf(),
        |p| canonicalize_tool_path(cwd, Path::new(p)),
    );
    let max_results = input
        .get("maxResults")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(DEFAULT_SEARCH_MAX_RESULTS)
        .clamp(1, 500);
    let ext_filter = input.get("extension").and_then(Value::as_str);

    let canon_cwd = canonicalize_tool_path(cwd, Path::new("."));
    let mut matches = Vec::new();
    let mut truncated = false;

    let walker = WalkBuilder::new(&scope)
        .hidden(false)
        .git_ignore(true)
        .git_exclude(true)
        .filter_entry(|entry| {
            entry
                .file_name()
                .to_str()
                .is_none_or(|name| name != ".git" && name != "node_modules" && name != "target")
        })
        .build();

    for dent in walker.flatten() {
        if !dent.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let path = dent.path();
        if let Some(ext) = ext_filter
            && path.extension().and_then(|e| e.to_str()) != Some(ext.trim_start_matches('.'))
        {
            continue;
        }
        let Ok(bytes) = fs::read(path) else {
            continue;
        };
        if bytes.len() > 2 * 1024 * 1024 {
            continue;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };
        let display = path
            .strip_prefix(&canon_cwd)
            .unwrap_or(path)
            .to_string_lossy();
        for (idx, line) in text.lines().enumerate() {
            if regex.is_match(line) {
                let snippet: String = line.chars().take(240).collect();
                matches.push(format!("{display}:{}: {snippet}", idx + 1));
                if matches.len() >= max_results {
                    truncated = true;
                    break;
                }
            }
        }
        if truncated {
            break;
        }
    }

    let content = if matches.is_empty() {
        format!("No matches found for `{pattern}`.")
    } else if truncated {
        format!(
            "{}\n\n[Truncated at {max_results} matches; refine `pattern` or `path`]",
            matches.join("\n")
        )
    } else {
        matches.join("\n")
    };

    ToolExecutionOutput {
        content,
        is_error: false,
        details: Some(json!({
            "matches": matches.len(),
            "truncated": truncated,
        })),
    }
}
