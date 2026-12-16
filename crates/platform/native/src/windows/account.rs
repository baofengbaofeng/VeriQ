// Per-account control transport. The nonce is rotated on every startup,
// and only the caller's logon account can open a local pipe instance.
use super::*;
use std::ffi::c_void;
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
use windows_sys::Win32::{
    Security::{Credentials::*, *},
    System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
};

fn denied() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "private account access required",
    )
}
fn wide(value: &Path) -> io::Result<Vec<u16>> {
    let mut result = value.as_os_str().encode_wide().collect::<Vec<_>>();
    if result.contains(&0) {
        return Err(denied());
    }
    result.push(0);
    Ok(result)
}
struct Local(*mut c_void);
impl Drop for Local {
    fn drop(&mut self) {
        // SAFETY: only buffers allocated by the security descriptor APIs.
        unsafe {
            LocalFree(self.0);
        }
    }
}
fn with_sid<T>(process: HANDLE, f: impl FnOnce(PSID) -> io::Result<T>) -> io::Result<T> {
    let mut handle = null_mut();
    // SAFETY: query-only token handle, owned and closed before returning.
    unsafe {
        check(OpenProcessToken(process, TOKEN_QUERY, &mut handle))?;
        let token = owned(handle)?;
        let mut bytes = 0;
        GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut bytes);
        if bytes < size_of::<TOKEN_USER>() as u32 || bytes > 65536 {
            return Err(denied());
        }
        let mut buf = vec![0u64; (bytes as usize).div_ceil(8)];
        check(GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            buf.as_mut_ptr().cast(),
            bytes,
            &mut bytes,
        ))?;
        f((*buf.as_ptr().cast::<TOKEN_USER>()).User.Sid)
    }
}
fn protected<T>(
    flags: &str,
    f: impl FnOnce(&SECURITY_ATTRIBUTES) -> io::Result<T>,
) -> io::Result<T> {
    // SAFETY: the SID and descriptor are kept alive through their consumers.
    unsafe {
        with_sid(GetCurrentProcess(), |sid| {
            let mut value = null_mut();
            check(ConvertSidToStringSidW(sid, &mut value))?;
            let _text = Local(value.cast());
            let mut n = 0;
            while *value.add(n) != 0 {
                n += 1;
            }
            let account =
                String::from_utf16(std::slice::from_raw_parts(value, n)).map_err(|_| denied())?;
            let spec: Vec<u16> = format!("O:{account}D:P(A;{flags};GA;;;{account})")
                .encode_utf16()
                .chain([0])
                .collect();
            let mut sd = null_mut();
            check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
                spec.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            ))?;
            let _guard = Local(sd);
            f(&SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd,
                bInheritHandle: 0,
            })
        })
    }
}
pub fn private_path(path: &Path, directory: bool) -> io::Result<()> {
    use std::os::windows::fs::MetadataExt;
    let m = path.symlink_metadata()?;
    if !path.is_absolute()
        || m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || m.is_dir() != directory
    {
        return Err(denied());
    }
    let name = wide(path)?;
    // SAFETY: the terminated path outlives the descriptor query.
    unsafe {
        let mut owner = null_mut();
        let mut dacl = null_mut();
        let mut sd = null_mut();
        let error = GetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut sd,
        );
        check_acl(error, owner, dacl, sd)
    }
}

pub fn open_private_credential(path: &Path, deleting: bool) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    let file = File::options()
        .access_mode(GENERIC_READ | if deleting { DELETE } else { 0 })
        .share_mode(FILE_SHARE_READ | if deleting { 0 } else { FILE_SHARE_DELETE })
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    credential_identity(&file)?;
    // SAFETY: the file remains open through the synchronous descriptor check.
    unsafe {
        let mut owner = null_mut();
        let mut dacl = null_mut();
        let mut sd = null_mut();
        let error = GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut sd,
        );
        check_acl(error, owner, dacl, sd)?;
    }
    Ok(file)
}

