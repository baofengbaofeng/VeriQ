//! Best-effort live subtree accounting for slot cards. Never used as stop evidence.
use crate::journal::Record;
use serde_json::Value;
#[cfg(target_os = "linux")]
use std::fs;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;
use uuid::Uuid;

#[derive(Clone, Copy)]
pub struct Sample {
    at: Instant,
    ticks: u64,
    pub cpu: Option<u64>,
    pub memory: u64,
}

type Samples = HashMap<Uuid, Sample>;

/// Display-only samples must never stall lease processing or IPC. Retain at
/// most one scan per device, and never reuse measurements by slot number.
#[derive(Default)]
pub struct Sampler {
    last: Samples,
    #[cfg(target_os = "linux")]
    defunct: std::sync::Arc<std::sync::Mutex<Defunct>>,
    pending: Option<oneshot::Receiver<Samples>>,
}
impl Sampler {
    pub fn poll(&mut self) {
        let Some(rx) = self.pending.as_mut() else {
            return;
        };
        match rx.try_recv() {
            Ok(next) => self.last = next,
            Err(oneshot::error::TryRecvError::Empty) => return,
            Err(oneshot::error::TryRecvError::Closed) => self.last.clear(),
        }
        self.pending = None;
    }
    pub fn schedule(&mut self, records: &[Record]) {
        if self.pending.is_some() {
            return;
        }
        let roots = roots(records);
        if roots.is_empty() {
            self.last.clear();
            return;
        }
        let previous = self.last.clone();
        let (tx, rx) = oneshot::channel();
        self.pending = Some(rx);
        #[cfg(target_os = "linux")]
        let defunct = self.defunct.clone();
        tokio::task::spawn_blocking(move || {
            #[cfg(target_os = "linux")]
            let next = read(
                roots,
                previous,
                &mut defunct.lock().unwrap_or_else(|e| e.into_inner()),
            );
            #[cfg(not(target_os = "linux"))]
            let next = read(roots, previous);
            let _ = tx.send(next);
        });
    }
    pub fn get(&self, id: &Uuid) -> Option<&Sample> {
        self.last
            .get(id)
            .filter(|s| s.at.elapsed() < Duration::from_secs(3))
    }
}

#[cfg(target_os = "linux")]
struct Process {
    parent: u64,
    start: u64,
    ticks: u64,
    pages: u64,
}

#[cfg(target_os = "linux")]
fn process(stat: &str) -> Option<Process> {
    let mut fields = stat.rsplit_once(") ")?.1.split_ascii_whitespace();
    if matches!(fields.next()?, "Z" | "X" | "x") {
        return None;
    }
    let parent = fields.next()?.parse().ok()?;
    let user = fields.nth(9)?.parse::<u64>().ok()?;
    let system = fields.next()?.parse::<u64>().ok()?;
    let start = fields.nth(6)?.parse().ok()?;
    let pages = fields.nth(1)?.parse().ok()?;
    Some(Process {
        parent,
        start,
        ticks: user.saturating_add(system),
        pages,
    })
}

fn roots(records: &[Record]) -> Vec<(Uuid, u64, u64)> {
    records
        .iter()
        .filter(|r| !r.released)
        .filter_map(|r| {
            let id = r.assignment().ok()?.attempt_id;
            let ready: Value = serde_json::from_str(r.identity.as_ref()?).ok()?;
            Some((
                id,
                ready["supervisor_pid"].as_u64()?,
                ready["supervisor_start"].as_u64()?,
            ))
        })
        .collect()
}

// A zombie cannot become runnable again. On hosts with a slow reaper,
// avoid re-opening its stat file on every pass. Require the same procfs
// inode and expire entries even when the host keeps reusing PID numbers.
// This cache is local to display metrics and never used by a supervisor.
#[cfg(target_os = "linux")]
#[derive(Default)]
struct Defunct {
    entries: HashMap<u64, (u64, Instant)>,
}
#[cfg(target_os = "linux")]
impl Defunct {
    fn visit(
        &mut self,
        pid: u64,
        inode: u64,
        now: Instant,
        load: impl FnOnce() -> Option<String>,
    ) -> Option<Process> {
        if inode != 0
            && self
                .entries
                .get(&pid)
                .is_some_and(|(key, until)| *key == inode && now < *until)
        {
            return None;
        }
        let text = load()?;
        if inode != 0
            && text
                .rsplit_once(") ")
                .is_some_and(|(_, state)| state.starts_with("Z "))
        {
            if self.entries.len() < 8192 {
                self.entries
                    .insert(pid, (inode, now + Duration::from_secs(30)));
            }
            return None;
        }
        self.entries.remove(&pid);
        process(&text)
    }
}

