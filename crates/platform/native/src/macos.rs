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
            || !(path[..n as usize].ends_with(b"/chrome-headless-shell")
                || path[..n as usize].ends_with(
                    b"/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
                ))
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

#[allow(deprecated)] // libc still exposes the native Mach host port API.
pub fn resources(root: &Path) -> io::Result<(u64, u64, u64, u64, u64)> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt, sync::OnceLock};
    static HOST: OnceLock<libc::mach_port_t> = OnceLock::new();
    let path = CString::new(root.as_os_str().as_bytes())?;
    let mut total = 0u64;
    let mut size = size_of::<u64>();
    // SAFETY: cache a single task-lifetime host port. Use typed buffers
    // with the exact Mach count for each read and check the returned sizes.
    unsafe {
        let host = *HOST.get_or_init(|| libc::mach_host_self());
        let mut cpu: libc::host_cpu_load_info = std::mem::zeroed();
        let mut vm: libc::vm_statistics64 = std::mem::zeroed();
        let mut stat: libc::statfs = std::mem::zeroed();
        let mut cpu_count = libc::HOST_CPU_LOAD_INFO_COUNT;
        let mut mem_count = libc::HOST_VM_INFO64_COUNT;
        let page = libc::sysconf(libc::_SC_PAGESIZE);
        if page <= 0
            || libc::statfs(path.as_ptr(), &mut stat) != 0
            || libc::sysctlbyname(
                c"hw.memsize".as_ptr(),
                std::ptr::addr_of_mut!(total).cast(),
                &mut size,
                null_mut(),
                0,
            ) != 0
            || size != 8
            || total == 0
            || libc::host_statistics(
                host,
                libc::HOST_CPU_LOAD_INFO,
                std::ptr::addr_of_mut!(cpu).cast(),
                &mut cpu_count,
            ) != 0
            || cpu_count != libc::HOST_CPU_LOAD_INFO_COUNT
            || libc::host_statistics64(
                host,
                libc::HOST_VM_INFO64,
                std::ptr::addr_of_mut!(vm).cast(),
                &mut mem_count,
            ) != 0
            // Older kernels return only the fields of their supported revision.
            // free_count and inactive_count are in the first four natural_t values.
            || !(4..=libc::HOST_VM_INFO64_COUNT).contains(&mem_count)
        {
            return Err(io::Error::other("host resources unavailable"));
        }
        let available = (u64::from(vm.free_count) + u64::from(vm.inactive_count)) * page as u64;
        let ticks: u64 = cpu.cpu_ticks.iter().map(|n| u64::from(*n)).sum();
        Ok((
            total >> 20,
            available.min(total) >> 20,
            (stat.f_bavail * u64::from(stat.f_bsize)) >> 20,
            ticks,
            ticks - u64::from(cpu.cpu_ticks[libc::CPU_STATE_IDLE as usize]),
        ))
    }
}

/// Best effort counters for the local slot panel. Never a stop proof.
#[allow(deprecated)]
pub fn sample_tree(root: u32, start: u64) -> io::Result<(u64, u64)> {
    if start_ticks(root)? != start {
        return Err(io::Error::other("supervisor changed"));
    }
    let mut seen = std::collections::HashSet::new();
    let mut stack = vec![(root, None)];
    let (mut ticks, mut rss) = (0u128, 0u64);
    let mut scale = libc::mach_timebase_info { numer: 0, denom: 0 };
    // SAFETY: typed output buffer is live through the call.
    if unsafe { libc::mach_timebase_info(&mut scale) } != 0 || scale.denom == 0 {
        return Err(io::Error::other("timebase unavailable"));
    }
    while let Some((pid, parent)) = stack.pop() {
        if !seen.insert(pid) || seen.len() > 4096 {
            continue;
        }
        let Ok(info) = identity(pid) else { continue };
        if parent.is_some_and(|p| p != info.pbi_ppid) {
            continue;
        }
        let mut children = [0i32; 512];
        let mut task = std::mem::MaybeUninit::<libc::proc_taskinfo>::uninit();
        let size = size_of::<libc::proc_taskinfo>() as i32;
        // SAFETY: only inspect a full task structure and initialized PID entries.
        unsafe {
            if libc::proc_pidinfo(
                pid as i32,
                libc::PROC_PIDTASKINFO,
                0,
                task.as_mut_ptr().cast(),
                size,
            ) != size
            {
                continue;
            }
            let stat = task.assume_init();
            ticks += u128::from(stat.pti_total_user) + u128::from(stat.pti_total_system);
            rss = rss.saturating_add(stat.pti_resident_size);
            let n = libc::proc_listchildpids(
                pid as i32,
                children.as_mut_ptr().cast(),
                size_of_val(&children) as i32,
            );
            for &child in children.iter().take(n.max(0) as usize) {
                if child > 0 {
                    stack.push((child as u32, Some(pid)));
                }
            }
        }
    }
    if start_ticks(root)? != start {
        return Err(io::Error::other("supervisor changed"));
    }
    Ok((
        (ticks * u128::from(scale.numer) / u128::from(scale.denom) / 10_000_000) as u64,
        rss,
    ))
}

