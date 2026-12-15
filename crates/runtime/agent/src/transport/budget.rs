//! Bounded admission shared by all clones of an Agent HTTP client. Waiting
//! heartbeats are ordered by the supervisor's boot-clock cutoff, FIFO for ties.
//! A dropped request immediately cancels its ticket or releases its permit.
use super::Rejection;
use std::{
    collections::BTreeMap,
    future::poll_fn,
    sync::Mutex,
    task::{Poll, Waker},
    time::Duration,
};

type Key = (u64, u64);

#[derive(Default)]
struct State {
    active: usize,
    sequence: u64,
    waiting: BTreeMap<Key, Waker>,
}

pub(super) struct Budget {
    width: usize,
    max_waiters: usize,
    state: Mutex<State>,
}

pub(super) struct Permit<'a> {
    budget: &'a Budget,
    key: Key,
    active: bool,
}

impl State {
    fn next(&self, width: usize) -> Option<Waker> {
        if self.active < width {
            self.waiting.first_key_value().map(|(_, w)| w.clone())
        } else {
            None
        }
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let next = {
            let Ok(mut state) = self.budget.state.lock() else {
                return;
            };
            if self.active {
                state.active -= 1;
            } else {
                state.waiting.remove(&self.key);
            }
            state.next(self.budget.width)
        };
        if let Some(w) = next {
            w.wake();
        }
    }
}

impl Budget {
    pub(super) fn new(width: usize, max_waiters: usize) -> Self {
        Self {
            width,
            max_waiters,
            state: Mutex::default(),
        }
    }

    pub(super) async fn acquire(
        &self,
        deadline: u64,
        wait: Duration,
    ) -> Result<Permit<'_>, Rejection> {
        let busy = || Rejection(429, None);
        if wait.is_zero() {
            return Err(busy());
        }
        let mut permit = None;
        tokio::time::timeout(
            wait,
            poll_fn(|cx| {
                let Ok(mut state) = self.state.lock() else {
                    return Poll::Ready(Err(busy()));
                };
                if permit.is_none() {
                    if state.waiting.len() >= self.max_waiters {
                        return Poll::Ready(Err(busy()));
                    }
                    state.sequence = state.sequence.wrapping_add(1);
                    permit = Some(Permit {
                        budget: self,
                        key: (deadline, state.sequence),
                        active: false,
                    });
                }
                let ticket = permit.as_mut().expect("ticket was just inserted");
                state.waiting.insert(ticket.key, cx.waker().clone());
                if state.active >= self.width
                    || state.waiting.first_key_value().map(|(k, _)| *k) != Some(ticket.key)
                {
                    return Poll::Pending;
                }
                state.waiting.remove(&ticket.key);
                state.active += 1;
                ticket.active = true;
                let next = state.next(self.width);
                drop(state);
                if let Some(w) = next {
                    w.wake();
                }
                Poll::Ready(Ok(()))
            }),
        )
        .await
        .map_err(|_| busy())??;
        permit.ok_or_else(busy)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{future::Future, task::Context};
    const WAIT: Duration = Duration::from_secs(2);
    #[tokio::test]
    async fn expiring_leases_precede_fifo_and_cancellation_releases_capacity() {
        let budget = Budget::new(1, 3);
        let busy = budget.acquire(0, WAIT).await.unwrap();
        let mut later = Box::pin(budget.acquire(500, WAIT));
        let mut urgent = Box::pin(budget.acquire(100, WAIT));
        let mut tied = Box::pin(budget.acquire(100, WAIT));
        let mut cx = Context::from_waker(Waker::noop());
        for request in [&mut later, &mut urgent, &mut tied] {
            assert!(request.as_mut().poll(&mut cx).is_pending());
        }
        assert!(matches!(
            budget.acquire(900, WAIT).await,
            Err(Rejection(429, _))
        ));
        drop(busy);
        assert!(later.as_mut().poll(&mut cx).is_pending());
        assert!(tied.as_mut().poll(&mut cx).is_pending());
        let lease = urgent.await.unwrap();
        drop(tied);
        assert!(later.as_mut().poll(&mut cx).is_pending());
        drop(lease);
        drop(later.await.unwrap());
        let state = budget.state.lock().unwrap();
        assert_eq!(state.active, 0);
        assert!(state.waiting.is_empty());
    }

    #[tokio::test]
    async fn transfer_wait_timeout_does_not_block_control_or_leak_a_ticket() {
        let transfers = Budget::new(1, 1);
        let control = Budget::new(1, 1);
        let upload = transfers.acquire(u64::MAX, WAIT).await.unwrap();
        let _heartbeat = control.acquire(123, WAIT).await.unwrap();
        assert!(
            transfers
                .acquire(u64::MAX, Duration::from_millis(5))
                .await
                .is_err()
        );
        assert!(transfers.state.lock().unwrap().waiting.is_empty());
        drop(upload);
        assert!(transfers.acquire(u64::MAX, WAIT).await.is_ok());
    }
}
