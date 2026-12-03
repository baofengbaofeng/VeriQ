/**
 * The SQLite private session holds only the ancestor chain for the fixed local database purpose,
 * and Node24 SQLite opens the original database and performs WAL/FULL commits itself while that
 * chain is still live. This verifies the regular single-link file and the current SID; it does not
 * disguise a Windows directory-handle flush as persistence capability and touches neither SQL nor
 * Job stop proofs.
 */
#pragma once
#include "windows-files.h"
#include <memory>

namespace veriq {
/**
 * The fixed directory capability forbids delete sharing to preserve the naming binding from the
 * volume root to the final database directory; the database itself is created only when missing
 * and never truncates existing content. Auxiliary files inherit the current user's private
 * directory ACL from SQLite, and pre-existing wide permissions or reparse objects are rejected
 * rather than repaired.
 */
class PrivateSqliteDirectory {
    std::unique_ptr<DirectoryChain> directory;
    std::wstring filename;
public:
    /**
     * Only the two host database names and their matching fixed-purpose directories can enter this
     * class, and ancestor-chain creation uses an inheritable DACL for the current SID. Ordinary
     * configuration, vault, or business files cannot use this entry to gain a larger file quota, a
     * persistence claim, or arbitrary-path retirement capability.
     */
    PrivateSqliteDirectory(const std::wstring& input, const std::wstring& name, bool create = true) : filename(name) {
        const FilePath path(input);
        require(!path.parts.empty() && (name == L"veriq-online.sqlite" || name == L"veriq.sqlite"),
            "NATIVE_SQLITE_PURPOSE_INVALID");
        directory = std::make_unique<DirectoryChain>(path, path.parts.size(), create, create ? FILE_ADD_FILE : 0);
        directory->verifyPrivateDirectory();
        PrivateSecurity security;
        {
            bool body = false;
            for (const auto& suffix : {L"", L"-wal", L"-shm", L"-journal"}) {
                try {
                    auto observed = relativeFile(directory->handle(), filename + suffix,
                        READ_CONTROL | FILE_READ_ATTRIBUTES,
                        FILE_OPEN, FILE_NON_DIRECTORY_FILE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
                    verifyPrivateChild(observed.value, *directory); checked(observed.value);
                    if (suffix[0] == L'\0') body = true;
                    else require(body, "NATIVE_SQLITE_ORPHAN_AUXILIARY");
                    const HANDLE checkedFile = std::exchange(observed.value, INVALID_HANDLE_VALUE);
                    requireWin32(CloseHandle(checkedFile) != 0, "NATIVE_SQLITE_CLOSE_UNCONFIRMED");
                } catch (const NativeFailure& error) { if (error.win32 != ERROR_FILE_NOT_FOUND) throw; }
            }
            if (!create) {
                if (!body) throw NativeFailure("NATIVE_PATH_UNAVAILABLE", ERROR_FILE_NOT_FOUND);
                validate(); return;
            }
        }
        auto file = relativeFile(directory->handle(), filename,
            GENERIC_READ | GENERIC_WRITE | READ_CONTROL | FILE_READ_ATTRIBUTES,
            FILE_OPEN_IF, FILE_NON_DIRECTORY_FILE, FILE_SHARE_READ | FILE_SHARE_WRITE,
            security.attributes.lpSecurityDescriptor);
        verifyPrivateChild(file.value, *directory);
        checked(file.value);
        const HANDLE created = std::exchange(file.value, INVALID_HANDLE_VALUE);
        requireWin32(CloseHandle(created) != 0, "NATIVE_SQLITE_CLOSE_UNCONFIRMED");
        validate();
    }
    /**
     * The link count and size of the same real file are read through the already-open handle, and an
     * externally hard-linked database or oversized WAL is rejected as this archive's state. This
     * check does not read the database body and does not expand the original read limits of general
     * private configuration or credential envelopes.
     */
    static void checked(HANDLE file) {
        require(!(plainFile(file) & FILE_ATTRIBUTE_DIRECTORY), "NATIVE_SQLITE_FILE_INVALID");
        BY_HANDLE_FILE_INFORMATION info{};
        requireWin32(GetFileInformationByHandle(file, &info) != 0, "NATIVE_SQLITE_METADATA_FAILED");
        require(info.nNumberOfLinks == 1 && info.nFileSizeHigh == 0 && info.nFileSizeLow <= 512 * 1024 * 1024,
            "NATIVE_SQLITE_FILE_LIMIT");
    }
    /**
     * The four exact names are re-verified before every SQLite open, transaction commit, and
     * history read; a missing auxiliary file is a valid lifecycle state, but a missing main body is
     * not. The native parent chain stays alive, and unknown permissions, file type, owner, or close
     * errors stop the caller from deriving further.
     */
    void validate() const {
        require(directory != nullptr, "NATIVE_SQLITE_SESSION_CLOSED");
        directory->validate();
        directory->verifyPrivateDirectory();
        for (const auto& suffix : {L"", L"-wal", L"-shm", L"-journal"}) {
            try {
                auto file = relativeFile(directory->handle(), filename + suffix, READ_CONTROL | FILE_READ_ATTRIBUTES,
                    FILE_OPEN, FILE_NON_DIRECTORY_FILE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
                verifyPrivateChild(file.value, *directory);
                checked(file.value);
                const HANDLE observed = std::exchange(file.value, INVALID_HANDLE_VALUE);
                requireWin32(CloseHandle(observed) != 0, "NATIVE_SQLITE_CLOSE_UNCONFIRMED");
            } catch (const NativeFailure& error) {
                if (suffix[0] == L'\0' || error.win32 != ERROR_FILE_NOT_FOUND) throw;
            }
        }
    }
    /**
     * Explicit close releases the entire actual ancestor chain one by one and preserves the first
     * system close error, revoking this object's capability before reporting the error. Garbage
     * collection only releases resources as a fallback and must not be interpreted by callers as
     * proof that SQLite committed or the native stop was completed.
     */
    void close() {
        auto owned = std::move(directory);
        if (owned) owned->close();
    }
};
}