fn credential_identity(file: &File) -> io::Result<(u32, u32, u32)> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file owns the handle and info has the required size and alignment.
    unsafe {
        if GetFileType(file.as_raw_handle()) != FILE_TYPE_DISK {
            return Err(denied());
        }
        check(GetFileInformationByHandle(file.as_raw_handle(), &mut info))?;
    }
    if info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) != 0
        || info.nNumberOfLinks != 1
    {
        return Err(denied());
    }
    Ok((
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    ))
}

pub fn remove_private_credential(original: &File, current: &File) -> io::Result<()> {
    if credential_identity(original)? != credential_identity(current)? {
        return Err(denied());
    }
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: mark only the checked open file. The OS copies info before returning.
    unsafe {
        check(SetFileInformationByHandle(
            current.as_raw_handle(),
            FileDispositionInfo,
            std::ptr::from_ref(&info).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        ))
    }
}

// SAFETY: owner and dacl are backed by the returned security descriptor, owned here.
unsafe fn check_acl(
    error: u32,
    owner: PSID,
    dacl: *mut ACL,
    sd: PSECURITY_DESCRIPTOR,
) -> io::Result<()> {
    unsafe {
        if error != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(error as i32));
        }
        let _guard = Local(sd);
        if owner.is_null() || dacl.is_null() {
            return Err(denied());
        }
        with_sid(GetCurrentProcess(), |sid| {
            if EqualSid(owner, sid) == 0 {
                return Err(denied());
            }
            for index in 0..(*dacl).AceCount {
                let mut raw = null_mut();
                check(GetAce(dacl, index as u32, &mut raw))?;
                let ace = raw.cast::<ACCESS_ALLOWED_ACE>();
                if (*ace).Header.AceType != 0
                    || (*ace).Header.AceSize < size_of::<ACCESS_ALLOWED_ACE>() as u16
                {
                    return Err(denied());
                }
                let grantee = std::ptr::addr_of_mut!((*ace).SidStart).cast();
                if EqualSid(grantee, sid) == 0 {
                    return Err(denied());
                }
            }
            Ok(())
        })
    }
}
pub fn private_directory(path: &Path) -> io::Result<()> {
    if !path.is_absolute() {
        return Err(denied());
    }
    if !path.try_exists()? {
        let name = wide(path)?;
        // SAFETY: the NUL-terminated path and descriptor outlive CreateDirectoryW.
        protected("OICI", |attrs| unsafe {
            check(CreateDirectoryW(name.as_ptr(), attrs))
        })?;
    }
    private_path(path, true)
}
fn pipe_name(nonce: &str) -> io::Result<String> {
    let key = uuid::Uuid::parse_str(nonce).map_err(|_| denied())?;
    Ok(format!(r"\\.\pipe\veriq-agent-{key}"))
}
pub fn ipc_listener(nonce: &str, first: bool) -> io::Result<NamedPipeServer> {
    let name = pipe_name(nonce)?;
    // SAFETY: copy of the descriptor is made before the attributes expire.
    protected("", |attrs| unsafe {
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(&name, std::ptr::from_ref(attrs).cast_mut().cast())
    })
}
pub fn ipc_connect(root: &Path) -> io::Result<(NamedPipeClient, String)> {
    private_path(root, true)?;
    let path = root.join("nonce");
    private_path(&path, false)?;
    if path.metadata()?.len() > 128 {
        return Err(denied());
    }
    let nonce = fs::read_to_string(path)?;
    let pipe = ClientOptions::new().open(pipe_name(&nonce)?)?;
    let mut pid = 0;
    // SAFETY: the pipe remains connected during the server identity check.
    unsafe {
        check(GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid))?;
        let process = owned(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid))?;
        with_sid(GetCurrentProcess(), |me| {
            with_sid(process.as_raw_handle(), |server| {
                if EqualSid(me, server) == 0 {
                    Err(denied())
                } else {
                    Ok(())
                }
            })
        })?;
    }
    Ok((pipe, nonce))
}
pub fn create_credential(target: &str, token: &str) -> io::Result<()> {
    if !target.starts_with("VeriQ/")
        || target.len() > 255
        || token.len() != 64
        || !token.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err(denied());
    }
    let mut name = wide(Path::new(target))?;
    let mut user = wide(Path::new("device"))?;
    let mut bytes = token.as_bytes().to_vec();
    let mut current = std::ptr::null_mut();
    // SAFETY: The NUL terminated target is live through the synchronous calls.
    if unsafe { CredReadW(name.as_ptr(), CRED_TYPE_GENERIC, 0, &mut current) } != 0 {
        // SAFETY: This successful CredReadW returned one owned buffer.
        unsafe { CredFree(current.cast()) };
        return Err(denied());
    }
    if io::Error::last_os_error().raw_os_error() != Some(1168) {
        return Err(denied());
    }
    let item = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: name.as_mut_ptr(),
        UserName: user.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        CredentialBlob: bytes.as_mut_ptr(),
        CredentialBlobSize: bytes.len() as u32,
        ..Default::default()
    };
    // SAFETY: All three backing allocations remain live during the write.
    unsafe { check(CredWriteW(&item, 0)) }
}
pub fn delete_credential(target: &str) -> io::Result<()> {
    if !target.starts_with("VeriQ/") || target.len() > 255 {
        return Err(denied());
    }
    let name = wide(Path::new(target))?;
    // SAFETY: This call borrows the NUL terminated target and retains nothing.
    unsafe { check(CredDeleteW(name.as_ptr(), CRED_TYPE_GENERIC, 0)) }
}
pub fn credential(target: &str) -> io::Result<String> {
    with_credential(target, |_, token, _| Ok(token))
}

