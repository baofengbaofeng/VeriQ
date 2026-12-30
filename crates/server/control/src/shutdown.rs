//! A single admission boundary for requests and detached business tasks.
use super::*;
use tokio::sync::watch;

#[derive(Clone, Copy, Default)]
struct State {
    stopping: bool,
    active: usize,
}
#[derive(Clone)]
pub(super) struct Shutdown(watch::Sender<State>);
impl Default for Shutdown {
    fn default() -> Self {
        Self(watch::channel(State::default()).0)
    }
}
pub(super) struct Admission(Shutdown);
impl Drop for Admission {
    fn drop(&mut self) {
        self.0.0.send_modify(|state| state.active -= 1);
    }
}
impl Shutdown {
    pub(super) fn enter(&self) -> Result<Admission> {
        let admitted = self.0.send_if_modified(|state| {
            if state.stopping {
                return false;
            }
            state.active += 1;
            true
        });
        checked(admitted, BUSY)?;
        Ok(Admission(self.clone()))
    }
    pub(super) fn stop(&self) {
        self.0.send_modify(|state| state.stopping = true);
    }
    pub(super) async fn wait(&self) {
        let _ = self.0.subscribe().wait_for(|state| state.stopping).await;
    }
    #[cfg(test)]
    fn idle(&self) -> bool {
        self.0.borrow().active == 0
    }
    async fn drain(&self) {
        let _ = self.0.subscribe().wait_for(|state| state.active == 0).await;
    }
}
async fn signal() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate())?;
        tokio::select! {
            _ = term.recv()=>Ok(()),
            result=tokio::signal::ctrl_c()=>result,
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await
}

impl App {
    /// Check between batches to avoid claiming another lease after a stop signal. This is a
    /// snapshot only. Tasks that can outlive their caller must reserve admission separately.
    pub fn stopping(&self) -> bool {
        self.shutdown.0.borrow().stopping
    }
    /// Wake an idle consumer on shutdown. A signal sent before subscription is still observable,
    /// so a worker that just finished a batch can exit without sleeping through the drain deadline.
    pub async fn stopped(&self) {
        self.shutdown.wait().await
    }
    pub(super) fn spawn_receipt<F>(&self, future: F) -> Result<tokio::task::JoinHandle<F::Output>>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        let admission = self.shutdown.enter()?;
        Ok(tokio::spawn(async move {
            let _admission = admission;
            future.await
        }))
    }
    /// Reserve ten seconds of standalone's sixty-second deadline for process teardown.
    pub async fn supervise(
        &self,
        service: impl Future<Output = anyhow::Result<()>>,
    ) -> anyhow::Result<()> {
        tokio::pin!(service);
        let result = tokio::select! {
            biased;
            signal=signal()=>{signal?;None}
            result=&mut service=>Some(result),
        };
        self.shutdown.stop();
        tokio::time::timeout(Duration::from_secs(50), async {
            let result = match result {
                Some(r) => r,
                None => service.await,
            };
            self.shutdown.drain().await;
            result
        })
        .await
        .map_err(|_| anyhow::anyhow!("Shutdown deadline reached with unfinished work"))?
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shutdown_excludes_new_work_and_tracks_detached_tasks() {
        let gate = Shutdown::default();
        let guard = gate.enter().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        drop(tokio::spawn(async move {
            let _guard = guard;
            rx.await.unwrap();
        }));
        gate.stop();
        gate.wait().await;
        assert!(gate.enter().is_err());
        assert!(!gate.idle());
        tx.send(()).unwrap();
        gate.drain().await;
        assert!(gate.idle());
    }
}
