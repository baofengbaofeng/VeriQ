//! Suspended launch and an unshared Windows Job Object per attempt.
use super::*;
use std::{
    fs::File,
    io::Write,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    ptr::{null, null_mut},
    thread,
    time::Instant,
};
use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::*, SECURITY_ATTRIBUTES},
    Storage::FileSystem::*,
    System::{
        Diagnostics::ToolHelp::*, JobObjects::*, Pipes::*, SystemInformation::GetTickCount64,
        Threading::*,
    },
};
pub const SCOPE: &str = "windows_job";
pub struct Guard(OwnedHandle);
pub struct Channel {
    reader: File,
    writer: File,
}

/// No frames may be read or written until both pipe clients match the suspended child.
/// Keep the handles private while the supervisor records the prepared process identity.
pub struct PendingChannel {
    worker: u32,
    channel: Channel,
}

impl PendingChannel {
    /// Resume exactly once, after the supervisor owns the Job and has persisted prepared.json.
    /// Losing either pipe now returns to the same verified drain path as a lost READY frame.
    pub fn resume_and_connect(self, child: &mut Child) -> io::Result<Channel> {
        if child.id() != self.worker {
            return Err(io::Error::other("wrong worker for pending channel"));
        }
        resume(self.worker)?;
        connect(&self.channel.writer, child, false)?;
        connect(&self.channel.reader, child, true)?;
        Ok(self.channel)
    }
}

fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn owned(raw: HANDLE) -> io::Result<OwnedHandle> {
    if raw.is_null() || raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: private helper only receives fresh handles from Win32.
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

pub fn boot_ms() -> io::Result<u64> {
    // SAFETY: no pointers or handles. The millisecond counter includes sleep.
    Ok(unsafe { GetTickCount64() })
}

pub fn boot_id() -> io::Result<String> {
    use windows_sys::Wdk::System::SystemInformation::NtQuerySystemInformation;
    // SYSTEM_BOOT_ENVIRONMENT_INFORMATION starts with the boot identifier
    // GUID. Refuse an unsupported class or truncated response.
    let mut data = [0u64; 4];
    let mut size = 0;
    // SAFETY: the aligned buffer covers the complete native structure.
    let status = unsafe {
        NtQuerySystemInformation(
            90,
            data.as_mut_ptr().cast(),
            size_of_val(&data) as u32,
            &mut size,
        )
    };
    if status < 0 || size < 16 {
        return Err(io::Error::other("boot identity unavailable"));
    }
    let mut bytes = [0u8; 16];
    bytes[..8].copy_from_slice(&data[0].to_le_bytes());
    bytes[8..].copy_from_slice(&data[1].to_le_bytes());
    Ok(uuid::Uuid::from_bytes_le(bytes).to_string())
}

pub fn start_ticks(pid: u32) -> io::Result<u64> {
    let mut created = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // SAFETY: access is read-only and all output buffers outlive the call.
    unsafe {
        let process = owned(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid))?;
        check(GetProcessTimes(
            process.as_raw_handle(),
            &mut created,
            &mut exit,
            &mut kernel,
            &mut user,
        ))?;
    }
    Ok((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}

pub fn prepare() -> io::Result<()> {
    Ok(())
}
pub fn stopping() -> bool {
    false
}

pub fn sync_dir(_dir: &Path) -> io::Result<()> {
    // There is no portable directory fsync. File sync and MoveFileExW with
    // WRITE_THROUGH publish the attempt record before acknowledgement.
    Ok(())
}

pub fn rename(from: &Path, to: &Path) -> io::Result<()> {
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    // SAFETY: both paths are NUL-terminated and live through the call.
    unsafe {
        check(MoveFileExW(
            wide(from).as_ptr(),
            wide(to).as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        ))
    }
}

impl Channel {
    pub fn try_clone(&self) -> io::Result<File> {
        self.reader.try_clone()
    }
    pub fn set_write_timeout(&self, _timeout: Option<Duration>) -> io::Result<()> {
        // The writer retains PIPE_NOWAIT and a full protocol frame of buffer.
        Ok(())
    }
}
impl Write for Channel {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.writer.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.writer.flush()
    }
}

fn pipe(name: &str) -> io::Result<File> {
    let name: Vec<u16> = name.encode_utf16().chain([0]).collect();
    let mut descriptor = null_mut();
    // SAFETY: protected owner-only ACL, non-inheritable and local-only. The
    // descriptor is freed after CreateNamedPipeW has copied its contents.
    unsafe {
        check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            windows_sys::core::w!("D:P(A;;GA;;;OW)"),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        ))?;
        let attrs = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let pipe = owned(CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_REJECT_REMOTE_CLIENTS | PIPE_NOWAIT,
            1,
            1_048_580,
            65536,
            0,
            &attrs,
        ));
        LocalFree(descriptor);
        pipe.map(File::from)
    }
}

