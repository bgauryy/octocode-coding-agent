//! The pool's cap on concurrent tool processes (`min(8, cores)` by default): a tool call the host says launches a
//! process holds one permit from the moment it starts until the host reports it finished and cleaned up.

use std::sync::Arc;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// How many process-launching tool calls the pooled agents of one process may run at once. Clones share permits.
#[derive(Clone, Debug)]
pub struct ShellSemaphore {
    permits: usize,
    slots: Arc<Semaphore>,
}

impl ShellSemaphore {
    #[must_use]
    pub fn new(permits: usize) -> Self {
        let permits = permits.max(1);
        Self {
            permits,
            slots: Arc::new(Semaphore::new(permits)),
        }
    }

    #[must_use]
    pub fn default_for_host() -> Self {
        let cores = std::thread::available_parallelism().map_or(4, usize::from);
        Self::new(cores.min(8))
    }

    #[must_use]
    pub const fn max_permits(&self) -> usize {
        self.permits
    }

    /// Permits no process holds now.
    #[must_use]
    pub fn available(&self) -> usize {
        self.slots.available_permits()
    }

    /// Waits for a permit; dropping it gives it back. `None` only if the semaphore were closed, which nothing does.
    pub async fn acquire(&self) -> Option<OwnedSemaphorePermit> {
        Arc::clone(&self.slots).acquire_owned().await.ok()
    }
}

#[cfg(test)]
mod tests {
    use super::ShellSemaphore;

    #[tokio::test]
    async fn a_permit_returns_when_dropped() {
        let shells = ShellSemaphore::new(2);
        let first = shells.acquire().await;
        let clone = shells.clone();
        let second = clone.acquire().await;
        assert!(first.is_some() && second.is_some());
        assert_eq!(shells.available(), 0, "clones share the permits");
        drop(first);
        assert_eq!(shells.available(), 1);
    }
}
