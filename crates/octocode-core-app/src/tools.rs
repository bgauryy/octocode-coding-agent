//! Tool rows of the transcript: `tool`, `acceptTool`, `restoreTools` and `toolData` of `ApplicationTranscript`
//! (`packages/coding-agent/src/core/application/transcript.ts`), `transcript-tools.ts` and `transcript-display.ts`.
//! A tool is a JSON object whose keys are inserted in the order the TypeScript builds them; `notRun` is kept as null
//! while the TypeScript holds it undefined, so its place is the same, and `public_tool` drops it.

use crate::assets::AssetError;
use crate::normalize::{Assets, Unported, normalize_content, str_at};
use crate::text::{OUTPUT_CHARS, content_text, from_utf16, keep_ends, utf16, utf16_prefix};
use crate::transcript::Transcript;
use octocode_core_session::js_json::{to_js_json, utf16_len};
use octocode_core_session::redact::redact_secrets_cow;
use serde_json::{Map, Value, json};
use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};

/// The largest serialized tool the transcript keeps inline (`TOOL_CHARS`).
const TOOL_CHARS: usize = 60_000;
/// The live output a running tool keeps when its progress outgrows [`TOOL_CHARS`] (`LIVE_TAIL_CHARS`).
const LIVE_TAIL_CHARS: usize = 16_000;
const LIVE_TAIL_MARK: &str = "[… earlier output omitted while running …]\n";
/// The structured data of a result stays inline up to this many characters.
const STRUCTURED_CHARS: usize = 8_000;
/// Tool results kept for display rebuilds (`putBounded` limit with no output projector).
const SOURCES_KEPT: usize = 32;

/// The result a tool's displayed data was last built from (`ToolSource`).
pub struct ToolSource {
    value: Value,
    owner: String,
    streaming: bool,
    /// The output projector replaced the result's content in the display.
    projected: bool,
}

/// Insertion-ordered sources, the oldest evicted past the limit.
#[derive(Default)]
pub struct Sources {
    map: HashMap<String, ToolSource>,
    order: VecDeque<String>,
}

impl Sources {
    fn put(&mut self, key: &str, source: ToolSource, limit: usize) {
        if self.map.insert(key.to_owned(), source).is_some() {
            self.order.retain(|item| item != key);
        }
        self.order.push_back(key.to_owned());
        if limit > 0
            && self.order.len() > limit
            && let Some(oldest) = self.order.pop_front()
        {
            self.map.remove(&oldest);
        }
    }
}

/// No tool has a `display()`: every tool is drawn generically.
pub struct NoDisplays;

impl ToolDisplays for NoDisplays {
    fn display(&self, _tool_name: &str, _input: &Value) -> Option<Result<Value, String>> {
        None
    }
}

/// A tool's own `display()`, which is feature code (a service): `input` is `{ toolName, args, result?, status }`.
/// `None` when the tool has none; `Err` is the display's failure as JavaScript's `String(error)` writes it.
pub trait ToolDisplays {
    fn display(&self, tool_name: &str, input: &Value) -> Option<Result<Value, String>>;

    /// The output projector (feature code): the text that stands for `value`, a result or custom message `owner`
    /// made. `None` when no projector claims it; `Err` is the projector's failure.
    fn project(&self, _owner: &str, _value: &Value) -> Option<Result<String, String>> {
        None
    }
}

fn string_of(value: &Value, key: &str) -> Option<String> {
    str_at(value, key).map(str::to_owned)
}

/// `toolResultText`: the text blocks of a result, bounded to what a frame carries.
fn tool_result_text(value: &Value) -> String {
    match value.get("content") {
        Some(Value::String(text)) => keep_ends(text, OUTPUT_CHARS),
        Some(Value::Array(blocks)) => {
            let text: Vec<&str> = blocks
                .iter()
                .filter(|block| str_at(block, "type") == Some("text"))
                .filter_map(|block| str_at(block, "text"))
                .collect();
            keep_ends(&text.join("\n"), OUTPUT_CHARS)
        }
        _ => String::new(),
    }
}

/// `clipText` without grapheme segmentation: cut at `max` UTF-16 units, ending in `…`.
fn clip_text(text: &str, max: usize, ellipsis: &str) -> String {
    if utf16_len(text) <= max {
        return text.to_owned();
    }
    let room = max.saturating_sub(utf16_len(ellipsis));
    let mut kept = String::new();
    let mut used = 0;
    for char in text.chars() {
        used += char.len_utf16();
        if used > room {
            break;
        }
        kept.push(char);
    }
    kept.push_str(ellipsis);
    kept
}

fn step_hint(step: &Value) -> String {
    let name =
        if str_at(step, "op") == Some("act") && step.get("action").is_some_and(Value::is_string) {
            str_at(step, "action")
        } else {
            str_at(step, "op")
        };
    let Some(name) = name else {
        return String::new();
    };
    match ["ref", "selector"].iter().find_map(|key| str_at(step, key)) {
        Some(target) => format!("{name} {target}"),
        None => name.to_owned(),
    }
}

