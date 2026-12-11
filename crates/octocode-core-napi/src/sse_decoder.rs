//! Server-sent event framing for the JavaScript hosts: a network chunk goes in, the events it completed come out.

use napi::Error;
use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;
use octocode_core_ai::sse::{SseDecoder, SseEvent};

/// One dispatched event.
#[napi(object)]
pub struct NapiSseEvent {
    /// The `event` field; absent for the default type.
    pub event: Option<String>,
    /// The `data` lines joined with a newline.
    pub data: String,
    pub id: Option<String>,
    /// Milliseconds, as a double (JavaScript numbers hold every value a valid field can carry here).
    pub retry: Option<f64>,
}

impl From<SseEvent> for NapiSseEvent {
    fn from(event: SseEvent) -> Self {
        Self {
            event: event.event,
            data: event.data,
            id: event.id,
            #[allow(clippy::cast_precision_loss)]
            retry: event.retry.map(|ms| ms as f64),
        }
    }
}

/// An incremental decoder of one event stream, bounded at 16 MiB held for one event.
#[napi]
pub struct NapiSseDecoder {
    inner: SseDecoder,
}

#[napi]
impl NapiSseDecoder {
    #[napi(constructor)]
    #[must_use]
    pub fn new() -> Self {
        Self {
            inner: SseDecoder::new(),
        }
    }

    /// The events one whole network chunk completes. Throws once the held text passes the bound.
    #[napi]
    pub fn push(&mut self, chunk: Uint8Array) -> napi::Result<Vec<NapiSseEvent>> {
        self.inner
            .push(&chunk)
            .map(|events| events.into_iter().map(Into::into).collect())
            .map_err(|error| Error::from_reason(error.to_string()))
    }

    /// The event an unterminated final frame holds, once the stream ended.
    #[napi]
    pub fn finish(&mut self) -> Option<NapiSseEvent> {
        self.inner.finish().map(Into::into)
    }
}

impl Default for NapiSseDecoder {
    fn default() -> Self {
        Self::new()
    }
}
