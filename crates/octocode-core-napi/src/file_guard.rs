//! The file guard for the TypeScript file tool (`files/tool/guard.ts` binds it): one handle per agent session.

use napi::bindgen_prelude::{Buffer, Function};
use napi_derive::napi;
use octocode_core_policy::file_guard::{
    self, ContextRead, FileGuard, FileMutationMode, FileStat, Inspection, KnownContent, LineRange,
    Reader,
};
use std::path::Path;

fn err(message: impl Into<String>) -> napi::Error {
    napi::Error::from_reason(message.into())
}

/// A digest and byte size the caller already knows.
#[napi(object)]
pub struct KnownContentJs {
    pub sha256: String,
    pub size: f64,
}

/// An inclusive, 1-based range of lines; `last` absent (or not finite) when it ran to the end of the file.
#[napi(object)]
#[derive(Clone, Copy)]
pub struct LineRangeJs {
    pub first: f64,
    pub last: Option<f64>,
}

/// A file's stat as Node's `fs.Stats` spells it.
#[napi(object)]
#[derive(Clone, Copy)]
pub struct FileStatJs {
    pub mtime_ms: f64,
    pub ctime_ms: f64,
    pub size: f64,
    pub ino: f64,
    pub mode: u32,
}

/// What `inspect` found; mirrors `Inspection` in `octocode_core_policy::file_guard`.
#[napi(object)]
pub struct InspectionJs {
    pub refusal: Option<String>,
    pub current: Option<FileStatJs>,
    pub expected: Option<String>,
    pub lines: Option<Vec<LineRangeJs>>,
    pub stale: Option<bool>,
    pub unread: Option<bool>,
    pub by: Option<String>,
}

/// What the bytes about to change say against an inspection.
#[napi(object)]
pub struct JudgementJs {
    pub changed: bool,
    pub refusal: Option<String>,
}

/// The reader refusals name: `bash`, or an MCP server's reader tool (`mcp: true`).
#[napi(object)]
pub struct ReaderJs {
    pub name: String,
    pub mcp: bool,
}

/// One file the context shows, for `restore`.
#[napi(object)]
pub struct ContextReadJs {
    pub file: String,
    pub at: f64,
    pub partial: Option<bool>,
    pub lines: Option<Vec<LineRangeJs>>,
}

