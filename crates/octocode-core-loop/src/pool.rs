//! High-density parallel run pool (`AgentPool`) multiplexing `1..=256` concurrent host-backed `AgentSessionLoop`
//! instances onto a single process with a shared `PrefixStagger` and `ShellSemaphore`.

use crate::cache_ledger::CacheLedger;
use crate::host_ports::HostPorts;
use crate::queues::TurnQueues;
use crate::session_loop::{AgentSessionLoop, HostRun, NOT_HOST_BACKED, SharedRuntimeResources};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stagger::PrefixStagger;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::messages::QueueDrainMode;
use octocode_core_contracts::rpc::{
    CacheFacts, PoolCommand, PoolEvent, ProgressPhase, RunLane, StartRunRequest,
};
use octocode_core_tools::shell_semaphore::ShellSemaphore;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{Semaphore, mpsc};

/// What the pool keeps for a run until it settles: its stop handle and its message queues.
#[derive(Clone)]
struct ActiveRun {
    cancel: Cancellation,
    queues: TurnQueues,
    /// The run's cache ledger, readable while it lives.
    cache: Arc<Mutex<CacheLedger>>,
}

/// The run's ledger facts to save when it settles; `None` when it never made a request and continued no earlier one.
fn settled_cache(ledger: &Arc<Mutex<CacheLedger>>) -> Option<CacheFacts> {
    ledger.lock().ok().and_then(|ledger| ledger.settled_facts())
}

type ActiveRuns = Arc<Mutex<BTreeMap<String, ActiveRun>>>;

/// Counts a run while it holds one of the pool's concurrency permits; dropping it gives the count back.
struct RunningGuard(Arc<AtomicUsize>);

impl RunningGuard {
    fn enter(count: &Arc<AtomicUsize>) -> Self {
        count.fetch_add(1, Ordering::SeqCst);
        Self(Arc::clone(count))
    }
}

impl Drop for RunningGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Children admitted when no limit is set: running plus pending. Far above a normal wave, it caps what a runaway
/// spawner can make the pool retain.
pub const DEFAULT_MAX_PENDING: usize = 256;

/// Bounded capacity of the pool-to-host [`PoolEvent`] channel (~256 runs × 64 unacked deltas, with headroom).
pub const DEFAULT_EVENT_CAPACITY: usize = 16_384;

/// Holds one admitted child's place (running or pending) until its task ends, on every exit path.
struct AdmittedGuard(Arc<AtomicUsize>);

impl Drop for AdmittedGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Multiplexed parallel subagent runtime (`1..=256` slots).
pub struct AgentPool {
    max_concurrency: usize,
    /// Children that may wait for a permit beyond `max_concurrency`; one more is refused as overloaded.
    max_pending: usize,
    run_semaphore: Arc<Semaphore>,
    shared: SharedRuntimeResources,
    active: ActiveRuns,
    /// Runs that hold a concurrency permit now: at most `max_concurrency`. `active` also holds runs still waiting for one.
    running: Arc<AtomicUsize>,
    /// Children admitted and not yet settled (running or pending): at most `max_concurrency + max_pending`.
    admitted: Arc<AtomicUsize>,
    events_tx: mpsc::Sender<PoolEvent>,
    host_ports: HostPorts,
}

impl Drop for AgentPool {
    fn drop(&mut self) {
        // Spawned runs retain their own ports and permits if the host releases
        // its pool handle without explicitly requesting shutdown.
        self.shutdown();
    }
}

impl AgentPool {
    pub fn new(
        max_concurrency: usize,
        shell_concurrency: usize,
        events_tx: mpsc::Sender<PoolEvent>,
    ) -> Result<Self, String> {
        let clamped_runs = max_concurrency.clamp(1, 256);
        let shared = SharedRuntimeResources {
            stagger: PrefixStagger::new(),
            shell_semaphore: ShellSemaphore::new(shell_concurrency.max(1)),
        };
        Ok(Self {
            max_concurrency: clamped_runs,
            max_pending: DEFAULT_MAX_PENDING,
            run_semaphore: Arc::new(Semaphore::new(clamped_runs)),
            shared,
            active: Arc::new(Mutex::new(BTreeMap::new())),
            running: Arc::new(AtomicUsize::new(0)),
            admitted: Arc::new(AtomicUsize::new(0)),
            host_ports: HostPorts::new(events_tx.clone()),
            events_tx,
        })
    }