fn shape_hint(input: &Value, glyphs: HintGlyphs<'_>) -> Option<String> {
    let steps = input
        .get("plan")
        .and_then(|plan| plan.get("steps"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .chain(input.get("step"));
    let sequence: Vec<String> = steps
        .map(step_hint)
        .filter(|hint| !hint.is_empty())
        .collect();
    if !sequence.is_empty() {
        return Some(sequence.join(&format!(" {} ", glyphs.arrow)));
    }
    ["method", "recipe", "target", "selector"]
        .iter()
        .find_map(|key| str_at(input, key))
        .map(str::to_owned)
}

/// The marks a hint draws: the clip mark and the step separator, so a terminal in ASCII mode gets ASCII.
#[derive(Debug, Clone, Copy)]
pub struct HintGlyphs<'a> {
    pub ellipsis: &'a str,
    pub arrow: &'a str,
}

impl HintGlyphs<'static> {
    /// The marks the wire carries (`toolHint` of the TypeScript host).
    pub const UNICODE: Self = Self {
        ellipsis: "…",
        arrow: "→",
    };

    /// The marks for a terminal that draws ASCII only.
    pub const ASCII: Self = Self {
        ellipsis: "...",
        arrow: "->",
    };
}

/// `toolHint`: the most telling argument of a call, one clipped line with credentials removed.
#[must_use]
pub fn tool_hint(args: &Value, glyphs: HintGlyphs<'_>) -> String {
    let input = if args.is_object() { args } else { &Value::Null };
    let scalar = ["path", "command", "query", "url", "ref"]
        .iter()
        .find_map(|key| str_at(input, key));
    let hint = match scalar {
        None => shape_hint(input, glyphs),
        Some(scalar) if input.get("headless") == Some(&Value::Bool(true)) => {
            Some(format!("{scalar} (headless)"))
        }
        Some(scalar) => Some(scalar.to_owned()),
    };
    let Some(hint) = hint.filter(|hint| !hint.is_empty()) else {
        return String::new();
    };
    let line = hint.split('\n').next().unwrap_or("");
    let line = strip_url_credentials(line);
    clip_text(&redact_secrets_cow(&line), 80, glyphs.ellipsis)
}

/// `replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1")`.
fn strip_url_credentials(line: &str) -> Cow<'_, str> {
    if !line.contains("://") || !line.contains('@') {
        return Cow::Borrowed(line);
    }
    use std::sync::LazyLock;
    static PATTERN: LazyLock<Option<fancy_regex::Regex>> =
        LazyLock::new(|| fancy_regex::Regex::new(r"(?i)\b([a-z][a-z0-9+.-]*://)[^\s/@]*@").ok());
    PATTERN.as_ref().map_or(Cow::Borrowed(line), |pattern| {
        pattern.replace_all(line, "$1")
    })
}

fn first_line(text: &str) -> String {
    text.split('\n')
        .find(|line| !line.trim().is_empty())
        .map_or("", str::trim)
        .to_owned()
}

/// `genericToolDisplay`.
fn generic_display(tool_name: &str, hint: Option<&str>, text: &str, status: &str) -> Value {
    let mut display = Map::new();
    display.insert("title".to_owned(), json!(tool_name));
    if let Some(hint) = hint.filter(|hint| !hint.is_empty()) {
        display.insert("summary".to_owned(), json!(hint));
    }
    if status != "running" && !text.is_empty() {
        let mut outcome = Map::new();
        outcome.insert("text".to_owned(), json!(first_line(text)));
        if status == "failed" {
            outcome.insert("tone".to_owned(), json!("error"));
        }
        display.insert("outcome".to_owned(), Value::Object(outcome));
    }
    let blocks = if text.is_empty() {
        json!([])
    } else {
        let mut block = Map::new();
        block.insert("type".to_owned(), json!("text"));
        block.insert("text".to_owned(), json!(text));
        if status == "running" {
            block.insert("preview".to_owned(), json!("tail"));
        }
        json!([Value::Object(block)])
    };
    display.insert("blocks".to_owned(), blocks);
    Value::Object(display)
}

/// One line naming a display failure: its first line, at most 200 characters.
fn display_error(error: &str) -> String {
    let clean: String = error
        .chars()
        .filter(|char| !char.is_control() || *char == '\n')
        .collect();
    let line = clean.split('\n').next().unwrap_or("").trim();
    let line = utf16_prefix(line, 200);
    if line.is_empty() {
        "unknown error".to_owned()
    } else {
        line
    }
}

fn bound_block(block: &Value) -> Value {
    let text = str_at(block, "text").unwrap_or("");
    if utf16_len(text) <= OUTPUT_CHARS {
        return block.clone();
    }
    let mut bound = block.clone();
    bound["text"] = json!(keep_ends(text, OUTPUT_CHARS));
    bound
}

fn text_of(tool: &Value) -> String {
    match tool.get("content").and_then(Value::as_array) {
        Some(content) => content_text(content),
        None => string_of(tool, "text").unwrap_or_default(),
    }
}

/// `buildToolDisplay`.
fn build_display(
    own: Option<Result<Value, String>>,
    tool_name: &str,
    text: &str,
    status: &str,
    hint: Option<&str>,
) -> Value {
    let mut built = match own {
        Some(Ok(display)) => display,
        Some(Err(error)) => {
            let mut generic = generic_display(tool_name, hint, text, status);
            let suffix = if text.is_empty() {
                ""
            } else {
                " · showing plain output"
            };
            generic["outcome"] = json!({
                "text": format!("{tool_name} display failed: {}{suffix}", display_error(&error)),
                "tone": "error",
            });
            generic
        }
        None => generic_display(tool_name, hint, text, status),
    };
    let blocks: Vec<Value> = built
        .get("blocks")
        .and_then(Value::as_array)
        .map(|blocks| blocks.iter().map(bound_block).collect())
        .unwrap_or_default();
    built["blocks"] = Value::Array(blocks);
    if let Some(preface) = built.get("preface").and_then(Value::as_array) {
        built["preface"] = Value::Array(preface.iter().map(bound_block).collect());
    }
    built
}