pub fn replace_credential(target: &str, expected: &str, next: &str) -> io::Result<()> {
    with_credential(target, |record, current, unicode| {
        if current != expected
            || next.is_empty()
            || next.len() > 1024
            || !next.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(denied());
        }
        let mut bytes = if unicode {
            next.encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>()
        } else {
            next.as_bytes().to_vec()
        };
        let mut updated = *record;
        updated.CredentialBlob = bytes.as_mut_ptr();
        updated.CredentialBlobSize = bytes.len() as u32;
        // SAFETY: both the original metadata and replacement buffer outlive
        // the synchronous write. CredFree always sees the original pointers.
        unsafe { check(CredWriteW(&updated, 0)) }
    })
}
fn with_credential<T>(
    target: &str,
    action: impl FnOnce(&CREDENTIALW, String, bool) -> io::Result<T>,
) -> io::Result<T> {
    if !target.starts_with("VeriQ/") || target.len() > 255 {
        return Err(denied());
    }
    struct Record(*mut CREDENTIALW);
    impl Drop for Record {
        fn drop(&mut self) {
            // SAFETY: CredReadW returned this buffer on success.
            unsafe { CredFree(self.0.cast()) }
        }
    }
    let mut value = null_mut();
    // SAFETY: target is NUL-terminated and the output is retained for the callback.
    unsafe {
        check(CredReadW(
            wide(Path::new(target))?.as_ptr(),
            CRED_TYPE_GENERIC,
            0,
            &mut value,
        ))?;
    }
    let owned = Record(value);
    // SAFETY: on success the record and its blob remain valid until CredFree.
    let record = unsafe { &*owned.0 };
    let n = record.CredentialBlobSize as usize;
    if !(1..=4096).contains(&n) || record.CredentialBlob.is_null() {
        return Err(denied());
    }
    // SAFETY: the blob size was returned with the live generic credential.
    let bytes = unsafe { std::slice::from_raw_parts(record.CredentialBlob, n) };
    let unicode = bytes.contains(&0) && bytes.len().is_multiple_of(2);
    let token = if unicode {
        String::from_utf16(
            &bytes
                .chunks_exact(2)
                .map(|s| u16::from_le_bytes([s[0], s[1]]))
                .collect::<Vec<_>>(),
        )
        .map_err(|_| denied())?
    } else {
        std::str::from_utf8(bytes).map_err(|_| denied())?.to_owned()
    };
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(denied());
    }
    action(record, token, unicode)
}
pub fn resources(root: &Path) -> io::Result<(u64, u64, u64, u64, u64)> {
    let mut mem = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    let (mut idle, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    let mut disk = 0;
    // SAFETY: stack output buffers outlive these synchronous calls.
    unsafe {
        check(GlobalMemoryStatusEx(&mut mem))?;
        check(GetSystemTimes(&mut idle, &mut kernel, &mut user))?;
        check(GetDiskFreeSpaceExW(
            wide(root)?.as_ptr(),
            &mut disk,
            null_mut(),
            null_mut(),
        ))?;
    }
    let ticks = |v: FILETIME| (u64::from(v.dwHighDateTime) << 32) | u64::from(v.dwLowDateTime);
    let all = ticks(kernel) + ticks(user);
    Ok((
        mem.ullTotalPhys >> 20,
        mem.ullAvailPhys >> 20,
        disk >> 20,
        all,
        all.saturating_sub(ticks(idle)),
    ))
}

/// Read counters for descendants of the verified Supervisor only.
pub fn sample_tree(root: u32, start: u64) -> io::Result<(u64, u64)> {
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    if start_ticks(root)? != start {
        return Err(io::Error::other("supervisor changed"));
    }
    let mut children = std::collections::HashMap::<u32, Vec<u32>>::new();
    let mut seen = std::collections::HashSet::new();
    let mut stack = vec![(root, start)];
    let (mut cpu, mut rss) = (0u64, 0u64);
    // SAFETY: each snapshot and process handle is scoped. The process creation
    // time excludes PID reuse before counters are included.
    unsafe {
        let snapshot = owned(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0))?;
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        check(Process32FirstW(snapshot.as_raw_handle(), &mut entry))?;
        loop {
            children
                .entry(entry.th32ParentProcessID)
                .or_default()
                .push(entry.th32ProcessID);
            if Process32NextW(snapshot.as_raw_handle(), &mut entry) == 0 {
                break;
            }
        }
        let ticks = |v: FILETIME| (u64::from(v.dwHighDateTime) << 32) | u64::from(v.dwLowDateTime);
        while let Some((pid, since)) = stack.pop() {
            if !seen.insert(pid) || seen.len() > 4096 {
                continue;
            }
            let Ok(process) = owned(OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
                0,
                pid,
            )) else {
                continue;
            };
            let (mut created, mut exit, mut kernel, mut user) = (
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
            );
            if GetProcessTimes(
                process.as_raw_handle(),
                &mut created,
                &mut exit,
                &mut kernel,
                &mut user,
            ) == 0
                || ticks(created) < since
            {
                continue;
            }
            cpu = cpu
                .saturating_add(ticks(user))
                .saturating_add(ticks(kernel));
            let size = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
            let mut memory = PROCESS_MEMORY_COUNTERS {
                cb: size,
                ..Default::default()
            };
            if K32GetProcessMemoryInfo(process.as_raw_handle(), &mut memory, size) != 0 {
                rss = rss.saturating_add(memory.WorkingSetSize as u64);
            }
            for child in children.remove(&pid).unwrap_or_default() {
                stack.push((child, ticks(created)));
            }
        }
    }
    if start_ticks(root)? != start {
        return Err(io::Error::other("supervisor changed"));
    }
    Ok((cpu / 100_000, rss))
}

// An elevated account may have Administrators as its default file owner.
// Always request the exact per-user SID rather than the default owner.
pub fn create_private_file(path: &Path) -> io::Result<File> {
    let name = wide(path)?;
    // SAFETY: the descriptor and NUL-terminated file name outlive CreateFileW.
    protected("", |attrs| unsafe {
        owned(CreateFileW(
            name.as_ptr(),
            GENERIC_WRITE,
            0,
            attrs,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        ))
        .map(File::from)
    })
}

#[cfg(test)]
mod credential_tests {
    use super::*;

    #[test]
    fn rejects_an_extra_acl_grantee_on_the_open_credential() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_directory(&root).unwrap();
        let path = root.join("credential");
        drop(create_private_file(&path).unwrap());
        drop(open_private_credential(&path, false).unwrap());
        // Use the Everyone SID so the fixture works on localized Windows.
        let status = std::process::Command::new("icacls.exe")
            .arg(&path)
            .args(["/grant", "*S-1-1-0:R"])
            .output()
            .unwrap()
            .status;
        assert!(status.success());
        assert!(open_private_credential(&path, false).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