    /// How many children may wait for a permit beyond those running; the next one settles as overloaded.
    #[must_use]
    pub const fn with_max_pending(mut self, max_pending: usize) -> Self {
        self.max_pending = max_pending;
        self
    }

    #[must_use]
    pub const fn max_pending(&self) -> usize {
        self.max_pending
    }

    /// Children admitted and not settled, running or waiting for a permit; the main lane is not counted.
    #[must_use]
    pub fn admitted_children(&self) -> usize {
        self.admitted.load(Ordering::SeqCst)
    }

    /// The host port channel; runs call TypeScript services through it.
    #[must_use]
    pub fn host_ports(&self) -> HostPorts {
        self.host_ports.clone()
    }

    #[must_use]
    pub const fn max_concurrency(&self) -> usize {
        self.max_concurrency
    }

    #[must_use]
    pub fn shell_concurrency(&self) -> usize {
        self.shared.shell_semaphore.max_permits()
    }

    #[must_use]
    pub fn active_runs(&self) -> usize {
        self.active.lock().map_or(0, |m| m.len())
    }

    /// How many runs hold a concurrency permit: never above `max_concurrency`, unlike `active_runs`, which also
    /// counts the runs queued for a permit.
    #[must_use]
    pub fn running_runs(&self) -> usize {
        self.running.load(Ordering::SeqCst)
    }

    /// The cache ledger entry of a run that has not settled: what its replies reported so far, or the earlier run's
    /// facts it continues. `None` for an unknown or finished run, or one with no reply and no earlier facts.
    #[must_use]
    pub fn cache_facts(&self, run_id: &str) -> Option<CacheFacts> {
        let cache = self
            .active
            .lock()
            .ok()
            .and_then(|map| map.get(run_id).map(|entry| Arc::clone(&entry.cache)))?;
        settled_cache(&cache)
    }

    /// Dispatch a single `PoolCommand`. Returns `false` on shutdown or a duplicate live run id.
    pub fn handle_command(&self, cmd: PoolCommand) -> bool {
        if self.host_ports.is_closed() {
            return false;
        }
        match cmd {
            PoolCommand::Ping { id } => {
                let _ = self.events_tx.try_send(PoolEvent::Pong {
                    id,
                    active_runs: self.active_runs(),
                });
                true
            }
            PoolCommand::StartRun { run } => self.spawn_run(*run),
            PoolCommand::CancelRun { run_id, .. } => {
                if let Ok(map) = self.active.lock()
                    && let Some(entry) = map.get(&run_id)
                {
                    entry.cancel.cancel();
                }
                true
            }
            PoolCommand::Steer {
                run_id,
                content,
                tool_choice,
            } => {
                if let Some(queues) = self.queues_of(&run_id) {
                    queues.push_steer_with_choice(content, tool_choice);
                }
                true
            }
            PoolCommand::FollowUp { run_id, content } => {
                if let Some(queues) = self.queues_of(&run_id) {
                    queues.push_follow_up(content);
                }
                true
            }
            PoolCommand::HostChunk(chunk) => {
                self.host_ports.handle_chunk(chunk);
                true
            }
            PoolCommand::HostReply(reply) => {
                self.host_ports.handle_reply(reply);
                true
            }
            PoolCommand::Shutdown => {
                self.shutdown();
                false
            }
        }
    }

    fn shutdown(&self) {
        // Hold the admission lock through close so a new run cannot slip in.
        let map = self
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for entry in map.values() {
            entry.cancel.cancel();
        }
        self.host_ports.close();
    }

    /// The message queues of a run that has not settled; `None` for an unknown or finished run.
    fn queues_of(&self, run_id: &str) -> Option<TurnQueues> {
        self.active
            .lock()
            .ok()
            .and_then(|map| map.get(run_id).map(|entry| entry.queues.clone()))
    }

    /// Settles `run_id` as failed before it started: nothing ran and nothing was sent to the model.
    fn refuse(&self, run_id: String, error: String, overloaded: bool) {
        let event = PoolEvent::RunSettled {
            run_id,
            text: String::new(),
            usage: octocode_core_contracts::messages::TokenUsage::default(),
            error: Some(error),
            requests: 0,
            exposed: false,
            cancelled: false,
            overloaded,
            session_file: None,
            cache: None,
        };
        if let Err(mpsc::error::TrySendError::Full(ev)) = self.events_tx.try_send(event) {
            let events_tx = self.events_tx.clone();
            tokio::spawn(async move {
                let _ = events_tx.send(ev).await;
            });
        }
    }