/// One edit anchor for `lostAnchor`.
#[napi(object)]
pub struct AnchorJs {
    pub old_text: String,
    pub replace_all: Option<bool>,
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn whole(value: f64, what: &str) -> napi::Result<u64> {
    if value.is_finite() && value >= 0.0 && value.fract() == 0.0 {
        Ok(value as u64)
    } else {
        Err(err(format!("{what} must be a non-negative integer")))
    }
}

pub(crate) fn range_in(range: LineRangeJs) -> napi::Result<LineRange> {
    Ok(LineRange {
        first: whole(range.first, "first line")?,
        last: match range.last {
            Some(last) if last.is_finite() => Some(whole(last, "last line")?),
            _ => None,
        },
    })
}

#[allow(clippy::cast_precision_loss)]
fn range_out(range: LineRange) -> LineRangeJs {
    LineRangeJs {
        first: range.first as f64,
        last: range.last.map(|last| last as f64),
    }
}

pub(crate) fn known_in(known: Option<KnownContentJs>) -> napi::Result<Option<KnownContent>> {
    known
        .map(|known| {
            Ok(KnownContent {
                sha256: known.sha256,
                size: whole(known.size, "size")?,
            })
        })
        .transpose()
}

pub(crate) fn mode_in(mode: &str) -> napi::Result<FileMutationMode> {
    FileMutationMode::parse(mode).ok_or_else(|| err(format!("unknown mutation mode: {mode}")))
}

pub(crate) fn reader_in(reader: ReaderJs) -> Reader {
    if reader.mcp {
        Reader::Mcp(reader.name)
    } else {
        Reader::Bash
    }
}

#[allow(clippy::cast_precision_loss)]
pub(crate) fn inspection_out(inspection: Inspection) -> InspectionJs {
    InspectionJs {
        refusal: inspection.refusal,
        current: inspection.current.map(|stat| FileStatJs {
            mtime_ms: stat.mtime_ms,
            ctime_ms: stat.ctime_ms,
            size: stat.size as f64,
            ino: stat.ino as f64,
            mode: stat.mode,
        }),
        expected: inspection.expected,
        lines: inspection
            .lines
            .map(|lines| lines.into_iter().map(range_out).collect()),
        stale: inspection.stale.then_some(true),
        unread: inspection.unread.then_some(true),
        by: inspection.by,
    }
}

pub(crate) fn inspection_in(inspection: &InspectionJs) -> napi::Result<Inspection> {
    Ok(Inspection {
        refusal: inspection.refusal.clone(),
        current: inspection
            .current
            .map(|stat| -> napi::Result<FileStat> {
                Ok(FileStat {
                    mtime_ms: stat.mtime_ms,
                    ctime_ms: stat.ctime_ms,
                    size: whole(stat.size, "size")?,
                    ino: whole(stat.ino, "ino")?,
                    mode: stat.mode,
                })
            })
            .transpose()?,
        expected: inspection.expected.clone(),
        lines: inspection
            .lines
            .as_ref()
            .map(|lines| lines.iter().copied().map(range_in).collect())
            .transpose()?,
        stale: inspection.stale == Some(true),
        unread: inspection.unread == Some(true),
        by: inspection.by.clone(),
    })
}

/// Who last changed the file, from the host's callback: a sentence with a leading space, or empty. A callback that
/// throws or answers nothing names no one.
fn modifier_note(modified_by: Option<&Function<(), Option<String>>>) -> String {
    modified_by
        .and_then(|callback| callback.call(()).ok().flatten())
        .filter(|text| !text.is_empty())
        .map_or_else(String::new, |text| format!(" {text}"))
}

/// One agent session's file guard.
#[napi]
pub struct FileGuardHandle {
    pub(crate) inner: FileGuard,
}

impl Default for FileGuardHandle {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl FileGuardHandle {
    #[napi(constructor)]
    #[must_use]
    pub fn new() -> Self {
        Self {
            inner: FileGuard::new(),
        }
    }

    #[napi]
    pub fn set_reader(&mut self, reader: ReaderJs) {
        self.inner.set_reader(reader_in(reader));
    }

    #[napi]
    pub fn record(
        &mut self,
        file: String,
        known: Option<KnownContentJs>,
        partial: Option<bool>,
        lines: Option<LineRangeJs>,
    ) -> napi::Result<()> {
        let known = known_in(known)?;
        let lines = lines.map(range_in).transpose()?;
        self.inner.record(
            Path::new(&file),
            known.as_ref(),
            partial.unwrap_or(false),
            lines,
        );
        Ok(())
    }

    /// After the file tool's own edit; `before` (the bytes it changed) and `after` (the text it wrote) link the edit
    /// into the line map anchored edits follow.
    #[napi]
    pub fn edited(
        &mut self,
        file: String,
        known: Option<KnownContentJs>,
        line_delta: Option<i64>,
        before: Option<Buffer>,
        after: Option<String>,
    ) -> napi::Result<()> {
        let known = known_in(known)?;
        let link = match (&known, before, after) {
            (Some(known), Some(before), Some(after)) => Some(file_guard::own_edit(
                &file_guard::sha256_hex(&before),
                &known.sha256,
                &before,
                &after,
            )),
            _ => None,
        };
        self.inner
            .edited(Path::new(&file), known.as_ref(), line_delta, link);
        Ok(())
    }

    #[napi]
    pub fn stale(&mut self, file: String) {
        self.inner.stale(Path::new(&file));
    }

    #[napi]
    pub fn forget(&mut self, file: String) {
        self.inner.forget(Path::new(&file));
    }