// Match the service used by the original generic password reference.
// Update only the item read and checked here, preserving its ACL and account.
mod keychain {
    use std::{
        ffi::c_void,
        io,
        ptr::{null, null_mut},
    };
    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        fn SecKeychainAddGenericPassword(
            keychain: *const c_void,
            service_len: u32,
            service: *const u8,
            account_len: u32,
            account: *const u8,
            password_len: u32,
            password: *const u8,
            item: *mut *mut c_void,
        ) -> i32;
        fn SecKeychainItemDelete(item: *mut c_void) -> i32;
        fn SecKeychainFindGenericPassword(
            keychain: *const c_void,
            service_len: u32,
            service: *const u8,
            account_len: u32,
            account: *const u8,
            password_len: *mut u32,
            password: *mut *mut c_void,
            item: *mut *mut c_void,
        ) -> i32;
        fn SecKeychainItemFreeContent(attributes: *mut c_void, password: *mut c_void) -> i32;
        fn SecKeychainItemModifyAttributesAndData(
            item: *mut c_void,
            attributes: *const c_void,
            length: u32,
            data: *const u8,
        ) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFRelease(item: *const c_void);
    }
    struct Entry {
        item: *mut c_void,
        bytes: *mut c_void,
    }
    impl Drop for Entry {
        fn drop(&mut self) {
            // SAFETY: these are the two owned results of a successful lookup.
            unsafe {
                if !self.bytes.is_null() {
                    SecKeychainItemFreeContent(null_mut(), self.bytes);
                }
                if !self.item.is_null() {
                    CFRelease(self.item);
                }
            }
        }
    }
    fn denied() -> io::Error {
        io::Error::from(io::ErrorKind::PermissionDenied)
    }
    pub fn create_credential(target: &str, token: &str) -> io::Result<()> {
        if !target.starts_with("VeriQ/")
            || target.len() > 255
            || target.contains('\0')
            || token.len() != 64
            || !token.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err(denied());
        }
        // SAFETY: The slices outlive this synchronous add. The system owns
        // its copy and no output reference is requested.
        let status = unsafe {
            SecKeychainAddGenericPassword(
                null(),
                target.len() as u32,
                target.as_ptr(),
                6,
                b"device".as_ptr(),
                token.len() as u32,
                token.as_ptr(),
                null_mut(),
            )
        };
        if status == 0 { Ok(()) } else { Err(denied()) }
    }
    pub fn delete_credential(target: &str) -> io::Result<()> {
        if !target.starts_with("VeriQ/") || target.len() > 255 || target.contains('\0') {
            return Err(denied());
        }
        let mut item = null_mut();
        // SAFETY: We request only the exact device item and release the
        // returned reference through Entry after deleting it.
        let status = unsafe {
            SecKeychainFindGenericPassword(
                null(),
                target.len() as u32,
                target.as_ptr(),
                6,
                b"device".as_ptr(),
                null_mut(),
                null_mut(),
                &mut item,
            )
        };
        if status != 0 || item.is_null() {
            return Err(denied());
        }
        let entry = Entry {
            item,
            bytes: null_mut(),
        };
        // SAFETY: The successful lookup gave us a live item reference.
        if unsafe { SecKeychainItemDelete(entry.item) } == 0 {
            Ok(())
        } else {
            Err(denied())
        }
    }
    pub fn credential(target: &str) -> io::Result<String> {
        access(target, None)
    }
    pub fn replace_credential(target: &str, expected: &str, next: &str) -> io::Result<()> {
        access(target, Some((expected, next))).map(drop)
    }
    fn access(target: &str, replacement: Option<(&str, &str)>) -> io::Result<String> {
        if !target.starts_with("VeriQ/") || target.len() > 255 || target.contains('\0') {
            return Err(denied());
        }
        let (mut item, mut bytes, mut len) = (null_mut(), null_mut(), 0);
        // SAFETY: pass the exact UTF-8 service length, no account filter, and
        // live stack outputs. Never pass secret material on a command line.
        let status = unsafe {
            SecKeychainFindGenericPassword(
                null(),
                target.len() as u32,
                target.as_ptr(),
                0,
                null(),
                &mut len,
                &mut bytes,
                &mut item,
            )
        };
        if status != 0 {
            return Err(denied());
        }
        let entry = Entry { item, bytes };
        if entry.item.is_null() || entry.bytes.is_null() || !(1..=4096).contains(&len) {
            return Err(denied());
        }
        // SAFETY: the successful query owns this allocation until Entry drops.
        let data = unsafe { std::slice::from_raw_parts(entry.bytes.cast::<u8>(), len as usize) };
        let value = std::str::from_utf8(data)
            .map_err(|_| denied())?
            .trim()
            .to_owned();
        if value.is_empty() || !value.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(denied());
        }
        if let Some((expected, next)) = replacement {
            if value != expected
                || next.is_empty()
                || next.len() > 4096
                || !next.bytes().all(|b| b.is_ascii_graphic())
            {
                return Err(denied());
            }
            // SAFETY: item remains retained and the replacement is borrowed
            // until the synchronous call returns. Null attributes preserve ACL.
            if unsafe {
                SecKeychainItemModifyAttributesAndData(
                    entry.item,
                    null(),
                    next.len() as u32,
                    next.as_ptr(),
                )
            } != 0
            {
                return Err(denied());
            }
        }
        Ok(value)
    }
}
pub use keychain::{create_credential, credential, delete_credential, replace_credential};
