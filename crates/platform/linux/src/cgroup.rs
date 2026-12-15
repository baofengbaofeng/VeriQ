//! One cgroup v2 leaf per worker. The Supervisor remains outside the leaf
//! so the OOM killer cannot take away the process responsible for reaping.
//! A delegate is trusted (L2). Never use an ordinary directory as a fallback.
use std::{
    env,
    fs::{self, File},
    io,
    os::fd::AsRawFd,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

static SEQUENCE: AtomicU64 = AtomicU64::new(0);
const ROOT: &str = "VERIQ_CGROUP_ROOT";
const CPU: &str = "VERIQ_CGROUP_CPU_MILLI";
const MEMORY: &str = "VERIQ_CGROUP_MEMORY_MIB";
const PIDS: &str = "VERIQ_CGROUP_PIDS";

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "invalid cgroup v2 delegation or quota",
    )
}
fn limit(value: Option<&str>, default: u64, min: u64, max: u64) -> io::Result<u64> {
    let n = match value {
        None => default,
        Some(raw) => raw.parse::<u64>().map_err(|_| invalid())?,
    };
    (min..=max).contains(&n).then_some(n).ok_or_else(invalid)
}
fn configured(key: &str, default: u64, min: u64, max: u64) -> io::Result<u64> {
    let value = env::var_os(key)
        .map(|s| s.into_string().map_err(|_| invalid()))
        .transpose()?;
    limit(value.as_deref(), default, min, max)
}

fn delegated(root: &Path) -> io::Result<()> {
    if !root.is_absolute() || root.canonicalize()? != root || !root.is_dir() {
        return Err(invalid());
    }
    let file = File::open(root)?;
    let mut stat = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: the descriptor lives through fstatfs. Read the result only on success.
    unsafe {
        if libc::fstatfs(file.as_raw_fd(), stat.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error());
        }
        if stat.assume_init().f_type != libc::CGROUP2_SUPER_MAGIC {
            return Err(invalid());
        }
    }
    let enabled = fs::read_to_string(root.join("cgroup.subtree_control"))?;
    if !["cpu", "memory", "pids"]
        .iter()
        .all(|v| enabled.split_ascii_whitespace().any(|s| &s == v))
    {
        return Err(invalid());
    }
    Ok(())
}

pub struct Leaf {
    path: PathBuf,
}
impl Leaf {
    pub fn create() -> io::Result<Option<Self>> {
        let Some(root) = env::var_os(ROOT) else {
            if [CPU, MEMORY, PIDS]
                .iter()
                .any(|key| env::var_os(key).is_some())
            {
                return Err(invalid());
            }
            return Ok(None);
        };
        let root = PathBuf::from(root);
        delegated(&root)?;
        let cpu = configured(CPU, 1000, 10, 1024000)?;
        let memory = configured(MEMORY, 2048, 128, 1048576)?;
        let pids = configured(PIDS, 512, 16, 65536)?;
        let path = root.join(format!(
            "veriq-{}-{}-{}",
            std::process::id(),
            super::boot_ms()?,
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path)?;
        let leaf = Self { path };
        for (name, expected) in [
            ("cpu.max", format!("{} 100000", cpu * 100)),
            ("memory.max", (memory * 1024 * 1024).to_string()),
            ("memory.oom.group", "1".to_string()),
            ("pids.max", pids.to_string()),
        ] {
            let path = leaf.path.join(name);
            // Do not create missing controller files. Read back before spawn.
            use std::io::Write;
            File::options()
                .write(true)
                .open(&path)?
                .write_all(expected.as_bytes())?;
            if fs::read_to_string(&path)?.trim() != expected {
                return Err(invalid());
            }
        }
        Ok(Some(leaf))
    }
    pub fn migration(&self) -> io::Result<File> {
        File::options()
            .write(true)
            .open(self.path.join("cgroup.procs"))
    }
    pub fn finish(&self) -> io::Result<()> {
        let events = fs::read_to_string(self.path.join("cgroup.events"))?;
        if !events.lines().any(|l| l == "populated 0") {
            return Err(io::Error::other("worker cgroup not empty"));
        }
        fs::remove_dir(&self.path)
    }
}
impl Drop for Leaf {
    fn drop(&mut self) {
        // Best effort on setup errors. Never recursively delete a delegated tree.
        let _ = fs::remove_dir(&self.path);
    }
}
pub fn isolation() -> io::Result<&'static str> {
    if let Some(leaf) = Leaf::create()? {
        drop(leaf.migration()?);
        leaf.finish()?;
        Ok("L2")
    } else {
        Ok("L1")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ordinary_directory_is_not_delegation() {
        assert!(delegated(Path::new("/tmp")).is_err());
        assert!(delegated(Path::new(".")).is_err());
    }
    #[test]
    fn quotas_require_finite_positive_bounds() {
        for raw in ["0", "max", "1.0", "3000", "-1", ""] {
            assert!(limit(Some(raw), 100, 10, 2000).is_err());
        }
        assert_eq!(limit(None, 100, 10, 2000).unwrap(), 100);
        assert_eq!(limit(Some("2000"), 100, 10, 2000).unwrap(), 2000);
    }
}