#[cfg(target_os = "linux")]
fn read(roots: Vec<(Uuid, u64, u64)>, prev: Samples, defunct: &mut Defunct) -> Samples {
    use std::os::unix::fs::DirEntryExt;
    let now = Instant::now();
    defunct.entries.retain(|_, (_, until)| now < *until);
    let mut out = HashMap::new();
    if roots.is_empty() {
        return out;
    }
    let mut tree = HashMap::new();
    let mut children: HashMap<u64, Vec<u64>> = HashMap::new();
    let Ok(entries) = fs::read_dir("/proc") else {
        return out;
    };
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u64>() else {
            continue;
        };
        if let Some(p) = defunct.visit(pid, entry.ino(), now, || {
            fs::read_to_string(entry.path().join("stat")).ok()
        }) {
            children.entry(p.parent).or_default().push(pid);
            tree.insert(pid, p);
        }
    }
    let at = Instant::now();
    for (id, pid, start) in roots {
        if tree.get(&pid).is_none_or(|p| p.start != start) {
            continue;
        }
        let mut stack = vec![pid];
        let (mut ticks, mut pages) = (0u64, 0u64);
        while let Some(pid) = stack.pop() {
            if let Some(p) = tree.remove(&pid) {
                ticks += p.ticks;
                pages += p.pages;
                stack.extend(children.remove(&pid).unwrap_or_default());
            }
        }
        // Linux x86_64 exposes /proc counters in USER_HZ (100 Hz) and 4 KiB pages.
        let cpu = prev.get(&id).map(|p| {
            (ticks.saturating_sub(p.ticks) as f64 / at.duration_since(p.at).as_secs_f64()).round()
                as u64
        });
        out.insert(
            id,
            Sample {
                at,
                ticks,
                cpu,
                memory: pages / 256,
            },
        );
    }
    out
}

#[cfg(not(target_os = "linux"))]
fn read(roots: Vec<(Uuid, u64, u64)>, prev: HashMap<Uuid, Sample>) -> HashMap<Uuid, Sample> {
    roots
        .into_iter()
        .filter_map(|(id, pid, start)| {
            let (ticks, rss) =
                veriq_platform_native::sample_tree(pid.try_into().ok()?, start).ok()?;
            let at = Instant::now();
            let cpu = prev.get(&id).map(|last| {
                (ticks.saturating_sub(last.ticks) as f64 / at.duration_since(last.at).as_secs_f64())
                    .round() as u64
            });
            Some((
                id,
                Sample {
                    at,
                    ticks,
                    cpu,
                    memory: rss >> 20,
                },
            ))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pending_scan_does_not_block_or_replace_a_new_attempt() {
        let id = Uuid::new_v4();
        let (tx, rx) = oneshot::channel();
        let mut sampler = Sampler {
            pending: Some(rx),
            ..Default::default()
        };
        sampler.poll();
        sampler.schedule(&[]);
        assert!(sampler.pending.is_some());
        assert!(sampler.get(&id).is_none());
        let sample = Sample {
            at: Instant::now(),
            ticks: 4,
            cpu: Some(2),
            memory: 30,
        };
        assert!(tx.send(HashMap::from([(id, sample)])).is_ok());
        sampler.poll();
        assert_eq!(sampler.get(&id).unwrap().memory, 30);
        assert!(sampler.get(&Uuid::new_v4()).is_none());
        sampler.last.get_mut(&id).unwrap().at -= Duration::from_secs(4);
        assert!(sampler.get(&id).is_none());
        sampler.schedule(&[]);
        assert!(sampler.last.is_empty());
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn defunct_cache_rechecks_new_inodes_and_does_not_cache_live_processes() {
        let mut cache = Defunct::default();
        let now = Instant::now();
        let live = || {
            Some(
                "7 (task) S 42 5 6 7 8 9 10 11 12 13 67 11 16 17 18 19 20 21 301 23 2048 25".into(),
            )
        };
        let dead = || Some("7 (task) Z 1".into());
        assert!(cache.visit(7, 1, now, dead).is_none());
        assert!(
            cache
                .visit(7, 1, now, || panic!("duplicate read"))
                .is_none()
        );
        assert!(cache.visit(7, 2, now, live).is_some());
        assert!(cache.visit(7, 2, now, live).is_some());
        assert!(cache.visit(7, 2, now, dead).is_none());
        assert!(
            cache
                .visit(7, 2, now + Duration::from_secs(30), live)
                .is_some()
        );
        assert!(cache.visit(7, 0, now, dead).is_none());
        assert!(cache.entries.is_empty());
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn proc_stat_skips_defunct_entries_and_preserves_offsets() {
        let text =
            "123 (a ) name) S 42 5 6 7 8 9 10 11 12 13 67 11 16 17 18 19 20 21 301 23 2048 25";
        let p = process(text).unwrap();
        assert_eq!((p.parent, p.ticks, p.start, p.pages), (42, 78, 301, 2048));
        assert!(process(&text.replace(" S ", " Z ")).is_none());
        assert!(process("123 (a) S 42").is_none());
    }
}