    /// Why the pool refuses `req`, if it does: every run is host-backed (the host keeps its messages and builds every
    /// request from its own context, prompt and tools), so a request without `host_turns` is a host bug.
    fn refusal(req: &StartRunRequest) -> Option<String> {
        req.host_turns
            .is_none()
            .then(|| format!("Run {} was refused. {NOT_HOST_BACKED}", req.run_id))
    }

    /// Takes a child's place in the pool, or `None` when running and pending children are at their limits.
    fn admit_child(&self) -> Option<AdmittedGuard> {
        let limit = self.max_concurrency.saturating_add(self.max_pending);
        self.admitted
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                (n < limit).then_some(n + 1)
            })
            .ok()
            .map(|_| AdmittedGuard(Arc::clone(&self.admitted)))
    }

    fn spawn_run(&self, req: StartRunRequest) -> bool {
        // A duplicate settlement would resolve the original caller. Refuse the command
        // before admission, without replacing its cancellation handle or sending a frame.
        let mut map = self
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.host_ports.is_closed() || map.contains_key(&req.run_id) {
            return false;
        }
        let run_id = req.run_id.clone();
        if let Some(error) = Self::refusal(&req) {
            self.refuse(run_id, error, false);
            return true;
        }
        // Admission comes before any run state or task: a refused child costs one event.
        let admitted = if req.lane == RunLane::Main {
            None
        } else if let Some(guard) = self.admit_child() {
            Some(guard)
        } else {
            let error = format!(
                "Run {run_id} was refused: the agent pool is full ({} running, {} pending). Retry after a run settles.",
                self.max_concurrency, self.max_pending
            );
            self.refuse(run_id, error, true);
            return true;
        };
        let cancel = Cancellation::new();
        let queues = TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All);
        let model = &req.host_model;
        let mut ledger = CacheLedger::new(
            &model.provider,
            &model.id,
            req.endpoint.prompt_cache_key.as_deref(),
            req.cache.as_ref().and_then(|cache| cache.lifetime_ms),
        );
        if let Some(prior) = req.cache.and_then(|cache| cache.prior) {
            ledger.continue_from(prior);
        }
        let cache = Arc::new(Mutex::new(ledger));
        map.insert(
            run_id.clone(),
            ActiveRun {
                cancel: cancel.clone(),
                queues: queues.clone(),
                cache: Arc::clone(&cache),
            },
        );
        drop(map);

        let sem = Arc::clone(&self.run_semaphore);
        let shared = self.shared.clone();
        let events_tx = self.events_tx.clone();
        let active_runs = Arc::clone(&self.active);
        let running = Arc::clone(&self.running);
        let host_ports = self.host_ports.clone();
        let guard_host_ports = self.host_ports.clone();

        let guard_events_tx = events_tx.clone();
        let guard_active_runs = Arc::clone(&active_runs);
        let guard_run_id = run_id.clone();
        let guard_cache = Arc::clone(&cache);
        let body = tokio::spawn(async move {
            // Dropped when the task ends, settles or panics: the child's place returns exactly once.
            // The child's place returns before its settle is sent, so a host may start the next run at once; on a
            // panic it is dropped with the task.
            let admitted = admitted;
            // The main session's run is outside the limit: it takes no permit, so one that waits on the subagent it
            // started cannot starve it.
            let main_lane = req.lane == RunLane::Main;
            let permit = acquire_run_place(&sem, &cancel, main_lane).await;
            let Some(_permit) = permit else {
                drop(admitted);
                let settled_permit = events_tx.reserve().await;
                let mut active = active_runs
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                active.remove(&run_id);
                if let Ok(permit) = settled_permit {
                    permit.send(PoolEvent::RunSettled {
                        run_id,
                        text: String::new(),
                        usage: octocode_core_contracts::messages::TokenUsage::default(),
                        error: None,
                        requests: 0,
                        exposed: false,
                        cancelled: true,
                        overloaded: false,
                        session_file: None,
                        cache: settled_cache(&cache),
                    });
                }
                return;
            };

            let running_guard = (!main_lane).then(|| RunningGuard::enter(&running));
            // The host keeps the run's messages and writes its own session.
            let host_run = HostRun {
                ports: host_ports.clone(),
                run_id: run_id.clone(),
                model: req.host_model,
                thinking: req.thinking,
            };

            let mut session_loop = AgentSessionLoop::new(
                req.session_id.unwrap_or(req.lease.agent_id),
                req.endpoint.prompt_cache_key,
                queues,
                shared,
            );

            session_loop.set_prefix_stagger(req.prefix_stagger);
            session_loop.set_process_limit(!main_lane);
            session_loop.set_texts(req.texts);
            session_loop.set_host_run(Some(host_run));
            session_loop.set_host_turns(req.host_turns);
            session_loop.set_cache_ledger(Some(Arc::clone(&cache)));

            let progress_tx = events_tx.clone();
            let progress_run_id = run_id.clone();
            let mut responded_turn: Option<u32> = None;
            let summary = session_loop
                .run_owned(&cancel, |loop_ev| match loop_ev {
                    AgentLoopEvent::MessageStart { turn } => {
                        let _ = progress_tx.try_send(PoolEvent::Progress {
                            run_id: progress_run_id.clone(),
                            phase: ProgressPhase::Requesting,
                            detail: Some(format!("turn {turn}")),
                            tool_name: None,
                            usage: None,
                        });
                    }
                    AgentLoopEvent::MessageUpdate { turn, .. } => {
                        if responded_turn != Some(turn) {
                            responded_turn = Some(turn);
                            let _ = progress_tx.try_send(PoolEvent::Progress {
                                run_id: progress_run_id.clone(),
                                phase: ProgressPhase::Responding,
                                detail: None,
                                tool_name: None,
                                usage: None,
                            });
                        }
                    }
                    AgentLoopEvent::ToolExecutionStart { tool_name, .. } => {
                        let _ = progress_tx.try_send(PoolEvent::Progress {
                            run_id: progress_run_id.clone(),
                            phase: ProgressPhase::ToolStart,
                            detail: None,
                            tool_name: Some(tool_name),
                            usage: None,
                        });
                    }
                    AgentLoopEvent::ToolExecutionEnd {
                        tool_name, details, ..
                    } => {
                        let gate_denied = details
                            .as_ref()
                            .and_then(|d| d.get("gateDenied"))
                            .and_then(serde_json::Value::as_bool)
                            .unwrap_or(false);
                        let _ = progress_tx.try_send(PoolEvent::Progress {
                            run_id: progress_run_id.clone(),
                            phase: if gate_denied {
                                ProgressPhase::Denied
                            } else {
                                ProgressPhase::ToolEnd
                            },
                            detail: None,
                            tool_name: Some(tool_name),
                            usage: None,
                        });
                    }
                    AgentLoopEvent::TurnEnd { usage, .. } => {
                        let _ = progress_tx.try_send(PoolEvent::Progress {
                            run_id: progress_run_id.clone(),
                            phase: ProgressPhase::Responding,
                            detail: None,
                            tool_name: None,
                            usage: Some(usage),
                        });
                    }
                    _ => {}
                })
                .await;

            drop(running_guard);
            drop(admitted);
            let settled_permit = events_tx.reserve().await;

            // Keep the id reserved through host cleanup and publication of the settlement.
            // Otherwise a new run with the same id can lose its first call to end_run.
            let mut active = active_runs
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            active.remove(&run_id);
            host_ports.end_run(&run_id);
            if let Ok(permit) = settled_permit {
                permit.send(PoolEvent::RunSettled {
                    run_id,
                    text: summary.text,
                    usage: summary.usage,
                    error: summary.error,
                    requests: summary.requests,
                    exposed: summary.exposed,
                    cancelled: summary.cancelled,
                    overloaded: false,
                    session_file: summary.session_file,
                    cache: settled_cache(&cache),
                });
            }
        });

        // A panic in the run task must still settle the run and release its cancel handle.
        tokio::spawn(async move {
            if let Err(err) = body.await {
                let settled_permit = guard_events_tx.reserve().await;
                let mut active = guard_active_runs
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                active.remove(&guard_run_id);
                guard_host_ports.end_run(&guard_run_id);
                if let Ok(permit) = settled_permit {
                    permit.send(PoolEvent::RunSettled {
                        run_id: guard_run_id,
                        text: String::new(),
                        usage: octocode_core_contracts::messages::TokenUsage::default(),
                        error: Some(format!("run task failed: {err}")),
                        requests: 0,
                        exposed: false,
                        cancelled: err.is_cancelled(),
                        overloaded: false,
                        session_file: None,
                        cache: settled_cache(&guard_cache),
                    });
                }
            }
        });
        true
    }
}