fn connect(pipe: &File, worker: &mut Child, reader: bool) -> io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(5);
    let raw = pipe.as_raw_handle();
    // SAFETY: PIPE_NOWAIT handle and synchronous API. Reject a different
    // client's connection even if it belongs to the same Windows SID.
    unsafe {
        while ConnectNamedPipe(raw, null_mut()) == 0 {
            let error = GetLastError();
            if error == ERROR_PIPE_CONNECTED {
                break;
            }
            if error != ERROR_PIPE_LISTENING || Instant::now() >= deadline {
                return Err(io::Error::from_raw_os_error(error as i32));
            }
            // The server end remains in LISTENING even if the intended client has already exited.
            if worker.try_wait()?.is_some() {
                return Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "worker exited before connecting",
                ));
            }
            thread::sleep(Duration::from_millis(10));
        }
        let mut pid = 0;
        check(GetNamedPipeClientProcessId(raw, &mut pid))?;
        if pid != worker.id() {
            return Err(io::Error::other("wrong pipe client"));
        }
        if reader {
            check(SetNamedPipeHandleState(raw, &PIPE_WAIT, null(), null()))?
        }
    }
    Ok(())
}

fn resume(pid: u32) -> io::Result<()> {
    // SAFETY: the primary thread remains suspended. Verify its live handle's
    // process ID before resuming, since the snapshot may have become stale.
    unsafe {
        let snapshot = owned(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0))?;
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        check(Thread32First(snapshot.as_raw_handle(), &mut entry))?;
        loop {
            if entry.th32OwnerProcessID == pid {
                let thread = owned(OpenThread(
                    THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION,
                    0,
                    entry.th32ThreadID,
                ))?;
                if GetProcessIdOfThread(thread.as_raw_handle()) != pid
                    || ResumeThread(thread.as_raw_handle()) != 1
                {
                    return Err(io::Error::other("invalid primary thread"));
                }
                return Ok(());
            }
            check(Thread32Next(snapshot.as_raw_handle(), &mut entry))?;
        }
    }
}

/// Return the assigned child while it is still suspended. Closing the Job also terminates a child
/// whose identity could not be recorded, without ever allowing its entry point to run.
pub fn spawn(mut command: Command) -> io::Result<(Child, PendingChannel, Guard)> {
    let name = format!(r"\\.\pipe\veriq-{}", uuid::Uuid::new_v4());
    let channel = Channel {
        reader: pipe(&format!("{name}-events"))?,
        writer: pipe(&format!("{name}-commands"))?,
    };
    // SAFETY: the job handle is unnamed and never inherited. No child code
    // may run until the kernel has confirmed the assignment.
    unsafe {
        let job = owned(CreateJobObjectW(null(), null()))?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        check(SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of_val(&limits) as u32,
        ))?;
        let mut child = command
            .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW)
            .env("VERIQ_CHANNEL", name)
            .spawn()?;
        if let Err(err) = check(AssignProcessToJobObject(
            job.as_raw_handle(),
            child.as_raw_handle(),
        )) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err);
        }
        let pending = PendingChannel {
            worker: child.id(),
            channel,
        };
        Ok((child, pending, Guard(job)))
    }
}

impl Guard {
    pub fn drain(&self, child: &mut Child, _started: bool, timeout: Duration) -> io::Result<()> {
        let deadline = Instant::now() + timeout;
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: both the job and child handles stay open until verification.
        unsafe {
            check(TerminateJobObject(self.0.as_raw_handle(), 1))?;
            loop {
                check(QueryInformationJobObject(
                    self.0.as_raw_handle(),
                    JobObjectBasicAccountingInformation,
                    (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                    size_of_val(&accounting) as u32,
                    null_mut(),
                ))?;
                if accounting.ActiveProcesses == 0 && child.try_wait()?.is_some() {
                    return Ok(());
                }
                if Instant::now() >= deadline {
                    return Err(io::Error::other("job not drained"));
                }
                thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

#[path = "windows/account.rs"]
mod account;
pub use account::*;