/// `normalizeToolData` for a result: `content`, structured data (a large one as an asset), usage and progress.
fn normalize_tool_data(
    value: &Value,
    id: &str,
    assets: &mut dyn Assets,
    streaming: bool,
) -> Result<Map<String, Value>, AssetError> {
    let mut data = Map::new();
    let content = normalize_content(value.get("content"), id, assets, streaming)?;
    data.insert("content".to_owned(), Value::Array(content));
    let mut structured: Vec<String> = Vec::new();
    for key in ["structuredContent", "details"] {
        if let Some(member) = value.get(key).filter(|member| !member.is_null()) {
            structured.push(format!("\"{key}\":{}", to_js_json(member)));
            data.insert(key.to_owned(), member.clone());
        }
    }
    if let Some(usage) = value.get("usage").filter(|usage| usage.is_object()) {
        data.insert("usage".to_owned(), usage.clone());
    }
    if let Some(duration) = value.get("durationMs").filter(|number| number.is_number()) {
        data.insert("durationMs".to_owned(), duration.clone());
    }
    if let Some(progress) = tool_progress(value.get("progress")) {
        data.insert("progress".to_owned(), progress);
    }
    let length = structured
        .iter()
        .map(|member| utf16_len(member))
        .sum::<usize>()
        + 2
        + structured.len().saturating_sub(1);
    if length > STRUCTURED_CHARS {
        let slot = streaming.then(|| format!("{id}:data"));
        let full = assets.put(
            &format!("{{{}}}", structured.join(",")),
            "application/json",
            "utf8",
            None,
            slot.as_deref(),
        )?;
        data.insert("full".to_owned(), full);
        data.shift_remove("structuredContent");
        data.shift_remove("details");
    }
    Ok(data)
}

/// `toolProgress`: the reported progress in its displayed form.
fn tool_progress(value: Option<&Value>) -> Option<Value> {
    let source = value?;
    let valid = |key: &str| {
        source
            .get(key)
            .filter(|number| number.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0))
            .cloned()
    };
    let mut progress = Map::new();
    progress.insert("progress".to_owned(), valid("progress")?);
    if let Some(total) = valid("total") {
        progress.insert("total".to_owned(), total);
    }
    if let Some(message) = str_at(source, "message").filter(|text| !text.is_empty()) {
        progress.insert("message".to_owned(), json!(utf16_prefix(message, 1000)));
    }
    Some(Value::Object(progress))
}

/// `liveTail`: the last [`LIVE_TAIL_CHARS`] UTF-16 units of `text`, never starting inside a surrogate pair.
fn live_tail(text: &str) -> String {
    let units = utf16(text);
    let mut start = units.len().saturating_sub(LIVE_TAIL_CHARS);
    if start > 0
        && units
            .get(start)
            .is_some_and(|unit| (0xdc00..=0xdfff).contains(unit))
    {
        start += 1;
    }
    format!("{LIVE_TAIL_MARK}{}", from_utf16(&units[start..]))
}

/// `spillToolData`: an oversized result's data goes to an asset behind a placeholder. A running tool's oversized
/// progress keeps only its live output tail instead, so each update stays cheap and visible; its completed result
/// spills whole.
fn spill_data(
    data: &mut Map<String, Value>,
    id: &str,
    assets: &mut dyn Assets,
    streaming: bool,
) -> Result<(), AssetError> {
    let mut whole = to_js_json(&Value::Object(data.clone()));
    if utf16_len(&whole) <= TOOL_CHARS {
        return Ok(());
    }
    if streaming {
        let tail = live_tail(data.get("text").and_then(Value::as_str).unwrap_or(""));
        data.insert(
            "content".to_owned(),
            json!([{ "id": format!("tool:{id}:tail"), "type": "text", "text": tail }]),
        );
        data.insert("text".to_owned(), json!(tail));
        for key in ["full", "usage", "details", "structuredContent"] {
            data.shift_remove(key);
        }
        whole = to_js_json(&Value::Object(data.clone()));
        if utf16_len(&whole) <= TOOL_CHARS {
            return Ok(());
        }
    }
    let slot = streaming.then(|| format!("tool:{id}:full"));
    let full = assets.put(&whole, "application/json", "utf8", None, slot.as_deref())?;
    data.insert("full".to_owned(), full);
    data.insert(
        "content".to_owned(),
        json!([{ "id": format!("tool:{id}:full"), "type": "unsupported", "providerType": "large-tool-result", "text": "Full tool result available" }]),
    );
    data.insert("text".to_owned(), json!("[Full tool result available]"));
    for key in ["usage", "details", "structuredContent"] {
        data.shift_remove(key);
    }
    Ok(())
}