    #[napi]
    pub fn restore(&mut self, in_context: Vec<ContextReadJs>) -> napi::Result<()> {
        let reads = in_context
            .into_iter()
            .map(|read| {
                Ok(ContextRead {
                    file: read.file.into(),
                    at: read.at,
                    partial: read.partial == Some(true),
                    lines: read
                        .lines
                        .unwrap_or_default()
                        .into_iter()
                        .map(range_in)
                        .collect::<napi::Result<_>>()?,
                })
            })
            .collect::<napi::Result<Vec<_>>>()?;
        self.inner.restore(&reads);
        Ok(())
    }

    #[napi]
    pub fn whole_read_digest(&self, file: String) -> Option<String> {
        self.inner.whole_read_digest(Path::new(&file))
    }

    #[napi]
    #[allow(clippy::cast_precision_loss)]
    pub fn own_line(&self, file: String, digest: String, line: f64) -> napi::Result<Option<f64>> {
        Ok(self
            .inner
            .own_line(Path::new(&file), &digest, whole(line, "line")?)
            .map(|line| line as f64))
    }

    /// The refusal of a change by stat alone, or what the caller's read must still match. `reserved`: another agent's
    /// reservation of the file, which refuses first.
    #[napi]
    pub fn inspect(
        &self,
        file: String,
        mode: String,
        display: String,
        reserved: Option<String>,
        modified_by: Option<Function<(), Option<String>>>,
    ) -> napi::Result<InspectionJs> {
        let mode = mode_in(&mode)?;
        if let Some(reserved) = reserved.filter(|text| !text.is_empty()) {
            return Ok(inspection_out(Inspection {
                refusal: Some(reserved),
                ..Inspection::default()
            }));
        }
        let mut modifier = || modifier_note(modified_by.as_ref());
        Ok(inspection_out(self.inner.inspect(
            Path::new(&file),
            mode,
            &display,
            &mut modifier,
        )))
    }

    /// `inspect`, then the content check over the file's bytes now.
    #[napi]
    pub fn check(
        &self,
        file: String,
        mode: String,
        display: String,
        reserved: Option<String>,
        modified_by: Option<Function<(), Option<String>>>,
    ) -> napi::Result<Option<String>> {
        let mode = mode_in(&mode)?;
        if let Some(reserved) = reserved.filter(|text| !text.is_empty()) {
            return Ok(Some(reserved));
        }
        let mut modifier = || modifier_note(modified_by.as_ref());
        Ok(self
            .inner
            .check(Path::new(&file), mode, &display, &mut modifier))
    }
}

/// The content check of bytes the caller read (`data`, digest `checked`) against `inspection`.
#[napi]
pub fn file_judge_change(
    display: String,
    mode: String,
    inspection: InspectionJs,
    reader: ReaderJs,
    data: Option<Buffer>,
    checked: Option<String>,
) -> napi::Result<JudgementJs> {
    let judged = file_guard::judge_change(
        &display,
        mode_in(&mode)?,
        &inspection_in(&inspection)?,
        data.as_deref(),
        checked.as_deref(),
        &reader_in(reader),
    );
    Ok(JudgementJs {
        changed: judged.changed,
        refusal: judged.refusal,
    })
}

/// Why an edit's anchors no longer fit `content`, or nothing when each still matches.
#[napi]
pub fn file_lost_anchor(
    display: String,
    edits: Vec<AnchorJs>,
    content: String,
    reader: ReaderJs,
    by: Option<String>,
    unread: Option<bool>,
) -> Option<String> {
    let edits: Vec<(String, bool)> = edits
        .into_iter()
        .map(|edit| (edit.old_text, edit.replace_all == Some(true)))
        .collect();
    file_guard::lost_anchor(
        &display,
        &edits,
        &content,
        &reader_in(reader),
        by.as_deref().unwrap_or(""),
        unread == Some(true),
    )
}

/// The refusal of a write or delete over bytes that changed since the read.
#[napi]
#[must_use]
pub fn file_stale_refusal(display: String, reader: ReaderJs, by: Option<String>) -> String {
    file_guard::stale_refusal(&display, &reader_in(reader), by.as_deref().unwrap_or(""))
}
