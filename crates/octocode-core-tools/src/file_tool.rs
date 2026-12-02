//! Native atomic `file` tool supporting both `queries` (`write`, `edit`, `delete`)
//! and Codex `apply_patch` (`*** Begin Patch` ... `*** End Patch`), guarded by `FileGuard`.

use crate::read_search::ToolExecutionOutput;
use octocode_core_policy::file_guard::{
    FileGuard, FileMutationMode, KnownContent, canonicalize_tool_path, line_count, sha256_hex,
    validate_edit_anchors,
};
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug)]
struct EditSpec {
    old_text: String,
    new_text: String,
    replace_all: bool,
}

#[derive(Clone, Debug)]
enum ParsedFileOp {
    Write {
        path: String,
        content: String,
    },
    Edit {
        path: String,
        move_to: Option<String>,
        edits: Vec<EditSpec>,
    },
    Delete {
        path: String,
    },
}

fn atomic_write_bytes(canonical_target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = canonical_target.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            format!(
                "Failed creating parent directory {}: {err}",
                parent.display()
            )
        })?;
    }
    let parent = canonical_target.parent().unwrap_or_else(|| Path::new("."));
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let file_name = canonical_target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("target");
    let tmp_path = parent.join(format!(".{file_name}.octocode-{pid}-{seq}.tmp"));

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .map_err(|err| format!("Failed creating temp file {}: {err}", tmp_path.display()))?;
    if let Err(err) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed writing temp file {}: {err}",
            tmp_path.display()
        ));
    }
    drop(file);

    if let Err(err) = fs::rename(&tmp_path, canonical_target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed renaming temp file into {}: {err}",
            canonical_target.display()
        ));
    }
    Ok(())
}

/// Parse Codex `*** Begin Patch` ... `*** End Patch` grammar into `ParsedFileOp`s.
fn parse_codex_patch(patch: &str) -> Result<Vec<ParsedFileOp>, String> {
    let lines: Vec<&str> = patch.lines().collect();
    let Some(begin_idx) = lines.iter().position(|l| l.trim() == "*** Begin Patch") else {
        return Err("Patch must start with `*** Begin Patch`.".to_owned());
    };
    let Some(end_rel) = lines[begin_idx + 1..]
        .iter()
        .position(|l| l.trim() == "*** End Patch")
    else {
        return Err("Patch must end with `*** End Patch`.".to_owned());
    };
    let body = &lines[begin_idx + 1..begin_idx + 1 + end_rel];

    let mut ops = Vec::new();
    let mut i = 0;
    while i < body.len() {
        let header = body[i];
        if header.trim().is_empty() {
            i += 1;
            continue;
        }
        if let Some(raw_path) = header.strip_prefix("*** Add File: ") {
            let path = raw_path.trim().to_owned();
            i += 1;
            let mut added = Vec::new();
            while i < body.len() && !body[i].starts_with("*** ") {
                let row = body[i];
                let stripped = row
                    .strip_prefix('+')
                    .ok_or_else(|| format!("Add File `{path}` line must start with `+`: {row}"))?;
                added.push(stripped);
                i += 1;
            }
            let mut content = added.join("\n");
            if !added.is_empty() {
                content.push('\n');
            }
            ops.push(ParsedFileOp::Write { path, content });
        } else if let Some(raw_path) = header.strip_prefix("*** Delete File: ") {
            let path = raw_path.trim().to_owned();
            i += 1;
            ops.push(ParsedFileOp::Delete { path });
        } else if let Some(raw_path) = header.strip_prefix("*** Update File: ") {
            let path = raw_path.trim().to_owned();
            i += 1;
            let mut move_to = None;
            if i < body.len()
                && let Some(raw_dest) = body[i].strip_prefix("*** Move to: ")
            {
                let dest = raw_dest.trim().to_owned();
                if dest.is_empty() {
                    return Err(format!("Move to directive in `{path}` is empty."));
                }
                move_to = Some(dest);
                i += 1;
            }
            let mut edits = Vec::new();
            let mut old_lines: Vec<&str> = Vec::new();
            let mut new_lines: Vec<&str> = Vec::new();
            let flush_hunk = |edits: &mut Vec<EditSpec>,
                              old_lines: &mut Vec<&str>,
                              new_lines: &mut Vec<&str>| {
                if !old_lines.is_empty() || !new_lines.is_empty() {
                    edits.push(EditSpec {
                        old_text: old_lines.join("\n"),
                        new_text: new_lines.join("\n"),
                        replace_all: false,
                    });
                    old_lines.clear();
                    new_lines.clear();
                }
            };
            while i < body.len() && !body[i].starts_with("*** ") {
                let row = body[i];
                if row.starts_with("@@") {
                    flush_hunk(&mut edits, &mut old_lines, &mut new_lines);
                } else if let Some(ctx) = row.strip_prefix(' ') {
                    old_lines.push(ctx);
                    new_lines.push(ctx);
                } else if let Some(del) = row.strip_prefix('-') {
                    old_lines.push(del);
                } else if let Some(ins) = row.strip_prefix('+') {
                    new_lines.push(ins);
                } else if row.is_empty() {
                    old_lines.push("");
                    new_lines.push("");
                } else {
                    return Err(format!("Malformed hunk line in `{path}`: {row}"));
                }
                i += 1;
            }
            flush_hunk(&mut edits, &mut old_lines, &mut new_lines);
            if edits.is_empty() && move_to.is_none() {
                return Err(format!("Update File `{path}` contained no diff hunks."));
            }
            ops.push(ParsedFileOp::Edit {
                path,
                move_to,
                edits,
            });
        } else {
            return Err(format!("Unrecognized patch directive: {header}"));
        }
    }

    if ops.is_empty() {
        return Err("Empty patch: pass at least one Add, Update, or Delete section.".to_owned());
    }
    Ok(ops)
}

