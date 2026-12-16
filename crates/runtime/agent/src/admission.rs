#[cfg(target_os = "linux")]
use anyhow::Context;
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
#[cfg(target_os = "linux")]
use std::fs;
use std::{
    path::Path,
    time::{Duration, Instant},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub revision: i64,
    pub limit: u32,
    pub dynamic: bool,
    #[serde(rename = "memoryMiB")]
    pub memory: u64,
    #[serde(rename = "diskMiB")]
    pub disk: u64,
    pub transfers: u32,
}
impl Settings {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            (1..=8).contains(&self.limit)
                && (1..=8).contains(&self.transfers)
                && (128..=1048576).contains(&self.memory)
                && (128..=1048576).contains(&self.disk),
            "invalid resource bounds"
        );
        Ok(())
    }
}

// A conservative initial budget per headless Chromium instance, in MiB.
// Capture policies belong to the device. Reserve the encoder and both
// copies of a finalized video before claiming a slot, including offline jobs.
#[derive(Default, Clone, Copy)]
struct Capture {
    video: bool,
    downloads: bool,
}
impl Capture {
    fn configured() -> Self {
        Self {
            video: std::env::var("VERIQ_RECORD_VIDEO").as_deref() == Ok("1"),
            downloads: std::env::var("VERIQ_RECORD_DOWNLOADS").as_deref() == Ok("1"),
        }
    }
    fn ram(self) -> u64 {
        2048 + u64::from(self.video) * 256 + u64::from(self.downloads) * 64
    }
    fn disk(self) -> u64 {
        512 + u64::from(self.video) * 128 + u64::from(self.downloads) * 66
    }
}
#[derive(Default, Clone, Copy)]
pub struct Metrics {
    pub cpu: u64,
    pub cores: u32,
    pub total: u64,
    pub memory: u64,
    pub disk: u64,
    capture: Capture,
    ticks: u64,
    busy: u64,
}
impl Metrics {
    #[cfg(not(target_os = "linux"))]
    pub fn read(root: &Path, previous: Self) -> Result<Self> {
        let (total, available, disk, ticks, busy) = veriq_platform_native::resources(root)?;
        let cpu = if previous.ticks == 0 || ticks <= previous.ticks {
            0
        } else {
            (busy.saturating_sub(previous.busy) * 100 / (ticks - previous.ticks)).min(100)
        };
        Ok(Self {
            capture: Capture::configured(),
            cpu,
            ticks,
            busy,
            cores: std::thread::available_parallelism()?.get() as u32,
            memory: total.saturating_sub(available),
            total,
            disk,
        })
    }
    #[cfg(target_os = "linux")]
    pub fn read(root: &Path, previous: Self) -> Result<Self> {
        let mem = fs::read_to_string("/proc/meminfo")?;
        let field = |key: &str| {
            mem.lines()
                .find(|l| l.starts_with(key))
                .and_then(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok())
        };
        let mut total = field("MemTotal:").context("missing RAM total")? / 1024;
        let mut available = field("MemAvailable:").context("missing RAM availability")? / 1024;
        let limit = |name: &str| {
            fs::read_to_string(format!("/sys/fs/cgroup/{name}"))
                .ok()?
                .trim()
                .parse::<u64>()
                .ok()
        };
        if let (Some(max), Some(now)) = (limit("memory.max"), limit("memory.current")) {
            let reclaimable = fs::read_to_string("/sys/fs/cgroup/memory.stat")?
                .lines()
                .find_map(|l| l.strip_prefix("inactive_file ")?.parse::<u64>().ok())
                .unwrap_or(0);
            total = total.min(max >> 20);
            available = available.min(max.saturating_sub(now.saturating_sub(reclaimable)) >> 20);
        }
        let stat = fs::read_to_string("/proc/stat")?;
        let counts: Vec<u64> = stat
            .lines()
            .next()
            .context("missing cpu counters")?
            .split_whitespace()
            .skip(1)
            .take(8)
            .map(str::parse)
            .collect::<Result<_, _>>()?;
        ensure!(counts.len() == 8 && total > 0, "invalid resource counters");
        let ticks = counts.iter().sum::<u64>();
        let busy = ticks - counts[3] - counts[4];
        let cpu = if previous.ticks == 0 {
            0
        } else {
            (busy.saturating_sub(previous.busy) * 100 / ticks.saturating_sub(previous.ticks).max(1))
                .min(100)
        };
        let disk = rustix::fs::statvfs(root)?;
        Ok(Self {
            capture: Capture::configured(),
            cpu,
            ticks,
            busy,
            cores: std::thread::available_parallelism()?.get() as u32,
            memory: total.saturating_sub(available),
            total,
            disk: (disk.f_bavail * disk.f_frsize) >> 20,
        })
    }
}

