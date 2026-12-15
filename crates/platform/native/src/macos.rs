//! macOS proves exit only for the worker and the observed Playwright browser.
//! It cannot make a Linux subreaper or Windows Job Object containment claim.
use super::*;
use std::{
    ffi::CStr,
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::process::CommandExt,
    },
    ptr::{null, null_mut},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Instant,
};
pub const SCOPE: &str = "macos_controlled";
static STOP: AtomicBool = AtomicBool::new(false);
extern "C" fn terminate(_: libc::c_int) {
    STOP.store(true, Ordering::Relaxed)
}
pub fn stopping() -> bool {
    STOP.load(Ordering::Relaxed)
}
pub fn prepare() -> io::Result<()> {
    for signal in [libc::SIGHUP, libc::SIGINT, libc::SIGTERM] {
        // SAFETY: process-lifetime handler performs only a lock-free store.
        if unsafe { libc::signal(signal, terminate as *const () as libc::sighandler_t) }
            == libc::SIG_ERR
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

pub fn boot_ms() -> io::Result<u64> {
    // Darwin CLOCK_MONOTONIC counts system sleep, unlike CLOCK_UPTIME_RAW.
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: the timespec belongs to this call and is writable.
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut time) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(time.tv_sec as u64 * 1000 + time.tv_nsec as u64 / 1_000_000)
}

pub fn boot_id() -> io::Result<String> {
    let mut bytes = [0u8; 64];
    let mut len = bytes.len();
    // SAFETY: the buffer and length are valid throughout the sysctl call.
    if unsafe {
        libc::sysctlbyname(
            c"kern.bootsessionuuid".as_ptr(),
            bytes.as_mut_ptr().cast(),
            &mut len,
            null_mut(),
            0,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(CStr::from_bytes_until_nul(&bytes)
        .map_err(io::Error::other)?
        .to_string_lossy()
        .into_owned())
}

fn identity(pid: u32) -> io::Result<libc::proc_bsdinfo> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let len = size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: assume initialization only after receiving a full proc_bsdinfo.
    unsafe {
        if libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            len,
        ) != len
        {
            return Err(io::Error::last_os_error());
        }
        Ok(info.assume_init())
    }
}
pub fn start_ticks(pid: u32) -> io::Result<u64> {
    let info = identity(pid)?;
    Ok(info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
}

pub struct Guard {
    queue: OwnedFd,
    browser: Option<u32>,
}

pub fn spawn(mut command: Command) -> io::Result<(Child, Channel, Guard)> {
    let (control, worker) = Channel::pair()?;
    let fd = worker.as_raw_fd();
    // SAFETY: kqueue is owned until verification. After fork only descriptor
    // operations are used, with no allocator or Rust synchronization.
    unsafe {
        let raw = libc::kqueue();
        if raw < 0 {
            return Err(io::Error::last_os_error());
        }
        let queue = OwnedFd::from_raw_fd(raw);
        if libc::fcntl(raw, libc::F_SETFD, libc::FD_CLOEXEC) < 0 {
            return Err(io::Error::last_os_error());
        }
        command.process_group(0).pre_exec(move || {
            if libc::dup2(fd, 3) == -1 || libc::fcntl(3, libc::F_SETFD, 0) == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
        Ok((
            command.spawn()?,
            control,
            Guard {
                queue,
                browser: None,
            },
        ))
    }
}

impl Guard {
    pub fn observe_browser(&mut self, worker: u32) -> io::Result<(u32, u64)> {
        let mut children = [0i32; 32];
        // SAFETY: libproc receives the capacity in bytes of the PID array.
        let count = unsafe {
            libc::proc_listchildpids(
                worker as i32,
                children.as_mut_ptr().cast(),
                size_of_val(&children) as i32,
            )
        };
        if count != 1 || children[0] <= 1 {
            return Err(io::Error::other("ambiguous browser ownership"));
        }
        let pid = children[0] as u32;
        let stamp = start_ticks(pid)?;
        let mut path = [0u8; 4096];
        // SAFETY: libproc receives the complete writable path buffer.
        let n =
            unsafe { libc::proc_pidpath(pid as i32, path.as_mut_ptr().cast(), path.len() as u32) };
        if n <= 0
            || !path[..n as usize].ends_with(b"/chrome-headless-shell")
            || identity(pid)?.pbi_ppid != worker
        {
            return Err(io::Error::other("unexpected browser identity"));
        }
        let note = libc::kevent {
            ident: pid as usize,
            filter: libc::EVFILT_PROC,
            flags: libc::EV_ADD | libc::EV_ONESHOT,
            fflags: libc::NOTE_EXIT,
            data: 0,
            udata: null_mut(),
        };
        // SAFETY: register the process exit event then recheck identity to
        // close the race between observing a PID and taking the kernel watch.
        let result =
            unsafe { libc::kevent(self.queue.as_raw_fd(), &note, 1, null_mut(), 0, null()) };
        if result != 0 || start_ticks(pid)? != stamp {
            return Err(io::Error::other("browser watch lost"));
        }
        self.browser = Some(pid);
        Ok((pid, stamp))
    }

    pub fn drain(&self, child: &mut Child, started: bool, timeout: Duration) -> io::Result<()> {
        let deadline = Instant::now() + timeout;
        // Closing the worker also closes Playwright's browser debugging pipe.
        // Never signal a browser by a potentially reused PID.
        let _ = child.kill();
        while child.try_wait()?.is_none() {
            if Instant::now() >= deadline {
                return Err(io::Error::other("worker still running"));
            }
            thread::sleep(Duration::from_millis(10));
        }
        if !started {
            return Ok(());
        }
        let pid = self
            .browser
            .ok_or_else(|| io::Error::other("browser identity unknown"))?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        let wait = libc::timespec {
            tv_sec: remaining.as_secs() as i64,
            tv_nsec: remaining.subsec_nanos() as i64,
        };
        let mut event = std::mem::MaybeUninit::<libc::kevent>::uninit();
        // SAFETY: a single returned event initializes the entire output.
        unsafe {
            if libc::kevent(
                self.queue.as_raw_fd(),
                null(),
                0,
                event.as_mut_ptr(),
                1,
                &wait,
            ) == 1
            {
                let event = event.assume_init();
                if event.ident == pid as usize
                    && event.filter == libc::EVFILT_PROC
                    && event.fflags & libc::NOTE_EXIT != 0
                    && event.flags & libc::EV_ERROR == 0
                {
                    return Ok(());
                }
            }
        }
        Err(io::Error::other("browser exit unverified"))
    }
}
