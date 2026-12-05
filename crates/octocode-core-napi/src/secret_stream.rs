//! Redaction of text that arrives in pieces (model deltas, a child's stderr), for the JavaScript hosts.

use napi_derive::napi;
use octocode_core_session::secret_stream;

/// What one piece of a stream made of the held text.
#[napi(object)]
pub struct SecretStreamPush {
    /// The redacted text that became stable; absent once the held text passed the limit.
    pub released: Option<String>,
    /// The text still held back.
    pub pending: String,
}

/// `pending` followed by `piece`: the redacted text this makes stable and the new held text. The credential values
/// registered with `setSessionSecretValues` are removed too.
#[napi]
#[must_use]
pub fn secret_stream_push(pending: String, piece: String, limit: u32) -> SecretStreamPush {
    let step = secret_stream::push(&pending, &piece, limit as usize);
    SecretStreamPush {
        released: step.released,
        pending: step.pending,
    }
}

/// The held text, redacted, when no more text follows.
#[napi]
#[must_use]
pub fn secret_stream_flush(pending: String) -> String {
    secret_stream::flush(&pending)
}
