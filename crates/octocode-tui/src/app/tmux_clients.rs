//! Kitty images after a tmux detach and re-attach. tmux keeps the placeholder cells and redraws them for a client that
//! attaches later, but that client never received the uploads behind them, so the images stay blank. tmux sends the pane
//! a focus-in on attach (and on every pane or window switch); on one, `list-clients` is asked off the event loop, and
//! when it names a client not seen at the previous check, or cannot answer, every image is uploaded again. A pane
//! switch with the same clients uploads nothing.

use std::collections::HashSet;

/// What the checks have seen: the clients of the last answered check, and whether one is still running.
#[derive(Debug, Default)]
pub struct ClientWatch {
    known: Option<HashSet<String>>,
    checking: bool,
}

impl ClientWatch {
    /// A focus-in: whether to start a check (one at a time).
    pub fn begin(&mut self) -> bool {
        !std::mem::replace(&mut self.checking, true)
    }

    /// The answer of a check (`None`: tmux could not answer): whether the images must be uploaded again. The first
    /// check has nothing to compare with and uploads.
    pub fn finish(&mut self, clients: Option<Vec<String>>) -> bool {
        self.checking = false;
        let seen = clients.map(|clients| clients.into_iter().collect::<HashSet<_>>());
        let upload = match (&seen, &self.known) {
            (Some(now), Some(before)) => !now.is_subset(before),
            _ => true,
        };
        self.known = seen;
        upload
    }
}

/// The clients attached to this pane's session, one `pid created` entry each. `None` outside tmux, when tmux does not
/// answer in time, or when it fails. Blocks for at most the query timeout: call it from a blocking task.
pub fn list_clients() -> Option<Vec<String>> {
    let pane = std::env::var("TMUX_PANE")
        .ok()
        .filter(|pane| !pane.is_empty());
    let mut args = vec!["list-clients"];
    if let Some(pane) = pane.as_deref() {
        args.extend(["-t", pane]);
    }
    args.extend(["-F", "#{client_pid} #{client_created}"]);
    let answer = crate::terminal::caps::tmux_query(&args)?;
    Some(
        answer
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_string)
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clients(names: &[&str]) -> Option<Vec<String>> {
        Some(names.iter().map(|name| (*name).to_string()).collect())
    }

    #[test]
    fn the_first_check_uploads_and_a_pane_switch_with_the_same_clients_does_not() {
        let mut watch = ClientWatch::default();
        assert!(watch.begin());
        assert!(
            watch.finish(clients(&["10 1"])),
            "nothing to compare with yet"
        );
        assert!(watch.begin());
        assert!(!watch.finish(clients(&["10 1"])), "same clients: nothing");
    }

    #[test]
    fn a_client_not_seen_before_uploads_again_and_a_detach_alone_does_not() {
        let mut watch = ClientWatch::default();
        watch.begin();
        watch.finish(clients(&["10 1", "11 2"]));
        watch.begin();
        assert!(!watch.finish(clients(&["10 1"])), "a client left");
        watch.begin();
        assert!(
            watch.finish(clients(&["10 1", "12 3"])),
            "a client attached"
        );
        watch.begin();
        assert!(!watch.finish(clients(&["12 3"])));
    }

    #[test]
    fn a_failed_query_uploads_and_the_next_answer_is_compared_with_nothing() {
        let mut watch = ClientWatch::default();
        watch.begin();
        watch.finish(clients(&["10 1"]));
        watch.begin();
        assert!(watch.finish(None), "tmux could not answer");
        watch.begin();
        assert!(
            watch.finish(clients(&["10 1"])),
            "no known set after a failure"
        );
    }

    #[test]
    fn one_check_runs_at_a_time_and_an_answer_frees_the_slot() {
        let mut watch = ClientWatch::default();
        assert!(watch.begin());
        assert!(!watch.begin(), "a check is running");
        watch.finish(clients(&["10 1"]));
        assert!(watch.begin());
    }
}
