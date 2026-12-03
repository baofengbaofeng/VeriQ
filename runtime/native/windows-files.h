/**
 * Private-file adaptation opens or creates objects component by component under an already-held
 * directory handle and continues using the same handle for reads and writes after verification. A
 * reparse point in the path cannot become redirect permission; temporary files are held by their
 * creator until atomic commit and flush finish, and generic NT calls or raw handles are not exposed
 * to JavaScript.
 */
#pragma once
#include "windows-common.h"
#include <winternl.h>
#include <cstddef>
#include <cstring>

/**
 * The user-mode SDK's winternl.h does not declare this public system entry, so only the official fixed
 * signature is supplied here. Call sites may submit only a relative name under an already-held file
 * and do not export information classes, raw handles, or arbitrary NT operation capability to
 * JavaScript.
 */
extern "C" NTSYSAPI NTSTATUS NTAPI NtSetInformationFile(HANDLE FileHandle, PIO_STATUS_BLOCK IoStatusBlock,
    PVOID FileInformation, ULONG Length, FILE_INFORMATION_CLASS FileInformationClass);

namespace veriq {
/**
 * FileRenameInformation uses the official FILE_RENAME_INFORMATION BOOLEAN and counted UTF16 layout,
 * and is defined precisely here when the user-mode SDK does not provide the structure. It does not
 * mix in Win32 FILE_RENAME_INFO path interpretation or extended flags.
 */
struct NativeFileRenameInformation {
    BOOLEAN ReplaceIfExists;
    HANDLE RootDirectory;
    ULONG FileNameLength;
    WCHAR FileName[1];
};
static_assert(offsetof(NativeFileRenameInformation, RootDirectory) == sizeof(HANDLE));
static_assert(offsetof(NativeFileRenameInformation, FileName) == 2 * sizeof(HANDLE) + sizeof(ULONG));
/**
 * A single member name cannot contain a path separator, alternate data stream, or trailing character
 * that Windows trims, and every level is chosen by the already-held parent directory. Temporary and
 * official names pass the same validation, preventing relative opening from reintroducing directory
 * traversal or implicit device-name interpretation.
 */
inline void fileComponent(const std::wstring& name) {
    require(!name.empty() && name.size() <= 255 && name != L"." && name != L".." &&
        name.find_first_of(L"\\/:\"<>|?*") == std::wstring::npos && name.back() != L'.' && name.back() != L' ',
            "NATIVE_PATH_INVALID");
    for (wchar_t character : name) require(character >= 32, "NATIVE_PATH_INVALID");
}
/**
 * This only canonicalizes a local DOS path into a volume root and independent members, and directory
 * resolution then proceeds level by level through real handles. UNC, device namespaces, or mapped
 * network drives are not accepted, avoiding passing off a remote filesystem's identity and
 * persistence promises as local configuration storage.
 */
struct FilePath {
    std::wstring root;
    std::vector<std::wstring> parts;
    explicit FilePath(const std::wstring& input) {
        require(!input.empty() && input.size() < 32768, "NATIVE_PATH_INVALID");
        const DWORD size = GetFullPathNameW(input.c_str(), 0, nullptr, nullptr);
        requireWin32(size > 0, "NATIVE_PATH_INVALID");
        require(size <= 32768, "NATIVE_PATH_INVALID");
        std::wstring path(size, L'\0');
        const DWORD written = GetFullPathNameW(input.c_str(), size, path.data(), nullptr);
        requireWin32(written > 0, "NATIVE_PATH_INVALID");
        require(written < size, "NATIVE_PATH_INVALID");
        path.resize(written);
        for (auto& character : path) if (character == L'/') character = L'\\';
        require(path.size() >= 3 && ((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) &&
            path[1] == L':' && path[2] == L'\\', "NATIVE_LOCAL_PATH_REQUIRED");
        root = path.substr(0, 3);
        require(GetDriveTypeW(root.c_str()) != DRIVE_REMOTE, "NATIVE_LOCAL_PATH_REQUIRED");
        size_t offset = 3;
        while (offset < path.size()) {
            const auto end = path.find(L'\\', offset);
            auto part = path.substr(offset, end == std::wstring::npos ? end : end - offset);
            fileComponent(part);
            parts.push_back(std::move(part));
            if (end == std::wstring::npos) break;
            offset = end + 1;
        }
    }
};
/**
 * File attributes are read through the currently held object, and reparse tags are rejected for both
 * directories and regular files. The check never reopens the object by string path, so a subsequent
 * bounded read still uses the same kernel file entity just verified.
 */
inline DWORD plainFile(HANDLE file) {
    FILE_ATTRIBUTE_TAG_INFO attributes{};
    requireWin32(GetFileInformationByHandleEx(file, FileAttributeTagInfo, &attributes, sizeof(attributes)) != 0,
        "NATIVE_PATH_UNAVAILABLE");
    require(!(attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT), "NATIVE_REPARSE_REJECTED");
    require(GetFileType(file) == FILE_TYPE_DISK, "NATIVE_FILE_TYPE_INVALID");
    return attributes.FileAttributes;
}
/**
 * NtCreateFile is used only for one member under an already-held parent handle, forbids any reparse,
 * and accepts only a synchronous success status. An explicit not-found error preserves the Win32
 * mapping for the configuration first-creation decision; other statuses cannot be treated as an empty
 * file or permission success.
 */
inline Handle relativeFile(HANDLE parent, const std::wstring& name, ACCESS_MASK access, ULONG disposition,
    ULONG options, ULONG sharing, PSECURITY_DESCRIPTOR security = nullptr) {
    fileComponent(name);
    UNICODE_STRING objectName{};
    objectName.Buffer = const_cast<PWSTR>(name.data());
    objectName.Length = static_cast<USHORT>(name.size() * sizeof(wchar_t));
    objectName.MaximumLength = objectName.Length;
    OBJECT_ATTRIBUTES attributes{};
    attributes.Length = sizeof(attributes);
    attributes.RootDirectory = parent;
    attributes.ObjectName = &objectName;
    /**
     * OBJ_DONT_REPARSE and STATUS_REPARSE_POINT_ENCOUNTERED are fixed values in the public NT object
     * attribute contract, and some user-mode SDKs do not define the corresponding macros. Only these
     * two semantic constants are kept here; an arbitrary object attribute or status override from the
     * caller is not accepted.
     */
    constexpr ULONG noReparse = 0x00001000;
    constexpr NTSTATUS encounteredReparse = static_cast<NTSTATUS>(0xC000050BUL);
    attributes.Attributes = OBJ_CASE_INSENSITIVE | noReparse;
    attributes.SecurityDescriptor = security;
    IO_STATUS_BLOCK statusBlock{};
    HANDLE raw = INVALID_HANDLE_VALUE;
    const NTSTATUS status = NtCreateFile(&raw, access | SYNCHRONIZE, &attributes, &statusBlock, nullptr,
        FILE_ATTRIBUTE_NORMAL, sharing, disposition, options | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
            nullptr, 0);
    Handle result(raw);
    if (status == encounteredReparse) throw NativeFailure("NATIVE_REPARSE_REJECTED");
    if (status != 0) throw NativeFailure("NATIVE_PATH_UNAVAILABLE", RtlNtStatusToDosError(status));
    require(result.valid() && statusBlock.Status == 0, "NATIVE_PATH_UNAVAILABLE");
    plainFile(result.value);
    return result;
}
/**
 * The volume root only starts local object traversal, and every later level is opened relative to the
 * previous real handle. Directory handles are retained until the operation ends and do not share
 * delete; reparse attributes are verified again, stabilizing the parent object instead of repeatedly
 * interpreting a full path or merely forbidding one rename.
 */
class DirectoryChain {
    std::vector<Handle> directories;
public:
    /**
     * Creation mode installs a protected DACL inheritable by the current SID only for a missing
     * directory, and never automatically repairs an existing directory's permissions. A public system
     * ancestor may exist during traversal, but the caller-selected final configuration directory must
     * still independently pass strict private ACL validation.
     */
    DirectoryChain(const FilePath& path, size_t count, bool create = false, ACCESS_MASK finalAccess = 0,
        bool sharedDelete = false) {
        Handle volume(CreateFileW(path.root.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE | SYNCHRONIZE
            | (count == 0 ? finalAccess : 0),
            FILE_SHARE_READ | FILE_SHARE_WRITE | (sharedDelete ? FILE_SHARE_DELETE : 0), nullptr, OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
        requireWin32(volume.valid(), "NATIVE_PATH_UNAVAILABLE");
        require(plainFile(volume.value) & FILE_ATTRIBUTE_DIRECTORY, "NATIVE_DIRECTORY_REQUIRED");
        directories.push_back(std::move(volume));
        for (size_t index = 0; index < count; ++index) {
            PrivateSecurity security(false, true);
            auto next = relativeFile(handle(), path.parts[index], READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE
                | (index + 1 == count ? finalAccess : 0),
                create ? FILE_OPEN_IF : FILE_OPEN, FILE_DIRECTORY_FILE, FILE_SHARE_READ | FILE_SHARE_WRITE | (
                    sharedDelete ? FILE_SHARE_DELETE : 0),
                create ? security.attributes.lpSecurityDescriptor : nullptr);
            require(plainFile(next.value) & FILE_ATTRIBUTE_DIRECTORY, "NATIVE_DIRECTORY_REQUIRED");
            directories.push_back(std::move(next));
        }
        validate();
    }
    /**
     * The return value is only for relative file operations inside this compilation unit, and the chain
     * object retains real handle ownership until the operation ends. The JavaScript layer can choose
     * only limited file operations and cannot obtain this handle or use it for another arbitrary system
     * call.
     */
    HANDLE handle() const { return directories.back().value; }
    /**
     * A long-lived SQLite session needs explicit release of the whole ancestor chain after the database
     * closes; all handles are revoked first and then closed one by one with the first error preserved.
     * Existing short-lived calls are still covered by destruction, and this entry adds no directory
     * flush or persistence-success claim.
     */
    void close() {
        DWORD failure = ERROR_SUCCESS;
        for (auto item = directories.rbegin(); item != directories.rend(); ++item) {
            const HANDLE handle = std::exchange(item->value, INVALID_HANDLE_VALUE);
            if (handle != INVALID_HANDLE_VALUE && handle != nullptr && !CloseHandle(handle) && failure == ERROR_SUCCESS)
                failure = GetLastError();
        }
        directories.clear();
        if (failure != ERROR_SUCCESS) throw NativeFailure("NATIVE_SQLITE_CLOSE_UNCONFIRMED", failure);
    }
    /**
     * Find the nearest protected private anchor upward from the final parent directory, and each
     * intermediate inherited directory must still contain only the current SID. A public system ancestor
     * may exist outside the anchor, but an unverified parent cannot grant permissions on behalf of
     * inherited objects.
     */
    void verifyPrivateDirectory() const {
        for (size_t index = directories.size(); index > 0; --index) {
            try { verifyPrivate(directories[index - 1].value); return; }
            catch (const NativeFailure& error) {
                if (std::string(error.what()) != "NATIVE_ACL_NOT_PRIVATE" || index == 1) throw;
                verifyPrivate(directories[index - 1].value, SE_FILE_OBJECT, true);
            }
        }
        throw NativeFailure("NATIVE_ACL_NOT_PRIVATE");
    }
    /**
     * Rechecking reparse attributes on all held ancestors can reveal sustained directory changes, but
     * security also comes from the relative parent object rather than following a path after the check.
     * Even if the name is externally modified, reads and commits do not re-resolve into another
     * directory tree.
     */
    void validate() const {
        for (const auto& directory : directories)
            require(plainFile(directory.value) & FILE_ATTRIBUTE_DIRECTORY, "NATIVE_DIRECTORY_REQUIRED");
    }
};
/**
 * A protected file keeps its original strict authorization, while an inherited file must prove both
 * the private anchor of the held parent chain and its own unique current SID. The same file handle
 * continues into read or commit; after checking the inheritance source it never reopens another object
 * by path.
 */
inline void verifyPrivateChild(HANDLE file, const DirectoryChain& parent) {
    try { verifyPrivate(file); }
    catch (const NativeFailure& error) {
        if (std::string(error.what()) != "NATIVE_ACL_NOT_PRIVATE") throw;
        parent.verifyPrivateDirectory();
        verifyPrivate(file, SE_FILE_OBJECT, true);
    }
}
/**
 * The private-path entry keeps the legacy check interface while connecting directory creation and
 * final object acquisition to the stable ancestor chain. An existing public directory or file only
 * fails; when creating a new directory the inheritance flags are not used to quietly tighten
 * permissions on a historically untrusted object.
 */
inline void ensurePrivatePath(const std::wstring& input, bool create) {
    const FilePath path(input);
    if (create || path.parts.empty()) {
        DirectoryChain directory(path, path.parts.size(), create);
        directory.verifyPrivateDirectory();
    } else {
        DirectoryChain parent(path, path.parts.size() - 1);
        auto file = relativeFile(parent.handle(), path.parts.back(), READ_CONTROL | FILE_READ_ATTRIBUTES,
            FILE_OPEN, 0, FILE_SHARE_READ | FILE_SHARE_WRITE);
        verifyPrivateChild(file.value, parent);
        parent.validate();
    }
}
/**
 * Configuration reading performs size checking and full byte reading on the same verified handle,
 * without reopening through a Node path. The read handle refuses concurrent in-place writes but allows
 * a verified writer to replace the name atomically, so this read still obtains one complete content
 * copy of the old file.
 */
inline std::vector<char> readPrivateBytes(const std::wstring& input, size_t limit, size_t maximum = 1024 * 1024) {
    const FilePath path(input);
    require(!path.parts.empty() && maximum <= 2 * 1024 * 1024 && limit <= maximum, "NATIVE_FILE_LIMIT");
    DirectoryChain parent(path, path.parts.size() - 1);
    parent.verifyPrivateDirectory();
    auto file = relativeFile(parent.handle(), path.parts.back(), READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_READ_DATA,
        FILE_OPEN, FILE_NON_DIRECTORY_FILE, FILE_SHARE_READ | FILE_SHARE_DELETE);
    verifyPrivateChild(file.value, parent);
    LARGE_INTEGER size{};
    requireWin32(GetFileSizeEx(file.value, &size) != 0, "NATIVE_PRIVATE_READ_FAILED");
    require(size.QuadPart >= 0 && static_cast<ULONGLONG>(size.QuadPart) <= limit, "NATIVE_FILE_LIMIT");
    std::vector<char> bytes(static_cast<size_t>(size.QuadPart));
    size_t offset = 0;
    while (offset < bytes.size()) {
        DWORD count = 0;
        requireWin32(ReadFile(file.value, bytes.data() + offset, static_cast<DWORD>(bytes.size() - offset), &count,
            nullptr) != 0, "NATIVE_PRIVATE_READ_FAILED");
        require(count > 0, "NATIVE_FILE_CHANGED");
        offset += count;
    }
    parent.validate();
    return bytes;
}
/**
 * A new private file is obtained exclusively by CREATE and its ACL is verified before any byte is
 * written; every failure still holds the self-owned file handle. This function keeps only the existing
 * non-overwriting write semantics, and configuration replacement uses the explicit temporary-file and
 * atomic-commit path instead.
 */
inline void createPrivateFile(const std::wstring& input, const std::string& bytes) {
    const FilePath path(input);
    require(!path.parts.empty() && bytes.size() <= 1024 * 1024, "NATIVE_FILE_LIMIT");
    DirectoryChain parent(path, path.parts.size() - 1, false, FILE_ADD_FILE);
    parent.verifyPrivateDirectory();
    PrivateSecurity security;
    auto file = relativeFile(parent.handle(), path.parts.back(), GENERIC_WRITE | READ_CONTROL | FILE_READ_ATTRIBUTES,
        FILE_CREATE, FILE_NON_DIRECTORY_FILE | FILE_WRITE_THROUGH, 0, security.attributes.lpSecurityDescriptor);
    verifyPrivate(file.value);
    parent.validate();
    writeAll(file.value, bytes);
    requireWin32(FlushFileBuffers(file.value) != 0, "NATIVE_PRIVATE_FLUSH_FAILED");
}
/**
 * Atomic publication always uses the same temporary-file handle and already-held target directory;
 * the first registration may explicitly forbid overwrite while an ordinary update keeps replacement
 * semantics. An exception before commit deletes the owned temporary object, and a flush failure after
 * commit retains uncertainty without rolling back or re-running the upper update function.
 */
inline void replacePrivateFile(const std::wstring& directory, const std::wstring& name,
    const std::wstring& temporary, const std::string& bytes, bool createOnly = false, size_t maximum = 1024 * 1024) {
    fileComponent(name); fileComponent(temporary);
    require(temporary.size() == 41 && temporary.front() == L'.' && temporary.substr(37) == L".tmp" &&
        temporary.substr(1, 36).find_first_not_of(L"0123456789abcdef-") == std::wstring::npos && name != temporary,
        "NATIVE_TEMPORARY_NAME_INVALID");
    require(maximum <= 2 * 1024 * 1024 && bytes.size() <= maximum, "NATIVE_FILE_LIMIT");
    const FilePath path(directory);
    DirectoryChain parent(path, path.parts.size(), false, FILE_ADD_FILE);
    parent.verifyPrivateDirectory();
    try {
        auto previous = relativeFile(parent.handle(), name, READ_CONTROL | FILE_READ_ATTRIBUTES,
            FILE_OPEN, FILE_NON_DIRECTORY_FILE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
        verifyPrivateChild(previous.value, parent);
        if (createOnly) throw NativeFailure("NATIVE_PRIVATE_ALREADY_EXISTS", ERROR_FILE_EXISTS);
    } catch (const NativeFailure& error) {
        if (error.win32 != ERROR_FILE_NOT_FOUND) throw;
    }
    PrivateSecurity security;
    auto file = relativeFile(parent.handle(), temporary, GENERIC_WRITE | DELETE | READ_CONTROL | FILE_READ_ATTRIBUTES,
        FILE_CREATE, FILE_NON_DIRECTORY_FILE | FILE_WRITE_THROUGH, 0, security.attributes.lpSecurityDescriptor);
    bool committed = false;
    try {
        verifyPrivate(file.value);
        parent.validate();
        writeAll(file.value, bytes);
        requireWin32(FlushFileBuffers(file.value) != 0, "NATIVE_PRIVATE_FLUSH_FAILED");
        const size_t size = offsetof(NativeFileRenameInformation, FileName) + name.size() * sizeof(wchar_t);
        std::vector<BYTE> storage(size);
        auto* rename = reinterpret_cast<NativeFileRenameInformation*>(storage.data());
        rename->ReplaceIfExists = createOnly ? FALSE : TRUE;
        rename->RootDirectory = parent.handle();
        rename->FileNameLength = static_cast<DWORD>(name.size() * sizeof(wchar_t));
        std::memcpy(rename->FileName, name.data(), rename->FileNameLength);
        parent.validate();
        /**
         * The synchronous file handle submits a counted name under the official FileRenameInformation
         * class, and both the actual NTSTATUS and IO_STATUS_BLOCK must succeed. An unusual non-failure
         * status cannot falsely claim non-commit or delete the temporary object, avoiding treating an
         * unknown result as a replayable rollback.
         */
        IO_STATUS_BLOCK statusBlock{};
        statusBlock.Status = static_cast<NTSTATUS>(0xC0000001UL);
        const NTSTATUS status = NtSetInformationFile(file.value, &statusBlock, rename,
            static_cast<ULONG>(size), static_cast<FILE_INFORMATION_CLASS>(10));
        if (status != 0) {
            if (status >= 0) committed = true;
            throw NativeFailure(committed ? "NATIVE_PRIVATE_COMMIT_UNCONFIRMED" : "NATIVE_PRIVATE_COMMIT_FAILED",
                RtlNtStatusToDosError(status));
        }
        committed = true;
        if (statusBlock.Status != 0)
            throw NativeFailure("NATIVE_PRIVATE_COMMIT_UNCONFIRMED", RtlNtStatusToDosError(statusBlock.Status));
        requireWin32(FlushFileBuffers(file.value) != 0, "NATIVE_PRIVATE_COMMIT_UNCONFIRMED");
    } catch (...) {
        if (!committed) {
            FILE_DISPOSITION_INFO remove{TRUE};
            if (!SetFileInformationByHandle(file.value, FileDispositionInfo, &remove, sizeof(remove)))
                throw NativeFailure("NATIVE_PRIVATE_CLEANUP_UNCONFIRMED", GetLastError());
        }
        throw;
    }
}
/**
 * Private member retirement opens only one regular file in a verified parent directory and sets the
 * delete state through the actual file handle. Absence and rejection preserve the original error;
 * path unlink is never used as a second name resolution after the ACL check.
 */
inline void removePrivateFile(const std::wstring& input, size_t maximum = 1024 * 1024) {
    const FilePath path(input);
    require(!path.parts.empty(), "NATIVE_PATH_INVALID");
    DirectoryChain parent(path, path.parts.size() - 1);
    parent.verifyPrivateDirectory();
    auto file = relativeFile(parent.handle(), path.parts.back(), DELETE | READ_CONTROL | FILE_READ_ATTRIBUTES,
        FILE_OPEN, FILE_NON_DIRECTORY_FILE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
    verifyPrivateChild(file.value, parent);
    parent.validate();
    LARGE_INTEGER size{};
    requireWin32(GetFileSizeEx(file.value, &size) != 0, "NATIVE_PRIVATE_REMOVE_FAILED");
    require(maximum <= 2 * 1024 * 1024 && size.QuadPart >= 0 && static_cast<ULONGLONG>(size.QuadPart) <= maximum,
        "NATIVE_FILE_LIMIT");
    FILE_DISPOSITION_INFO remove{TRUE};
    requireWin32(SetFileInformationByHandle(file.value, FileDispositionInfo, &remove, sizeof(remove)) != 0,
        "NATIVE_PRIVATE_REMOVE_FAILED");
    const HANDLE removed = std::exchange(file.value, INVALID_HANDLE_VALUE);
    requireWin32(CloseHandle(removed) != 0, "NATIVE_PRIVATE_REMOVE_UNCONFIRMED");
}
}
