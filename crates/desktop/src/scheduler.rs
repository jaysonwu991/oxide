//! Bounded execution for desktop turns.
//!
//! Agent turns are independent, but starting every queued turn at once is not:
//! each may hold a provider stream, an MCP environment and shell children. This
//! gate gives the window a predictable concurrency limit while leaving the
//! terminal and extension free to run in their own processes.

use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

#[derive(Debug)]
pub struct RunScheduler {
    state: Mutex<ScheduleState>,
    changed: Notify,
}

#[derive(Debug)]
struct ScheduleState {
    limit: usize,
    active: usize,
    waiting: usize,
}

#[derive(Debug)]
pub struct RunLease {
    scheduler: Arc<RunScheduler>,
}

struct Waiting {
    scheduler: Arc<RunScheduler>,
    active: bool,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        {
            let mut state = self.scheduler.lock();
            state.waiting = state.waiting.saturating_sub(1);
        }
        self.scheduler.changed.notify_waiters();
    }
}

impl RunScheduler {
    pub fn new(limit: usize) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(ScheduleState {
                limit: limit.clamp(1, 16),
                active: 0,
                waiting: 0,
            }),
            changed: Notify::new(),
        })
    }

    /// Waits until this run may start. The returned boolean says whether it had
    /// to wait, so the window can announce a queued state before startup.
    pub async fn acquire(self: Arc<Self>) -> (RunLease, bool) {
        let mut waiting: Option<Waiting> = None;
        loop {
            {
                let mut state = self.lock();
                if state.active < state.limit {
                    let waited = waiting.is_some();
                    if let Some(mut waiting) = waiting.take() {
                        state.waiting = state.waiting.saturating_sub(1);
                        waiting.active = false;
                    }
                    state.active += 1;
                    return (
                        RunLease {
                            scheduler: Arc::clone(&self),
                        },
                        waited,
                    );
                }
                if waiting.is_none() {
                    state.waiting += 1;
                    waiting = Some(Waiting {
                        scheduler: Arc::clone(&self),
                        active: true,
                    });
                }
            }
            self.changed.notified().await;
        }
    }

    pub fn set_limit(&self, limit: usize) {
        self.lock().limit = limit.clamp(1, 16);
        self.changed.notify_waiters();
    }

    pub fn snapshot(&self) -> (usize, usize, usize) {
        let state = self.lock();
        (state.active, state.waiting, state.limit)
    }

    pub fn would_wait(&self) -> bool {
        let state = self.lock();
        state.active >= state.limit
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ScheduleState> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }
}

impl Drop for RunLease {
    fn drop(&mut self) {
        {
            let mut state = self.scheduler.lock();
            state.active = state.active.saturating_sub(1);
        }
        self.scheduler.changed.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn a_slot_is_reused_after_the_previous_run_finishes() {
        let scheduler = RunScheduler::new(1);
        let (first, waited) = Arc::clone(&scheduler).acquire().await;
        assert!(!waited);
        assert_eq!(scheduler.snapshot(), (1, 0, 1));
        let waiting = tokio::spawn({
            let scheduler = Arc::clone(&scheduler);
            async move { scheduler.acquire().await }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(scheduler.snapshot(), (1, 1, 1));
        drop(first);
        let (_second, waited) = waiting.await.unwrap();
        assert!(waited);
        assert_eq!(scheduler.snapshot(), (1, 0, 1));
    }

    #[tokio::test]
    async fn cancelling_a_waiter_removes_it_from_the_queue() {
        let scheduler = RunScheduler::new(1);
        let _first = Arc::clone(&scheduler).acquire().await.0;
        let waiting = tokio::spawn({
            let scheduler = Arc::clone(&scheduler);
            async move { scheduler.acquire().await }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(scheduler.snapshot(), (1, 1, 1));
        waiting.abort();
        let _ = waiting.await;
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(scheduler.snapshot(), (1, 0, 1));
    }
}