/// `spillTool`: an oversized tool state goes to an asset behind a placeholder.
fn spill_tool(
    tool: &mut Map<String, Value>,
    assets: &mut dyn Assets,
    completed: bool,
) -> Result<(), AssetError> {
    let whole = public_tool(&Value::Object(tool.clone()));
    let text = to_js_json(&whole);
    if utf16_len(&text) <= TOOL_CHARS {
        return Ok(());
    }
    let id = str_at(&whole, "toolCallId").unwrap_or("").to_owned();
    let slot = (!completed).then(|| format!("tool:{id}:state"));
    let full = assets.put(&text, "application/json", "utf8", None, slot.as_deref())?;
    tool.insert("full".to_owned(), full);
    for key in ["arguments", "details", "structuredContent", "usage"] {
        tool.shift_remove(key);
    }
    tool.insert(
        "content".to_owned(),
        json!([{ "id": format!("tool:{id}:full"), "type": "unsupported", "providerType": "large-tool-result", "text": "Full tool data available" }]),
    );
    tool.insert("text".to_owned(), json!("[Full tool data available]"));
    if let Some(display) = tool.get_mut("display").and_then(Value::as_object_mut) {
        display.shift_remove("preface");
        display.insert(
            "blocks".to_owned(),
            json!([{ "type": "text", "text": "[Full tool data available]" }]),
        );
    }
    Ok(())
}

/// The tool as views read it: an unset `notRun` is absent.
#[must_use]
pub fn public_tool(tool: &Value) -> Value {
    let mut shown = tool.clone();
    if let Some(map) = shown.as_object_mut()
        && map.get("notRun") == Some(&Value::Null)
    {
        map.shift_remove("notRun");
    }
    shown
}

/// A failed outcome that reads as an interruption carries `stopped: true`, the one structured flag surfaces read:
/// the host decides it here, so a client never matches the words. A structural `stopped` (an aborted or not-run call)
/// flags any outcome but a success; a result that arrives without its own signal (an Esc-aborted call, a killed
/// shell, a session saved before the flag) is recognised by `is_stopped_text` on an error outcome.
fn mark_stopped(mut display: Value, stopped: bool) -> Value {
    let Some(outcome) = display.get_mut("outcome").and_then(Value::as_object_mut) else {
        return display;
    };
    let tone = outcome.get("tone").and_then(Value::as_str);
    if stopped {
        if tone != Some("success") {
            outcome.insert("stopped".to_owned(), json!(true));
        }
        return display;
    }
    let text = outcome.get("text").and_then(Value::as_str).unwrap_or("");
    if tone == Some("error") && !outcome.contains_key("stopped") && is_stopped_text(text) {
        outcome.insert("stopped".to_owned(), json!(true));
    }
    display
}

/// A failure summary that says the call was interrupted rather than failed: `aborted`, `This operation was aborted`,
/// `interrupted`, `cancelled`, `stopped` or `not run`, after an optional `error:` and `MCP`.
#[must_use]
pub fn is_stopped_text(text: &str) -> bool {
    let lower = text.trim().to_lowercase();
    let mut rest = lower.as_str();
    if let Some(after) = rest.strip_prefix("error:") {
        rest = after.trim_start();
    }
    if let Some(after) = rest.strip_prefix("mcp ") {
        rest = after;
    }
    for lead in ["the ", "this ", ""] {
        let Some(after) = rest.strip_prefix(lead) else {
            continue;
        };
        for noun in ["operation ", "request ", "run "] {
            if let Some(after) = after.strip_prefix(noun) {
                let after = after.strip_prefix("was ").unwrap_or(after);
                if after.starts_with("aborted") {
                    return true;
                }
            }
        }
    }
    if ["aborted", "interrupted", "cancelled", "canceled"]
        .iter()
        .any(|word| rest.starts_with(word))
    {
        return true;
    }
    ["stopped", "not run"].iter().any(|word| {
        rest.strip_prefix(word)
            .is_some_and(|tail| !tail.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
    })
}

/// `stoppedToolText` for no retry attempts: the result text of a response that stopped before its tools ran.
fn stopped_tool_text(stop_reason: Option<&str>) -> Option<&'static str> {
    match stop_reason {
        Some("error") => Some("Not run: the model response failed"),
        Some("aborted") => Some("Operation aborted"),
        _ => None,
    }
}

impl Transcript {
    /// `projected`: the text the output projector gives `value`, a failing projector reads as unavailable output.
    pub(crate) fn projected(
        &self,
        owner: &str,
        value: &Value,
        displays: &dyn ToolDisplays,
    ) -> Option<String> {
        if !self.projecting {
            return None;
        }
        match displays.project(owner, value)? {
            Ok(text) => Some(text),
            Err(_) => Some("Tool output unavailable".to_owned()),
        }
    }

