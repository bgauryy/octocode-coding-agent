//! The file tool's edit engine for the TypeScript host (`core/tools/edit-diff.ts` binds it). Strings cross as UTF-16
//! so offsets are the host's own.

use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;
use octocode_core_tools::edit_engine::{self, Edit, Replacement};

/// One edit as the file tool sends it.
#[napi(object)]
pub struct EngineEditJs {
    pub old_text: Utf16String,
    pub new_text: Utf16String,
    pub replace_all: Option<bool>,
}

/// A matched span of the LF-normalized content and its replacement (UTF-16 offsets).
#[napi(object)]
pub struct EngineReplacementJs {
    pub edit_index: u32,
    pub match_index: u32,
    pub match_length: u32,
    pub new_text: Utf16String,
}

/// The edits applied, or the refusal text in `error`.
#[napi(object)]
pub struct EngineAppliedJs {
    pub new_content: Option<Utf16String>,
    pub replacements: Option<Vec<EngineReplacementJs>>,
    pub error: Option<String>,
}

fn unit_count(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

fn replacement_in(replacement: EngineReplacementJs) -> Replacement {
    Replacement {
        edit_index: replacement.edit_index as usize,
        match_index: replacement.match_index as usize,
        match_length: replacement.match_length as usize,
        new_text: replacement.new_text.to_vec(),
    }
}

/// Apply `edits` to LF-normalized `content`; the result, or the refusal text.
#[napi]
pub fn file_apply_edits(
    content: Utf16String,
    edits: Vec<EngineEditJs>,
    path: String,
) -> EngineAppliedJs {
    let edits: Vec<Edit> = edits
        .into_iter()
        .map(|edit| Edit {
            old_text: edit.old_text.to_vec(),
            new_text: edit.new_text.to_vec(),
            replace_all: edit.replace_all == Some(true),
        })
        .collect();
    match edit_engine::apply_edits(&content, &edits, &path) {
        Ok(applied) => EngineAppliedJs {
            new_content: Some(applied.new_content.into()),
            replacements: Some(
                applied
                    .replacements
                    .into_iter()
                    .map(|replacement| EngineReplacementJs {
                        edit_index: unit_count(replacement.edit_index),
                        match_index: unit_count(replacement.match_index),
                        match_length: unit_count(replacement.match_length),
                        new_text: replacement.new_text.into(),
                    })
                    .collect(),
            ),
            error: None,
        },
        Err(error) => EngineAppliedJs {
            new_content: None,
            replacements: None,
            error: Some(error),
        },
    }
}

/// Write replacements matched in the LF-normalized text into `original`, keeping its line endings.
#[napi]
pub fn file_apply_to_original(
    original: Utf16String,
    replacements: Vec<EngineReplacementJs>,
) -> Utf16String {
    let replacements: Vec<Replacement> = replacements.into_iter().map(replacement_in).collect();
    edit_engine::apply_to_original(&original, &replacements).into()
}

/// All non-overlapping matches of `old_text` in LF-normalized `content`; exact spelling wins over quote-only.
#[napi]
pub fn file_find_all_occurrences(content: Utf16String, old_text: Utf16String) -> Vec<u32> {
    edit_engine::find_all_occurrences(&content, &old_text)
        .into_iter()
        .map(unit_count)
        .collect()
}
