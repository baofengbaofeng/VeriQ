//! Linux primitives for a dedicated, single-attempt supervisor.
#![cfg(target_os = "linux")]

mod cgroup;
pub use cgroup::{Leaf, isolation};
use std::{
    fs, io,
    os::{
        fd::AsRawFd,
        unix::{net::UnixStream, process::CommandExt},
    },
    process::{Child, Command},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn terminate(_: libc::c_int) {
    STOP.store(true, Ordering::Relaxed);
}

pub fn stopping() -> bool {
    STOP.load(Ordering::Relaxed)
}

pub fn boot_ms() -> io::Result<u64> {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: the buffer is writable for the call. BOOTTIME includes suspend.
    if unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut time) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(time.tv_sec as u64 * 1000 + time.tv_nsec as u64 / 1_000_000)
}

pub fn start_ticks(pid: u32) -> io::Result<u64> {
    // The comm field can contain spaces and closing parentheses.
    fs::read_to_string(format!("/proc/{pid}/stat"))?
        .rsplit_once(')')
        .and_then(|(_, fields)| fields.split_ascii_whitespace().nth(19))
        .and_then(|start| start.parse().ok())
        .ok_or_else(|| io::Error::other("missing process identity"))
}

/// Called once before creating any children in the standalone supervisor.
pub fn prepare() -> io::Result<()> {
    // SAFETY: process-wide settings run before threads are created. The signal
    // handler performs only an atomic store and lives for the process lifetime.
    unsafe {
        if libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0
            || libc::signal(libc::SIGCHLD, libc::SIG_DFL) == libc::SIG_ERR
        {
            return Err(io::Error::last_os_error());
        }
        for signal in [libc::SIGHUP, libc::SIGINT, libc::SIGTERM] {
            if libc::signal(signal, terminate as *const () as libc::sighandler_t) == libc::SIG_ERR {
                return Err(io::Error::last_os_error());
            }
        }
    }
    Ok(())
}

/// FD 3 is the private full-duplex worker channel. Never reuse the Command.
pub fn spawn(mut command: Command) -> io::Result<(Child, UnixStream, Option<Leaf>)> {
    let leaf = Leaf::create()?;
    let destination = leaf.as_ref().map(Leaf::migration).transpose()?;
    let migration_fd = destination.as_ref().map(AsRawFd::as_raw_fd);
    let (control, worker) = UnixStream::pair()?;
    let fd = worker.as_raw_fd();
    // SAFETY: worker is live across spawn. All code after fork uses only
    // async-signal-safe operations. Other socket ends retain CLOEXEC.
    unsafe {
        command.process_group(0).pre_exec(move || {
            // Move only the forked child before exec or descriptor 3 setup.
            // A zero PID means the calling process. Denied migration aborts spawn.
            if let Some(target) = migration_fd {
                let n = libc::write(target, c"0".as_ptr().cast(), 1);
                if n < 0 {
                    return Err(io::Error::last_os_error());
                }
                if n != 1 {
                    return Err(io::Error::from_raw_os_error(libc::EIO));
                }
            }
            if libc::dup2(fd, 3) == -1 || libc::fcntl(3, libc::F_SETFD, 0) == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok((command.spawn()?, control, leaf))
}

/// Only use in the isolated supervisor. All children belong to this attempt.
/// No other thread may call wait. A child cannot have its PID recycled until
/// we reap it. Never signal a PID obtained by walking arbitrary descendants.
pub fn drain(timeout: Duration) -> io::Result<()> {
    let deadline = boot_ms()? + timeout.as_millis() as u64;
    let parent = std::process::id();
    loop {
        // SAFETY: null status is permitted. Include clone children too.
        match unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG | libc::__WALL) } {
            -1 => {
                let err = io::Error::last_os_error();
                match err.raw_os_error() {
                    Some(libc::ECHILD) => return Ok(()),
                    Some(libc::EINTR) => continue,
                    _ => return Err(err),
                }
            }
            0 => {
                // task/<tid>/children is optional (CONFIG_CHECKPOINT_RESTORE).
                // Query the kernel's PPID instead. Never infer completion from
                // the scan, which can miss transient or non-UTF-8 names.
                for entry in fs::read_dir("/proc")?.flatten() {
                    let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else {
                        continue;
                    };
                    let Ok(stat) = fs::read(entry.path().join("stat")) else {
                        continue;
                    };
                    let ppid = stat
                        .rsplit(|&byte| byte == b')')
                        .next()
                        .and_then(|suffix| suffix.split(|&byte| byte == b' ').nth(2))
                        .and_then(|field| std::str::from_utf8(field).ok())
                        .and_then(|field| field.parse::<u32>().ok());
                    if pid > 1 && ppid == Some(parent) {
                        // SAFETY: positive kernel-reported direct child PID.
                        // Races are resolved only by waiting again for ECHILD.
                        unsafe { libc::kill(pid, libc::SIGKILL) };
                    }
                }
                thread::sleep(Duration::from_millis(10));
            }
            _ => {}
        }
        if boot_ms()? >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "descendants remain",
            ));
        }
    }
}
