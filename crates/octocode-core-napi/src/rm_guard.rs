//! The run-time `rm` check for the stand-in of the agent shells (`packages/coding-agent/src/octocode/cli/rm-guard.ts`).

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use octocode_core_policy::rm_guard::{RmPlace, rm_refusal as refusal};
use std::ffi::OsStr;
use std::path::Path;

/// What the shell that started the `rm` said is protected.
#[napi(object)]
pub struct RmGuardFacts {
    pub home: String,
    pub workspace: Option<String>,
    pub own_worktree: Option<String>,
}

/// Why the call is refused; mirrors `RmRefusal` in `octocode_core_policy::rm_guard`.
#[napi(object)]
pub struct RmRefusalJs {
    /// The index of the operand; absent when the operands together are all the visible entries of `root`.
    pub operand: Option<u32>,
    pub root: String,
}

#[cfg(unix)]
fn os_word(bytes: &[u8]) -> napi::Result<&OsStr> {
    use std::os::unix::ffi::OsStrExt;
    Ok(OsStr::from_bytes(bytes))
}

#[cfg(not(unix))]
fn os_word(bytes: &[u8]) -> napi::Result<&OsStr> {
    std::str::from_utf8(bytes)
        .map(OsStr::new)
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

/// Why a recursive `rm` with these words is refused, or null. The words are bytes, since a file name need not be UTF-8;
/// relative ones start from the folder this process runs in, even one that is already deleted.
#[napi]
pub fn rm_refusal(operands: Vec<Buffer>, facts: RmGuardFacts) -> napi::Result<Option<RmRefusalJs>> {
    let words = operands
        .iter()
        .map(|operand| os_word(operand))
        .collect::<napi::Result<Vec<_>>>()?;
    let place = RmPlace {
        cwd: Path::new("."),
        home: &facts.home,
        workspace: facts.workspace.as_deref(),
        own_worktree: facts.own_worktree.as_deref(),
    };
    refusal(&words, &place)
        .map(|found| {
            Ok(RmRefusalJs {
                operand: found
                    .operand
                    .map(u32::try_from)
                    .transpose()
                    .map_err(|error| napi::Error::from_reason(error.to_string()))?,
                root: found.root,
            })
        })
        .transpose()
}
