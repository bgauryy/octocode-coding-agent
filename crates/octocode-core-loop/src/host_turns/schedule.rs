//! Which calls of one message may run together (`agent-loop/tool-schedule.ts`): a shared call starts once the last
//! exclusive call before it ended; an exclusive call starts once every earlier call ended and holds back every later
//! one. A call that fails or is dropped releases the calls behind it like a finished one.

use tokio::sync::watch;

/// A call's place in the schedule: wait for it to be this call's turn, run, then `finish`.
pub(crate) struct Slot {
    deps: Vec<watch::Receiver<bool>>,
    done: watch::Sender<bool>,
}

impl Slot {
    pub(crate) async fn wait(&mut self) {
        for dep in &mut self.deps {
            // A dependency that was dropped without finishing counts as ended.
            let _ = dep.wait_for(|ended| *ended).await;
        }
    }

    pub(crate) fn finish(self) {
        let _ = self.done.send(true);
    }
}

#[derive(Default)]
pub(crate) struct ToolSchedule {
    last_exclusive: Option<watch::Receiver<bool>>,
    shared_since_exclusive: Vec<watch::Receiver<bool>>,
}

impl ToolSchedule {
    /// Adds the next call, in call order.
    pub(crate) fn add(&mut self, exclusive: bool) -> Slot {
        let (done, ended) = watch::channel(false);
        let mut deps: Vec<watch::Receiver<bool>> = self.last_exclusive.iter().cloned().collect();
        if exclusive {
            deps.append(&mut self.shared_since_exclusive);
            self.last_exclusive = Some(ended);
        } else {
            self.shared_since_exclusive.push(ended);
        }
        Slot { deps, done }
    }
}
