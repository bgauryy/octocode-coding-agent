//! The application projection: what every view of a session reads, as `packages/contracts/src/application.ts`
//! defines it. Values are `serde_json::Value` in the contract's key order, encoded as `JSON.stringify` writes them
//! (`octocode_core_session::js_json`), so a frame is byte for byte the frame the TypeScript projection wrote.
//!
//! - `text`: display text bounds (`previewText`, `keepEnds`, a message's text), measured in UTF-16 units as JS is.
//! - `normalize`: a session message or content block in its displayed form.
//! - `identity`: the id a transcript gives a message.
//! - `redact`: secret redaction of every string a view reads.
//! - `assets`: display assets in memory.
//! - `follow`: how an update extends a streamed message.
//! - `transcript`: messages and the events that change them.
//! - `wire`: the redacted, append-only events views read.
//! - `projection`: session events in, listener events and encoded frames out.

pub mod activities;
pub mod assets;
pub mod context;
pub mod credential;
pub mod follow;
pub mod identity;
pub mod normalize;
pub mod projection;
pub mod redact;
pub mod sanitize;
pub mod state;
pub mod summary;
pub mod text;
pub mod tools;
pub mod transcript;
pub mod wire;

#[cfg(test)]
mod corpus_tests;
#[cfg(test)]
mod follow_tests;
