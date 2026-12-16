//! The file tool's engine, run by the TypeScript `file` tool through the addon, and the pool's shell cap.
//!
//! The file tool's decisions live here and in `octocode_core_policy::file_guard`: which change is refused, what an edit
//! matches and replaces, the new bytes and the result text. The host keeps the services: the locked atomic write, the
//! checkpoint for /rewind, the ask dialog, hooks and the display diff.

#![cfg_attr(
    not(test),
    warn(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap
    )
)]
#![deny(clippy::print_stdout, clippy::print_stderr)]

pub mod edit_engine;
pub mod shell_semaphore;

#[cfg(test)]
mod engine_parity;
#[cfg(test)]
mod guard_parity;