    /// `toolData`: the displayed data of `value`, a tool's result or partial result.
    fn tool_data(
        &mut self,
        value: &Value,
        id: &str,
        owner: &str,
        streaming: bool,
        displays: &dyn ToolDisplays,
    ) -> Result<Map<String, Value>, AssetError> {
        let projected = self.projected(owner, value, displays);
        let limit = if self.projecting { 0 } else { SOURCES_KEPT };
        self.tool_sources.put(
            id,
            ToolSource {
                value: value.clone(),
                owner: owner.to_owned(),
                streaming,
                projected: projected.is_some(),
            },
            limit,
        );
        let slot = format!("tool:{id}");
        let shown = match &projected {
            None => value.clone(),
            Some(text) => {
                let mut replaced = value.clone();
                if let Some(map) = replaced.as_object_mut() {
                    map.insert("content".to_owned(), json!(text));
                }
                replaced
            }
        };
        let mut data = normalize_tool_data(&shown, &slot, &mut self.assets, streaming)?;
        let text = match &projected {
            None => tool_result_text(value),
            Some(text) => keep_ends(text, OUTPUT_CHARS),
        };
        data.insert("text".to_owned(), json!(text));
        if projected.is_some() {
            let whole = normalize_tool_data(value, &slot, &mut self.assets, streaming)?;
            let pending = streaming.then(|| format!("tool:{id}:projection"));
            let full = Assets::put(
                &mut self.assets,
                &to_js_json(&Value::Object(whole)),
                "application/json",
                "utf8",
                None,
                pending.as_deref(),
            )?;
            data.insert("full".to_owned(), full);
        }
        spill_data(&mut data, id, &mut self.assets, streaming)?;
        Ok(data)
    }

    /// The tools the projection holds a result for are rebuilt from it, in place, with the projector as it is now.
    pub(crate) fn reproject_tools(&mut self, displays: &dyn ToolDisplays) -> Result<(), Unported> {
        let ids: Vec<String> = self
            .tool_order
            .iter()
            .filter(|id| self.tool_sources.map.contains_key(*id))
            .cloned()
            .collect();
        for id in ids {
            let (value, owner, streaming) = {
                let source = &self.tool_sources.map[&id];
                (source.value.clone(), source.owner.clone(), source.streaming)
            };
            let Some(mut next) = self.tools.get(&id).cloned() else {
                continue;
            };
            let data = self.tool_data(&value, &id, &owner, streaming, displays)?;
            if let Some(map) = next.as_object_mut() {
                map.extend(data);
            }
            let was_stopped = next
                .pointer("/display/outcome/stopped")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let display = self.tool_display(&next, &id, true, was_stopped, displays);
            next["display"] = display;
            self.put_tool(&id, next);
        }
        Ok(())
    }

    /// `ApplicationTranscript.tool`: the event a tool execution session event becomes, before `accept_tool`.
    pub fn tool(
        &mut self,
        event: &Value,
        now: u64,
        displays: &dyn ToolDisplays,
    ) -> Result<Value, AssetError> {
        let kind = str_at(event, "type").unwrap_or("");
        let id = str_at(event, "toolCallId").unwrap_or("").to_owned();
        let name = str_at(event, "toolName").unwrap_or("").to_owned();
        let mut out = Map::new();
        out.insert(
            "type".to_owned(),
            json!(match kind {
                "tool_execution_start" => "tool.started",
                "tool_execution_update" => "tool.progress",
                _ => "tool.completed",
            }),
        );
        out.insert("toolCallId".to_owned(), json!(id));
        out.insert("toolName".to_owned(), json!(name));
        match kind {
            "tool_execution_start" => {
                let args = event.get("args").cloned().unwrap_or(Value::Null);
                out.insert("arguments".to_owned(), args.clone());
                out.insert(
                    "hint".to_owned(),
                    json!(tool_hint(&args, HintGlyphs::UNICODE)),
                );
                out.insert("startedAt".to_owned(), json!(now));
                if let Some(parent) = event
                    .get("parentToolCallId")
                    .filter(|parent| parent.as_str().is_some_and(|parent| !parent.is_empty()))
                {
                    out.insert("parentToolCallId".to_owned(), parent.clone());
                }
            }
            "tool_execution_end" => {
                let result = event.get("result").cloned().unwrap_or(Value::Null);
                out.extend(self.tool_data(&result, &id, &name, false, displays)?);
                out.insert(
                    "failed".to_owned(),
                    event.get("isError").cloned().unwrap_or(Value::Null),
                );
                if let Some(duration) = event.get("durationMs").filter(|n| n.is_number()) {
                    out.insert("durationMs".to_owned(), duration.clone());
                }
            }
            _ => {
                let partial = event.get("partialResult").cloned().unwrap_or(Value::Null);
                out.extend(self.tool_data(&partial, &id, &name, true, displays)?);
            }
        }
        Ok(Value::Object(out))
    }

