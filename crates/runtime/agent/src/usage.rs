//! Best-effort live subtree accounting for slot cards. Never used as stop evidence.
use crate::journal::Record;
use serde_json::Value;
use std::{collections::HashMap, fs, time::Instant};
use uuid::Uuid;

#[derive(Clone, Copy)]
pub struct Sample {
    at: Instant,
    ticks: u64,
    pub cpu: Option<u64>,
    pub memory: u64,
}

struct Process {
    parent: u64,
    start: u64,
    ticks: u64,
    pages: u64,
}

fn process(stat: &str) -> Option<Process> {
    let fields: Vec<_> = stat.rsplit_once(") ")?.1.split_whitespace().collect();
    let value = |n: usize| fields.get(n)?.parse::<u64>().ok();
    Some(Process {
        parent: value(1)?,
        start: value(19)?,
        ticks: value(11)? + value(12)?,
        pages: value(21)?,
    })
}

pub fn roots(records: &[Record]) -> Vec<(Uuid, u64, u64)> {
    records
        .iter()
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

pub fn read(roots: Vec<(Uuid, u64, u64)>, prev: HashMap<Uuid, Sample>) -> HashMap<Uuid, Sample> {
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
        let Ok(text) = fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        if let Some(p) = process(&text) {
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