/// A run's place under the limit: `None` when the run was cancelled while it waited (no place is held then), `Some(None)`
/// for the main lane, which takes none. A waiter cancelled mid-queue drops its pending acquire, which leaves the queue
/// without taking or losing a place.
async fn acquire_run_place(
    sem: &Arc<Semaphore>,
    cancel: &Cancellation,
    main_lane: bool,
) -> Option<Option<tokio::sync::OwnedSemaphorePermit>> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => None,
        res = async {
            if main_lane { Some(None) } else { Arc::clone(sem).acquire_owned().await.ok().map(Some) }
        } => res,
    }
}

#[cfg(test)]
mod place_tests {
    use super::*;
    use std::time::Duration;

    fn start(id: &str) -> PoolCommand {
        PoolCommand::StartRun {
            run: Box::new(
                serde_json::from_value(serde_json::json!({
                    "runId":id, "lease":{"runId":id,"agentId":"a","cwd":".","hooks":"off"},
                    "endpoint":{"model":"m","provider":"faux"},
                    "hostModel":{"provider":"faux","id":"m","api":"faux"},
                    "hostTurns":{"input":[]}
                }))
                .unwrap(),
            ),
        }
    }

    #[tokio::test]
    async fn dropping_pool_cancels_running_and_queued_children_without_a_host_reply() {
        let (tx, mut rx) = mpsc::channel(DEFAULT_EVENT_CAPACITY);
        let pool = AgentPool::new(1, 1, tx).unwrap();
        let admitted = Arc::clone(&pool.admitted);
        let running = Arc::clone(&pool.running);
        tokio::time::timeout(Duration::from_secs(5), async {
            assert!(pool.handle_command(start("running")));
            while !matches!(rx.recv().await.unwrap(), PoolEvent::HostCall(_)) {}
            assert!(pool.handle_command(start("queued")));
            assert_eq!(pool.admitted_children(), 2);
            assert_eq!(pool.running_runs(), 1);
            drop(pool);
            let mut settled = Vec::new();
            while let Some(event) = rx.recv().await {
                if let PoolEvent::RunSettled {
                    run_id, cancelled, ..
                } = event
                {
                    assert!(cancelled);
                    settled.push(run_id);
                }
            }
            settled.sort();
            assert_eq!(settled, ["queued", "running"]);
            assert_eq!(admitted.load(Ordering::SeqCst), 0);
            assert_eq!(running.load(Ordering::SeqCst), 0);
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_silent_host_cannot_strand_cancelled_runs_or_accept_work_after_shutdown() {
        let (tx, mut rx) = mpsc::channel(DEFAULT_EVENT_CAPACITY);
        let pool = AgentPool::new(1, 1, tx).unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            for id in ["cancel", "shutdown"] {
                assert!(pool.handle_command(start(id)));
                assert!(!pool.handle_command(start(id)));
                while !matches!(rx.recv().await.unwrap(), PoolEvent::HostCall(_)) {}
                assert_eq!(pool.active_runs(), 1);
                if id == "cancel" {
                    assert!(pool.handle_command(PoolCommand::CancelRun {
                        run_id: id.into(),
                        user_stop: true
                    }));
                } else {
                    assert!(!pool.handle_command(PoolCommand::Shutdown));
                    assert!(!pool.handle_command(start("late")));
                }
                loop {
                    if let PoolEvent::RunSettled {
                        run_id, cancelled, ..
                    } = rx.recv().await.unwrap()
                    {
                        assert_eq!(run_id, id);
                        assert!(cancelled);
                        break;
                    }
                }
                assert_eq!(pool.active_runs(), 0);
                assert_eq!(pool.admitted_children(), 0);
                assert_eq!(pool.host_ports().pending_calls(), 0);
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn cancelling_queued_waiters_never_leaks_or_loses_a_place() {
        let sem = Arc::new(Semaphore::new(2));
        let holders = [
            acquire_run_place(&sem, &Cancellation::new(), false)
                .await
                .unwrap(),
            acquire_run_place(&sem, &Cancellation::new(), false)
                .await
                .unwrap(),
        ];
        assert_eq!(sem.available_permits(), 0);
        let mut cancels = Vec::new();
        let mut waiters = Vec::new();
        for _ in 0..8 {
            let cancel = Cancellation::new();
            cancels.push(cancel.clone());
            let sem = Arc::clone(&sem);
            waiters.push(tokio::spawn(async move {
                acquire_run_place(&sem, &cancel, false).await
            }));
        }
        let survivor_cancel = Cancellation::new();
        let survivor = {
            let sem = Arc::clone(&sem);
            let cancel = survivor_cancel.clone();
            tokio::spawn(async move { acquire_run_place(&sem, &cancel, false).await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        // Cancel the queued waiters while places are being released under them.
        let mut holders = holders.into_iter();
        for (i, cancel) in cancels.iter().enumerate() {
            cancel.cancel();
            if i == 3 {
                drop(holders.next());
            }
        }
        for waiter in waiters {
            // A waiter that won a place before its cancel holds it until dropped here.
            drop(waiter.await.unwrap());
        }
        // The waiter that was never cancelled proceeds once a place is free.
        let place = tokio::time::timeout(Duration::from_secs(5), survivor)
            .await
            .expect("the next waiter proceeds")
            .unwrap();
        assert!(matches!(place, Some(Some(_))));
        drop(place);
        drop(holders);
        assert_eq!(sem.available_permits(), 2);
    }

    #[tokio::test]
    async fn the_main_lane_takes_no_place() {
        let sem = Arc::new(Semaphore::new(1));
        let place = acquire_run_place(&sem, &Cancellation::new(), true).await;
        assert!(matches!(place, Some(None)));
        assert_eq!(sem.available_permits(), 1);
    }

    #[tokio::test]
    async fn refused_run_settles_after_full_event_channel_drains() {
        let unbacked = |id: &str| PoolCommand::StartRun {
            run: Box::new(
                serde_json::from_value(serde_json::json!({
                    "runId": id,
                    "lease": { "runId": id, "agentId": "a", "cwd": ".", "hooks": "off" },
                    "endpoint": { "model": "m", "provider": "faux" },
                    "hostModel": { "provider": "faux", "id": "m", "api": "faux" }
                }))
                .unwrap(),
            ),
        };

        let (tx, mut rx) = mpsc::channel(2);
        let pool = AgentPool::new(1, 1, tx).unwrap().with_max_pending(0);

        assert!(pool.handle_command(start("holder")));
        tokio::time::timeout(Duration::from_secs(5), async {
            while !matches!(rx.recv().await.unwrap(), PoolEvent::HostCall(_)) {}
        })
        .await
        .unwrap();
        while rx.try_recv().is_ok() {}

        while pool.events_tx.capacity() > 0 {
            assert!(pool.handle_command(PoolCommand::Ping { id: "fill".into() }));
        }
        assert_eq!(pool.events_tx.capacity(), 0);

        assert!(pool.handle_command(start("refused-overloaded")));
        assert!(pool.handle_command(unbacked("refused-direct")));

        let mut refused = BTreeMap::new();
        tokio::time::timeout(Duration::from_millis(500), async {
            while refused.len() < 2 {
                if let PoolEvent::RunSettled {
                    run_id,
                    error,
                    requests,
                    cancelled,
                    overloaded,
                    ..
                } = rx.recv().await.unwrap()
                {
                    assert!(!cancelled);
                    assert_eq!(requests, 0);
                    refused.insert(run_id, (overloaded, error.unwrap_or_default()));
                }
            }
        })
        .await
        .expect("refused runs must settle once channel space opens");

        let (overloaded, over_err) = &refused["refused-overloaded"];
        assert!(*overloaded);
        assert!(over_err.contains("agent pool is full"), "{over_err}");

        let (direct_overloaded, direct_err) = &refused["refused-direct"];
        assert!(!*direct_overloaded);
        assert!(direct_err.contains(NOT_HOST_BACKED), "{direct_err}");

        assert!(!pool.handle_command(PoolCommand::Shutdown));
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let PoolEvent::RunSettled {
                    run_id, cancelled, ..
                } = rx.recv().await.unwrap()
                {
                    assert_eq!(run_id, "holder");
                    assert!(cancelled);
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(pool.admitted_children(), 0);
    }
}