fn parse_queries_input(input: &Value) -> Result<(Vec<ParsedFileOp>, bool), String> {
    let has_queries = input.get("queries").is_some();
    let has_patch = input.get("patch").is_some();
    if has_queries == has_patch {
        return Err("Pass exactly one of `queries` or `patch`.".to_owned());
    }
    if let Some(patch_str) = input.get("patch").and_then(Value::as_str) {
        return Ok((parse_codex_patch(patch_str)?, true));
    }
    let Some(arr) = input.get("queries").and_then(Value::as_array) else {
        return Err("`queries` must be a non-empty array.".to_owned());
    };
    if arr.is_empty() {
        return Err("`queries` must contain at least one item.".to_owned());
    }
    let mut ops = Vec::with_capacity(arr.len());
    for item in arr {
        let kind = item.get("type").and_then(Value::as_str).ok_or_else(|| {
            "Each query requires `type` (`write`, `edit`, or `delete`).".to_owned()
        })?;
        let path = item
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| "Each query requires `path`.".to_owned())?
            .to_owned();
        match kind {
            "write" => {
                let content = item
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or_else(|| format!("Write query for `{path}` requires `content`."))?
                    .to_owned();
                ops.push(ParsedFileOp::Write { path, content });
            }
            "delete" => {
                ops.push(ParsedFileOp::Delete { path });
            }
            "edit" => {
                let raw_edits = item
                    .get("edits")
                    .and_then(Value::as_array)
                    .ok_or_else(|| format!("Edit query for `{path}` requires `edits` array."))?;
                if raw_edits.is_empty() {
                    return Err(format!(
                        "Edit query for `{path}` must have at least one edit."
                    ));
                }
                let mut edits = Vec::with_capacity(raw_edits.len());
                for ed in raw_edits {
                    let old_text = ed
                        .get("oldText")
                        .and_then(Value::as_str)
                        .ok_or_else(|| format!("Edit on `{path}` missing `oldText`."))?
                        .to_owned();
                    let new_text = ed
                        .get("newText")
                        .and_then(Value::as_str)
                        .ok_or_else(|| format!("Edit on `{path}` missing `newText`."))?
                        .to_owned();
                    let replace_all = ed
                        .get("replaceAll")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    edits.push(EditSpec {
                        old_text,
                        new_text,
                        replace_all,
                    });
                }
                ops.push(ParsedFileOp::Edit {
                    path,
                    move_to: None,
                    edits,
                });
            }
            other => return Err(format!("Unsupported file query type `{other}`.")),
        }
    }
    Ok((ops, false))
}

