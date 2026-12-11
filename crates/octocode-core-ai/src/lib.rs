//! The prompt-cache `PrefixStagger`, the shared cancellation signal and the model policy decisions. Model requests are
//! sent by the TypeScript host through the `model.stream` port, never from here.

#![cfg_attr(
    not(test),
    warn(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap
    )
)]
#![deny(clippy::print_stdout, clippy::print_stderr)]

pub mod cancellation;
pub mod policy;
pub mod sse;
pub mod stagger;
