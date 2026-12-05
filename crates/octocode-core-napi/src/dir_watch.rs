//! Directory watching for change notices: the native watch, filter and settle run in Rust threads, and the host is called
//! once per settled batch of events that passed the filter.

use napi::bindgen_prelude::{Function, Unknown};
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi_derive::napi;
use octocode_core_loop::dir_watch::DirWatcher;
use octocode_core_loop::watch_filter::Passed;
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;

/// One session root's watchers. The callback gets a JSON array of `{path, exists, atMs}` for each settled batch; it
/// does not keep the process alive.
#[napi]
pub struct DirWatch {
    inner: DirWatcher,
}

#[napi]
impl DirWatch {
    #[napi(
        constructor,
        ts_args_type = "root: string, settleMs: number, callback: (events: string) => void"
    )]
    pub fn new(
        root: String,
        settle_ms: u32,
        callback: Function<String, Unknown<'static>>,
    ) -> napi::Result<Self> {
        let tsfn = callback
            .build_threadsafe_function::<String>()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        let sink = Arc::new(move |events: Vec<Passed>| {
            let rows: Vec<_> = events
                .iter()
                .map(|event| {
                    json!({
                        "path": event.path.to_string_lossy(),
                        "exists": event.exists,
                        "atMs": event.at_ms,
                    })
                })
                .collect();
            tsfn.call(
                json!(rows).to_string(),
                ThreadsafeFunctionCallMode::NonBlocking,
            );
        });
        let inner = DirWatcher::start(PathBuf::from(root), u64::from(settle_ms), sink)
            .map_err(napi::Error::from_reason)?;
        Ok(Self { inner })
    }

    /// Watches `dir` (its entries, or every depth with `recursive`); throws when it cannot be watched.
    #[napi]
    pub fn watch(&self, dir: String, recursive: bool) -> napi::Result<()> {
        self.inner
            .watch(PathBuf::from(dir), recursive)
            .map_err(napi::Error::from_reason)
    }

    #[napi]
    pub fn unwatch(&self, dir: String) {
        self.inner.unwatch(PathBuf::from(dir));
    }

    /// The files the session holds: never filtered as noise.
    #[napi]
    pub fn set_held(&self, files: Vec<String>) {
        self.inner
            .set_held(files.into_iter().map(PathBuf::from).collect());
    }

    /// Stops the thread and closes the watchers without waiting for them.
    #[napi]
    pub fn stop(&self) {
        self.inner.stop();
    }
}