    /// `ApplicationTranscript.acceptTool`: stores the tool `event` changes and returns the event views get.
    pub fn accept_tool(
        &mut self,
        event: &Value,
        displays: &dyn ToolDisplays,
    ) -> Result<Value, AssetError> {
        let id = str_at(event, "toolCallId").unwrap_or("").to_owned();
        // Borrowed, not copied: the cumulative result of a running tool is the largest thing here. Its last use is
        // below, before the tool is stored again.
        let previous = self.tools.get(&id);
        let replaces_result = event.get("content").is_some();
        let mut stored_arguments = previous.and_then(|p| p.get("arguments")).cloned();
        if stored_arguments.is_none()
            && let Some(previous) = previous
            && let Some(full) = previous.get("full")
            && (event.get("full").is_some() || replaces_result)
            && let Some(asset) = full.get("id").and_then(Value::as_str)
            && let Some((mime_type, text)) = self.assets.mime_and_text(asset)
            && mime_type == "application/json"
            && let Ok(whole) = serde_json::from_str::<Value>(&text)
        {
            stored_arguments = whole.get("arguments").cloned();
        }
        let kind = str_at(event, "type").unwrap_or("").to_owned();
        let failed = event.get("failed").cloned();
        let mut tool = previous
            .and_then(|p| p.as_object().cloned())
            .unwrap_or_default();
        if replaces_result {
            for key in ["full", "details", "structuredContent", "usage", "progress"] {
                tool.shift_remove(key);
            }
        }
        if let Some(arguments) = stored_arguments {
            tool.insert("arguments".to_owned(), arguments);
        }
        let stopped = event.get("stopped") == Some(&Value::Bool(true))
            || event.get("notRun") == Some(&Value::Bool(true));
        if let Some(data) = event.as_object() {
            for (key, value) in data {
                if key != "type" && key != "failed" && key != "stopped" {
                    tool.insert(key.clone(), value.clone());
                }
            }
        }
        let order = if let Some(order) = previous.and_then(|p| p.get("order")) {
            order.clone()
        } else {
            self.next_order += 1;
            json!(self.next_order - 1)
        };
        tool.insert("order".to_owned(), order);
        let text = event
            .get("text")
            .or_else(|| previous.and_then(|p| p.get("text")))
            .cloned()
            .unwrap_or_else(|| json!(""));
        tool.insert("text".to_owned(), text);
        tool.insert(
            "notRun".to_owned(),
            event.get("notRun").cloned().unwrap_or(Value::Null),
        );
        let failed_now = failed == Some(Value::Bool(true));
        let status = if kind == "tool.completed" {
            if failed_now { "failed" } else { "completed" }
        } else {
            "running"
        };
        tool.insert("status".to_owned(), json!(status));
        let mut tool = Value::Object(tool);
        let display = self.tool_display(&tool, &id, replaces_result, stopped, displays);
        if let Some(map) = tool.as_object_mut() {
            map.insert("display".to_owned(), display);
            spill_tool(map, &mut self.assets, kind == "tool.completed")?;
        }
        let mut shown = public_tool(&tool);
        self.put_tool(&id, tool);
        if let Some(map) = shown.as_object_mut() {
            map.insert("type".to_owned(), json!(kind));
            if let Some(failed) = failed {
                map.insert("failed".to_owned(), failed);
            }
        }
        Ok(shown)
    }

    /// `toolDisplay`: the display after an event, rebuilt when the event carried a result or the call finished.
    fn tool_display(
        &self,
        tool: &Value,
        id: &str,
        replaced: bool,
        stopped: bool,
        displays: &dyn ToolDisplays,
    ) -> Value {
        mark_stopped(
            self.rebuilt_display(tool, id, replaced, stopped, displays),
            stopped,
        )
    }

    fn rebuilt_display(
        &self,
        tool: &Value,
        id: &str,
        replaced: bool,
        stopped: bool,
        displays: &dyn ToolDisplays,
    ) -> Value {
        let status = str_at(tool, "status").unwrap_or("running");
        if !replaced
            && status == "running"
            && let Some(display) = tool.get("display")
        {
            return display.clone();
        }
        let name = str_at(tool, "toolName").unwrap_or("");
        let source = self.tool_sources.map.get(id);
        let hint = str_at(tool, "hint");
        let text = text_of(tool);
        let own = {
            let mut input = Map::new();
            input.insert("toolName".to_owned(), json!(name));
            input.insert(
                "args".to_owned(),
                tool.get("arguments").cloned().unwrap_or_else(|| json!({})),
            );
            if let Some(source) = source.filter(|source| !source.projected) {
                input.insert("result".to_owned(), source.value.clone());
            }
            input.insert("status".to_owned(), json!(status));
            displays.display(name, &Value::Object(input))
        };
        let mut display = build_display(own, name, &text, status, hint);
        if source.is_some_and(|source| source.projected) {
            // A projected result keeps the renderer's argument-only metadata; the projection gives outcome and blocks.
            let generic = generic_display(name, hint, str_at(tool, "text").unwrap_or(""), status);
            let mut kept = Map::new();
            for key in [
                "title", "summary", "meta", "subjects", "reason", "kind", "preface",
            ] {
                if let Some(value) = display.get(key) {
                    kept.insert(key.to_owned(), value.clone());
                }
            }
            for key in ["blocks", "outcome"] {
                if let Some(value) = generic.get(key) {
                    kept.insert(key.to_owned(), value.clone());
                }
            }
            display = Value::Object(kept);
        }
        let own_text = str_at(tool, "text").unwrap_or("");
        if display.get("outcome").is_some() || status != "failed" || own_text.is_empty() {
            return display;
        }
        let mut shown = display;
        let mut outcome = Map::new();
        outcome.insert("text".to_owned(), json!(own_text));
        outcome.insert("tone".to_owned(), json!("error"));
        if stopped || tool.get("notRun") == Some(&Value::Bool(true)) {
            outcome.insert("stopped".to_owned(), json!(true));
        }
        shown["outcome"] = Value::Object(outcome);
        shown
    }

    fn put_tool(&mut self, id: &str, tool: Value) {
        if self.tools.insert(id.to_owned(), tool).is_none() {
            self.tool_order.push(id.to_owned());
        }
    }