/// Execute the native `file` tool (`queries` or Codex `patch`) through `guard`.
pub fn execute_file(input: &Value, guard: &mut FileGuard) -> ToolExecutionOutput {
    let (ops, atomic_patch_mode) = match parse_queries_input(input) {
        Ok(v) => v,
        Err(msg) => {
            return ToolExecutionOutput {
                content: msg,
                is_error: true,
                details: None,
            };
        }
    };

    // For Codex `patch`, pre-validate all operations before writing any bytes to disk.
    if atomic_patch_mode {
        for op in &ops {
            let check = match op {
                ParsedFileOp::Write { path, .. } => {
                    guard.inspect_mutation(Path::new(path), FileMutationMode::Write, path)
                }
                ParsedFileOp::Delete { path } => {
                    guard.inspect_mutation(Path::new(path), FileMutationMode::Delete, path)
                }
                ParsedFileOp::Edit {
                    path,
                    move_to,
                    edits,
                } => guard
                    .inspect_mutation(Path::new(path), FileMutationMode::Edit, path)
                    .and_then(|insp| {
                        let bytes = insp.current_bytes.as_deref().unwrap_or(&[]);
                        let text = std::str::from_utf8(bytes).unwrap_or("");
                        if edits.is_empty() && insp.unread {
                            return Err(format!(
                                "{path} already exists and was not read in this session. Read it first with `{}`.",
                                guard.reader_name()
                            ));
                        }
                        let pairs: Vec<(String, bool)> = edits
                            .iter()
                            .map(|e| (e.old_text.clone(), e.replace_all))
                            .collect();
                        validate_edit_anchors(
                            path,
                            &pairs,
                            text,
                            guard.reader_name(),
                            insp.unread,
                        )?;
                        if let Some(dest) = move_to {
                            let dest_canon = canonicalize_tool_path(guard.cwd(), Path::new(dest));
                            if dest_canon != insp.canonical_path {
                                guard.inspect_mutation(
                                    Path::new(dest),
                                    FileMutationMode::Write,
                                    dest,
                                )?;
                            }
                        }
                        Ok(insp)
                    }),
            };
            if let Err(refusal) = check {
                return ToolExecutionOutput {
                    content: refusal,
                    is_error: true,
                    details: None,
                };
            }
        }
    }

    let mut summaries = Vec::with_capacity(ops.len());
    let mut outcomes = Vec::with_capacity(ops.len());
    let mut any_error = false;

    for op in ops {
        match op {
            ParsedFileOp::Write { path, content } => {
                match guard.inspect_mutation(Path::new(&path), FileMutationMode::Write, &path) {
                    Err(refusal) => {
                        any_error = true;
                        summaries.push(format!("✗ write {path}: {refusal}"));
                    }
                    Ok(insp) => {
                        let bytes = content.as_bytes();
                        if let Err(err) = atomic_write_bytes(&insp.canonical_path, bytes) {
                            any_error = true;
                            summaries.push(format!("✗ write {path}: {err}"));
                            continue;
                        }
                        let digest = sha256_hex(bytes);
                        let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
                        let lines = line_count(bytes);
                        guard.record_read(
                            &insp.canonical_path,
                            Some(KnownContent {
                                sha256: digest,
                                size,
                            }),
                            false,
                            None,
                        );
                        summaries.push(format!("✓ wrote {path} ({lines} lines)"));
                        outcomes.push(json!({
                            "type": "write",
                            "path": path,
                            "applied": true,
                            "lines": lines,
                        }));
                    }
                }
            }
            ParsedFileOp::Delete { path } => {
                match guard.inspect_mutation(Path::new(&path), FileMutationMode::Delete, &path) {
                    Err(refusal) => {
                        any_error = true;
                        summaries.push(format!("✗ delete {path}: {refusal}"));
                    }
                    Ok(insp) => match fs::remove_file(&insp.canonical_path) {
                        Err(err) => {
                            any_error = true;
                            summaries.push(format!("✗ delete {path}: {err}"));
                        }
                        Ok(()) => {
                            guard.forget(&insp.canonical_path);
                            summaries.push(format!("✓ deleted {path}"));
                            outcomes.push(json!({
                                "type": "delete",
                                "path": path,
                                "applied": true,
                            }));
                        }
                    },
                }
            }
            ParsedFileOp::Edit {
                path,
                move_to,
                edits,
            } => {
                match guard.inspect_mutation(Path::new(&path), FileMutationMode::Edit, &path) {
                    Err(refusal) => {
                        any_error = true;
                        summaries.push(format!("✗ edit {path}: {refusal}"));
                    }
                    Ok(insp) => {
                        let orig_bytes = insp.current_bytes.unwrap_or_default();
                        let Ok(orig_str) = std::str::from_utf8(&orig_bytes) else {
                            any_error = true;
                            summaries.push(format!("✗ edit {path}: invalid UTF-8"));
                            continue;
                        };
                        if edits.is_empty() && insp.unread {
                            any_error = true;
                            summaries.push(format!(
                                "✗ edit {path}: {path} already exists and was not read in this session. Read it first with `{}`.",
                                guard.reader_name()
                            ));
                            continue;
                        }
                        let pairs: Vec<(String, bool)> = edits
                            .iter()
                            .map(|e| (e.old_text.clone(), e.replace_all))
                            .collect();
                        if let Err(refusal) = validate_edit_anchors(
                            &path,
                            &pairs,
                            orig_str,
                            guard.reader_name(),
                            insp.unread,
                        ) {
                            any_error = true;
                            summaries.push(format!("✗ edit {path}: {refusal}"));
                            continue;
                        }

                        let dest_target = if let Some(ref dest) = move_to {
                            let dest_canon = canonicalize_tool_path(guard.cwd(), Path::new(dest));
                            if dest_canon != insp.canonical_path {
                                match guard.inspect_mutation(
                                    Path::new(dest),
                                    FileMutationMode::Write,
                                    dest,
                                ) {
                                    Ok(dest_insp) => Some((dest.clone(), dest_insp.canonical_path)),
                                    Err(refusal) => {
                                        any_error = true;
                                        summaries.push(format!("✗ move {path} -> {dest}: {refusal}"));
                                        continue;
                                    }
                                }
                            } else {
                                None
                            }
                        } else {
                            None
                        };

                        let uses_crlf = orig_str.contains("\r\n");
                        let mut updated = orig_str.replace("\r\n", "\n");
                        for ed in &edits {
                            let old_lf = ed.old_text.replace("\r\n", "\n");
                            let new_lf = ed.new_text.replace("\r\n", "\n");
                            updated = if ed.replace_all {
                                updated.replace(&old_lf, &new_lf)
                            } else {
                                updated.replacen(&old_lf, &new_lf, 1)
                            };
                        }
                        if uses_crlf {
                            updated = updated.replace('\n', "\r\n");
                        }
                        let new_bytes = updated.as_bytes();
                        let old_lines = isize::try_from(line_count(&orig_bytes)).unwrap_or(0);
                        let new_lines = isize::try_from(line_count(new_bytes)).unwrap_or(0);
                        let delta = new_lines.saturating_sub(old_lines);
                        let digest = sha256_hex(new_bytes);
                        let size = u64::try_from(new_bytes.len()).unwrap_or(u64::MAX);

                        if let Some((dest_display, dest_canon)) = dest_target {
                            if let Err(err) = atomic_write_bytes(&dest_canon, new_bytes) {
                                any_error = true;
                                summaries.push(format!("✗ move {path} -> {dest_display}: {err}"));
                                continue;
                            }
                            if let Err(err) = fs::remove_file(&insp.canonical_path) {
                                any_error = true;
                                summaries.push(format!(
                                    "✗ move {path} -> {dest_display}: wrote destination but failed removing source: {err}"
                                ));
                                continue;
                            }
                            guard.record_move(
                                &insp.canonical_path,
                                &dest_canon,
                                Some(KnownContent {
                                    sha256: digest,
                                    size,
                                }),
                                Some(delta),
                            );
                            summaries.push(format!(
                                "✓ moved {path} -> {dest_display} ({} hunk(s), lineDelta={delta:+})",
                                edits.len()
                            ));
                            outcomes.push(json!({
                                "type": "move",
                                "path": path,
                                "moveTo": dest_display,
                                "applied": true,
                                "lineDelta": delta,
                            }));
                        } else {
                            if let Err(err) = atomic_write_bytes(&insp.canonical_path, new_bytes) {
                                any_error = true;
                                summaries.push(format!("✗ edit {path}: {err}"));
                                continue;
                            }
                            guard.record_edit(
                                &insp.canonical_path,
                                Some(KnownContent {
                                    sha256: digest,
                                    size,
                                }),
                                Some(delta),
                            );
                            summaries.push(format!(
                                "✓ edited {path} ({} hunk(s), lineDelta={delta:+})",
                                edits.len()
                            ));
                            outcomes.push(json!({
                                "type": "edit",
                                "path": path,
                                "applied": true,
                                "lineDelta": delta,
                            }));
                        }
                    }
                }
            }
        }
    }

    ToolExecutionOutput {
        content: summaries.join("\n"),
        is_error: any_error,
        details: Some(json!({ "outcomes": outcomes })),
    }
}