#[derive(Default)]
pub struct Pressure {
    cpu: Option<Instant>,
    warm: Option<Instant>,
    hot: Option<Instant>,
    stable: Option<Instant>,
    cap: Option<u32>,
}
fn sustained(since: &mut Option<Instant>, now: Instant, on: bool, seconds: u64) -> bool {
    if !on {
        *since = None;
        return false;
    }
    now.duration_since(*since.get_or_insert(now)) >= Duration::from_secs(seconds)
}
impl Pressure {
    /// An offline launch has no running observation window. Preserve the
    /// pre-start high water mark as well as the normal per-browser budget.
    pub fn offline_denial(settings: &Settings, metrics: Metrics) -> Option<&'static str> {
        if metrics.memory * 100 >= metrics.total * 85 {
            return Some("memory_pressure");
        }
        let (limit, reason) = Self::default().effective(settings, 1, metrics, 0, 0);
        (limit == 0).then_some(reason)
    }

    pub fn observe(&mut self, m: Metrics, now: Instant, settings: &Settings, occupied: u32) {
        let percent = m.memory * 100 / m.total.max(1);
        let cpu = sustained(&mut self.cpu, now, m.cpu > 90, 60);
        let warm = sustained(&mut self.warm, now, percent > 75, 30);
        let hot = sustained(&mut self.hot, now, percent > 85, 15);
        let stable = sustained(
            &mut self.stable,
            now,
            percent < 70 && m.cpu < 85 && m.disk >= settings.disk + m.capture.disk(),
            60,
        );
        if hot || m.disk < settings.disk {
            self.cap = Some(0)
        } else if settings.dynamic && (warm || cpu) {
            // Throttle idle devices to serial work while budgets still allow it.
            // Only the hard stop above may set zero. A previous hard stop
            // remains latched until a full stable observation window.
            self.cap = Some(self.cap.unwrap_or(8).min(occupied.max(1)))
        } else if stable {
            self.stable = None;
            self.cap = self.cap.filter(|&cap| cap < 7).map(|cap| cap + 1);
        }
    }
    pub fn effective(
        &self,
        s: &Settings,
        quota: u32,
        m: Metrics,
        occupied: u32,
        uploads: u32,
    ) -> (u32, &'static str) {
        // Compare committed and measured usage. Subtracting both would count resident jobs twice.
        let memory = (m.total.saturating_sub(s.memory) / m.capture.ram()).min(
            u64::from(occupied) + m.total.saturating_sub(m.memory + s.memory) / m.capture.ram(),
        );
        let disk = m.disk.saturating_sub(s.disk) / m.capture.disk();
        [
            (s.limit, "limit"),
            (quota, "quota"),
            (m.cores, "cpu"),
            (memory as u32, "memory"),
            (disk as u32, "disk"),
            (self.cap.unwrap_or(8), "pressure"),
            (
                if uploads >= s.transfers * 2 {
                    occupied
                } else {
                    8
                },
                "uploads",
            ),
        ]
        .into_iter()
        .min_by_key(|v| v.0)
        .unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn eight_requested_slots_still_require_eight_available_cores() {
        let settings = Settings {
            revision: 1,
            limit: 8,
            dynamic: false,
            memory: 512,
            disk: 512,
            transfers: 2,
        };
        let pressure = Pressure::default();
        let mut metrics = Metrics {
            cores: 4,
            total: 32768,
            disk: 16384,
            ..Default::default()
        };
        assert_eq!(pressure.effective(&settings, 8, metrics, 0, 0), (4, "cpu"));
        metrics.cores = 8;
        assert_eq!(pressure.effective(&settings, 8, metrics, 0, 0).0, 8);
        assert_eq!(
            pressure.effective(&settings, 2, metrics, 0, 0),
            (2, "quota")
        );
    }

    #[test]
    fn admission_reserves_capture_memory_and_disk_before_claim() {
        let settings = Settings {
            revision: 1,
            limit: 4,
            dynamic: false,
            memory: 512,
            disk: 512,
            transfers: 2,
        };
        let pressure = Pressure::default();
        let mut m = Metrics {
            cores: 4,
            total: 8192,
            disk: 1536,
            ..Default::default()
        };
        assert_eq!(pressure.effective(&settings, 4, m, 0, 0), (2, "disk"));
        m.capture.video = true;
        assert_eq!(pressure.effective(&settings, 4, m, 0, 0), (1, "disk"));
        m.disk = 512 + 640;
        assert_eq!(Pressure::offline_denial(&settings, m), None);
        m.capture.downloads = true;
        assert_eq!(Pressure::offline_denial(&settings, m), Some("disk"));
        m.disk = 8192;
        m.memory = m.total - settings.memory - 2368;
        assert_eq!(Pressure::offline_denial(&settings, m), None);
        m.memory += 1;
        assert_eq!(Pressure::offline_denial(&settings, m), Some("memory"));
    }

    #[test]
    fn offline_reports_the_budget_that_blocks_start() {
        let settings = Settings {
            revision: 1,
            limit: 1,
            dynamic: true,
            memory: 1024,
            disk: 512,
            transfers: 1,
        };
        let mut m = Metrics {
            total: 8192,
            memory: 5120,
            disk: 1024,
            cores: 1,
            ..Default::default()
        };
        assert_eq!(Pressure::offline_denial(&settings, m), None);
        m.memory += 1;
        assert_eq!(Pressure::offline_denial(&settings, m), Some("memory"));
        m.memory = 7000;
        assert_eq!(
            Pressure::offline_denial(&settings, m),
            Some("memory_pressure")
        );
        m.memory = 0;
        m.disk -= 1;
        assert_eq!(Pressure::offline_denial(&settings, m), Some("disk"));
    }

    #[test]
    fn soft_pressure_preserves_serial_progress_but_cannot_undo_a_hard_stop() {
        let settings = Settings {
            revision: 1,
            limit: 4,
            dynamic: true,
            memory: 512,
            disk: 512,
            transfers: 2,
        };
        let mut pressure = Pressure::default();
        let mut m = Metrics {
            cores: 4,
            total: 32768,
            memory: 25600,
            disk: 8192,
            ..Default::default()
        };
        let start = Instant::now();
        let at = |secs| start + Duration::from_secs(secs);
        pressure.observe(m, at(0), &settings, 0);
        pressure.observe(m, at(30), &settings, 0);
        assert_eq!(pressure.effective(&settings, 4, m, 0, 0), (1, "pressure"));
        m.memory = 29000;
        pressure.observe(m, at(31), &settings, 0);
        pressure.observe(m, at(46), &settings, 0);
        m.memory = 25600;
        pressure.observe(m, at(47), &settings, 0);
        assert_eq!(pressure.effective(&settings, 4, m, 0, 0).0, 0);
        m.memory = 4096;
        pressure.observe(m, at(48), &settings, 0);
        pressure.observe(m, at(107), &settings, 0);
        assert_eq!(pressure.effective(&settings, 4, m, 0, 0).0, 0);
        pressure.observe(m, at(108), &settings, 0);
        assert_eq!(pressure.effective(&settings, 4, m, 0, 0).0, 1);
    }

    #[test]
    fn commitments_and_observed_memory_are_not_double_counted() {
        let s = Settings {
            revision: 1,
            limit: 6,
            dynamic: true,
            memory: 5120,
            disk: 128,
            transfers: 2,
        };
        let mut m = Metrics {
            memory: 11264,
            total: 16384,
            disk: 16000,
            cores: 8,
            ..Default::default()
        };
        let mut p = Pressure::default();
        assert_eq!(p.effective(&s, 4, m, 3, 0), (3, "memory"));
        m.memory = 8192;
        assert_eq!(p.effective(&s, 4, m, 3, 0), (4, "quota"));
        m.memory = 14500;
        let t = Instant::now();
        p.observe(m, t, &s, 3);
        p.observe(m, t + Duration::from_secs(15), &s, 3);
        assert_eq!(p.effective(&s, 4, m, 3, 0).0, 0);
        m.memory = 4096;
        p.observe(m, t + Duration::from_secs(16), &s, 3);
        p.observe(m, t + Duration::from_secs(76), &s, 3);
        assert_eq!(p.effective(&s, 4, m, 3, 0).0, 1);
    }
}