    /// The tools in the order the transcript first saw them, as views read them.
    pub fn tools(&self) -> impl Iterator<Item = Value> + '_ {
        self.tool_rows().map(public_tool)
    }

    /// Filter on ownership and order before copying potentially large result bodies.
    pub(crate) fn tool_rows(&self) -> impl DoubleEndedIterator<Item = &Value> {
        self.tool_order.iter().filter_map(|id| self.tools.get(id))
    }

    /// Whether the tool already shows the result the tool-result `message` carries (`showsToolResult`).
    fn shows_result(&self, id: &str, message: &Value, name: &str) -> bool {
        let (Some(tool), Some(source)) = (self.tools.get(id), self.tool_sources.map.get(id)) else {
            return false;
        };
        if source.streaming || source.owner != name || str_at(tool, "toolName") != Some(name) {
            return false;
        }
        let failed = message.get("isError") == Some(&Value::Bool(true));
        if str_at(tool, "status") != Some(if failed { "failed" } else { "completed" }) {
            return false;
        }
        if let Some(duration) = message.get("durationMs").filter(|n| n.is_number())
            && tool.get("durationMs") != Some(duration)
        {
            return false;
        }
        if (source.value.get("isError") == Some(&Value::Bool(true))) != failed {
            return false;
        }
        [
            "content",
            "structuredContent",
            "details",
            "usage",
            "progress",
        ]
        .iter()
        .all(|member| source.value.get(*member) == message.get(*member))
    }

    /// `restoreTools`: a finished message announces its tool calls, and a tool-result message completes its tool.
    pub fn restore_tools(
        &mut self,
        message: &Value,
        source: &Value,
        displays: &dyn ToolDisplays,
    ) -> Result<(), Unported> {
        let id = str_at(message, "id").unwrap_or("").to_owned();
        let calls: Vec<Value> = source
            .get("content")
            .and_then(Value::as_array)
            .map(|blocks| {
                blocks
                    .iter()
                    .filter(|block| str_at(block, "type") == Some("toolCall"))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        for block in normalize_content(Some(&Value::Array(calls)), &id, &mut self.assets, false)? {
            if str_at(&block, "type") != Some("toolCall") {
                continue;
            }
            let call = str_at(&block, "toolCallId").unwrap_or("").to_owned();
            let status = self
                .tools
                .get(&call)
                .and_then(|tool| str_at(tool, "status"))
                .map(str::to_owned);
            let finished = matches!(status.as_deref(), Some("completed" | "failed"));
            let stop = if finished {
                None
            } else {
                stopped_tool_text(str_at(source, "stopReason"))
            };
            let mut event = Map::new();
            event.insert(
                "type".to_owned(),
                json!(if finished || stop.is_some() {
                    "tool.completed"
                } else {
                    "tool.started"
                }),
            );
            event.insert(
                "failed".to_owned(),
                json!(status.as_deref() == Some("failed") || stop.is_some()),
            );
            if let Some(text) = stop {
                event.insert("text".to_owned(), json!(text));
                event.insert("stopped".to_owned(), json!(true));
                if str_at(source, "stopReason") == Some("error") {
                    event.insert("notRun".to_owned(), json!(true));
                }
            }
            event.insert("toolCallId".to_owned(), json!(call));
            event.insert("toolName".to_owned(), block["name"].clone());
            event.insert("arguments".to_owned(), block["arguments"].clone());
            event.insert("messageId".to_owned(), json!(id));
            self.accept_tool(&Value::Object(event), displays)?;
        }
        if str_at(source, "role") == Some("toolResult")
            && let Some(call) = str_at(source, "toolCallId")
        {
            let name = str_at(source, "toolName").unwrap_or("unknown").to_owned();
            // The tool's end event already normalized this result: the message that records it changes nothing.
            if self.shows_result(call, source, &name) {
                return Ok(());
            }
            let mut event = Map::new();
            event.insert("type".to_owned(), json!("tool.completed"));
            event.insert("toolCallId".to_owned(), json!(call));
            event.insert("toolName".to_owned(), json!(name));
            event.insert(
                "failed".to_owned(),
                json!(source.get("isError") == Some(&Value::Bool(true))),
            );
            let call = call.to_owned();
            event.extend(self.tool_data(source, &call, &name, false, displays)?);
            self.accept_tool(&Value::Object(event), displays)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod hint_tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_step_sequence_joins_with_the_glyph_set_arrow() {
        let args = json!({ "plan": { "steps": [
            { "op": "open", "ref": "a" }, { "op": "click", "selector": "b" }
        ] } });
        assert_eq!(tool_hint(&args, HintGlyphs::UNICODE), "open a → click b");
        assert_eq!(tool_hint(&args, HintGlyphs::ASCII), "open a -> click b");
    }

    #[test]
    fn a_clipped_hint_ends_with_the_glyph_set_ellipsis() {
        let args = json!({ "command": "x".repeat(200) });
        let unicode = tool_hint(&args, HintGlyphs::UNICODE);
        let ascii = tool_hint(&args, HintGlyphs::ASCII);
        assert!(unicode.ends_with('…') && unicode.chars().count() <= 80);
        assert!(ascii.ends_with("...") && ascii.is_ascii() && ascii.chars().count() <= 80);
    }
}

#[cfg(test)]
mod stopped_tests {
    use super::*;

    #[test]
    fn interruption_wording_is_recognised_once_in_the_host() {
        for text in [
            "aborted",
            "Error: This operation was aborted",
            "MCP request aborted",
            "operation aborted",
            "Interrupted by user",
            "Cancelled",
            "stopped",
            "Not run: the model response failed",
        ] {
            assert!(is_stopped_text(text), "{text}");
        }
        for text in ["stoppedx", "exit 1", "abort", "not running"] {
            assert!(!is_stopped_text(text), "{text}");
        }
    }

    #[test]
    fn only_a_failed_outcome_is_flagged_stopped() {
        let flagged = mark_stopped(
            json!({"outcome": {"text": "Operation aborted", "tone": "error"}}),
            false,
        );
        assert_eq!(flagged["outcome"]["stopped"], json!(true));
        let structural = mark_stopped(
            json!({"outcome": {"text": "custom cancel message", "tone": "error"}}),
            true,
        );
        assert_eq!(structural["outcome"]["stopped"], json!(true));
        let ok = mark_stopped(json!({"outcome": {"text": "aborted the plan"}}), false);
        assert!(ok["outcome"].get("stopped").is_none());
        let failed = mark_stopped(
            json!({"outcome": {"text": "exit 1", "tone": "error"}}),
            false,
        );
        assert!(failed["outcome"].get("stopped").is_none());
        let success = mark_stopped(
            json!({"outcome": {"text": "3 files", "tone": "success"}}),
            true,
        );
        assert!(success["outcome"].get("stopped").is_none());
        let untoned = mark_stopped(json!({"outcome": {"text": "Operation aborted"}}), true);
        assert_eq!(untoned["outcome"]["stopped"], json!(true));
    }

    #[test]
    fn aborted_response_tool_gets_structural_stopped_outcome() {
        struct NoDisplays;
        impl ToolDisplays for NoDisplays {
            fn display(&self, _tool_name: &str, _input: &Value) -> Option<Result<Value, String>> {
                None
            }
        }

        let mut transcript = Transcript::default();
        let message = json!({ "id": "m1" });
        let source = json!({
            "role": "assistant",
            "stopReason": "aborted",
            "content": [{
                "type": "toolCall",
                "id": "call_1",
                "name": "bash",
                "arguments": { "command": "sleep 10" }
            }]
        });
        transcript
            .restore_tools(&message, &source, &NoDisplays)
            .expect("restore aborted tool");
        let tools: Vec<Value> = transcript.tools().collect();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["status"], json!("failed"));
        assert_eq!(tools[0]["display"]["outcome"]["stopped"], json!(true));
        assert!(tools[0].get("stopped").is_none());
    }
}

#[cfg(test)]
mod live_tail_tests {
    use super::*;

    /// Counts asset requests; the live tail must make none.
    #[derive(Default)]
    struct Counted(usize);
    impl Assets for Counted {
        fn put(
            &mut self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&str>,
            _: Option<&str>,
        ) -> Result<Value, AssetError> {
            self.0 += 1;
            Ok(json!({ "id": format!("asset-{}", self.0) }))
        }
    }

    fn oversized() -> Map<String, Value> {
        let blocks: Vec<Value> = (0..70)
            .map(|at| json!({ "type": "text", "text": format!("line-{at}:{}", "o".repeat(1000)) }))
            .collect();
        let mut data = Map::new();
        data.insert("content".to_owned(), Value::Array(blocks));
        data.insert("details".to_owned(), json!({ "rows": 1 }));
        data.insert(
            "text".to_owned(),
            json!(format!("head{}end", "x".repeat(20_000))),
        );
        data
    }

    #[test]
    fn oversized_progress_keeps_the_live_tail_inline() {
        let mut assets = Counted::default();
        let mut data = oversized();
        spill_data(&mut data, "t", &mut assets, true).expect("spill");
        assert_eq!(assets.0, 0);
        let text = data["text"].as_str().unwrap_or("");
        assert!(
            text.starts_with(LIVE_TAIL_MARK) && text.ends_with("xend"),
            "{text:.60}"
        );
        assert_eq!(
            text.encode_utf16().count(),
            LIVE_TAIL_MARK.encode_utf16().count() + LIVE_TAIL_CHARS
        );
        assert_eq!(
            data["content"],
            json!([{ "id": "tool:t:tail", "type": "text", "text": text }])
        );
        assert!(data.get("details").is_none() && data.get("full").is_none());
        assert!(utf16_len(&to_js_json(&Value::Object(data))) <= TOOL_CHARS);
    }

    #[test]
    fn a_completed_result_still_spills_whole() {
        let mut assets = Counted::default();
        let mut data = oversized();
        spill_data(&mut data, "t", &mut assets, false).expect("spill");
        assert_eq!(assets.0, 1);
        assert_eq!(data["text"], json!("[Full tool result available]"));
        assert!(data.get("full").is_some());
    }

    #[test]
    fn the_tail_never_starts_inside_a_surrogate_pair() {
        // 80,001 units: a 16,000-unit tail would start on the low half of a pair.
        let text = format!("{}z", "\u{1F600}".repeat(40_000));
        let tail = live_tail(&text);
        let body = tail.strip_prefix(LIVE_TAIL_MARK).unwrap_or("");
        assert_eq!(body.encode_utf16().count(), LIVE_TAIL_CHARS - 1);
        assert!(body.starts_with('\u{1F600}') && !body.contains('\u{FFFD}'));
    }
}
