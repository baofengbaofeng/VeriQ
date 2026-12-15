//! Attempt containment providers. Exactly one worker may be created per supervisor.
#![cfg(any(target_os = "linux", target_os = "macos", windows))]
pub mod installation;
use std::{
    fs, io,
    path::Path,
    process::{Child, Command},
    time::Duration,
};

#[cfg(target_os = "linux")]
mod provider {
    use super::*;
    pub use veriq_platform_linux::{boot_ms, isolation, prepare, start_ticks, stopping};
    pub const SCOPE: &str = "linux_subreaper";
    pub fn boot_id() -> io::Result<String> {
        fs::read_to_string("/proc/sys/kernel/random/boot_id")
    }
    pub struct Guard(Option<veriq_platform_linux::Leaf>);
    pub fn spawn(cmd: Command) -> io::Result<(Child, Channel, Guard)> {
        let (child, channel, leaf) = veriq_platform_linux::spawn(cmd)?;
        Ok((child, channel, Guard(leaf)))
    }

    impl Guard {
        pub fn has_limits(&self) -> bool {
            self.0.is_some()
        }

        pub fn drain(
            &self,
            _child: &mut Child,
            _started: bool,
            timeout: Duration,
        ) -> io::Result<()> {
            veriq_platform_linux::drain(timeout)?;
            if let Some(leaf) = &self.0 {
                leaf.finish()?;
            }
            Ok(())
        }
    }
}

#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod provider;
#[cfg(windows)]
#[path = "windows.rs"]
mod provider;

pub use provider::*;

#[cfg(unix)]
pub type Channel = std::os::unix::net::UnixStream;

#[cfg(unix)]
pub fn sync_dir(dir: &Path) -> io::Result<()> {
    fs::File::open(dir)?.sync_all()
}

#[cfg(unix)]
pub fn rename(from: &Path, to: &Path) -> io::Result<()> {
    fs::rename(from, to)
}

pub fn directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(path)
    }
    // Windows inherits the profile root's user-restricted DACL.
    #[cfg(windows)]
    fs::create_dir(path)
}
