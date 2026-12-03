/**
 * Local retention retirement accepts only the finite regular files listed by a trusted manifest;
 * the body is passed to the system SHA256 in fixed buffers and only then is the same actual handle
 * deleted. A read-only cache is first isolated to a dedicated retirement name through a real
 * directory handle, and only afterward is the read-only bit cleared. This expands no credential or
 * configuration read capacity and returns neither body nor handle to JavaScript.
 */
#pragma once
#include "windows-files.h"
#include <wincrypt.h>
#include <map>
#include <set>
#include <algorithm>
#include <memory>

namespace veriq {
/**
 * Every manifest entry gets its exact length and digest from a host-verified resource or an
 * uploaded report, and native code rechecks the regular single-link file and reads it in a stream.
 * The same handle refuses write sharing, and the actual deletion is still performed by this
 * verified entity rather than reopening by full path after the check.
 */
struct RetentionFile { std::wstring path; unsigned long long size; std::string sha256; };
inline std::string retentionDigest(HANDLE file, unsigned long long expected) {
    HCRYPTPROV provider = 0;
    HCRYPTHASH hash = 0;
    requireWin32(CryptAcquireContextW(&provider, nullptr, nullptr, PROV_RSA_AES, CRYPT_VERIFYCONTEXT) != 0,
        "NATIVE_RETENTION_HASH_FAILED");
    try {
        requireWin32(CryptCreateHash(provider, CALG_SHA_256, 0, 0, &hash) != 0, "NATIVE_RETENTION_HASH_FAILED");
        unsigned long long total = 0;
        BYTE bytes[65536];
        for (;;) {
            DWORD count = 0;
            requireWin32(ReadFile(file, bytes, sizeof(bytes), &count, nullptr) != 0, "NATIVE_RETENTION_READ_FAILED");
            if (!count) break;
            total += count;
            require(total <= expected && CryptHashData(hash, bytes, count, 0) != 0, "NATIVE_RETENTION_HASH_FAILED");
        }
        require(total == expected, "NATIVE_RETENTION_SIZE_CHANGED");
        BYTE digest[32]; DWORD count = sizeof(digest);
        requireWin32(CryptGetHashParam(hash, HP_HASHVAL, digest, &count, 0) != 0, "NATIVE_RETENTION_HASH_FAILED");
        require(count == 32, "NATIVE_RETENTION_HASH_FAILED");
        const char* hex = "0123456789abcdef";
        std::string value;
        for (const auto byte : digest) { value += hex[byte >> 4]; value += hex[byte & 15]; }
        const BOOL hashClosed = CryptDestroyHash(hash); hash = 0;
        const BOOL providerClosed = CryptReleaseContext(provider, 0); provider = 0;
        require(hashClosed && providerClosed, "NATIVE_RETENTION_HASH_CLOSE_FAILED");
        return value;
    } catch (...) {
        if (hash) CryptDestroyHash(hash);
        if (provider) CryptReleaseContext(provider, 0);
        throw;
    }
}
/**
 * The system file ID and length must stay stable before and after the streaming digest, and hard
 * links, non-current users, reparse points, or directory objects are all rejected. The read-only
 * attribute may be cleared only for an already-isolated cache; the report evidence original
 * directory does not thereby gain the ability to change permissions or delete unknown files.
 */
inline void retireRetentionFile(const DirectoryChain& parent, const std::wstring& name, const RetentionFile& expected,
    bool isolated) {
    auto file = relativeFile(parent.handle(), name, GENERIC_READ | DELETE | READ_CONTROL | FILE_READ_ATTRIBUTES | (
        isolated ? FILE_WRITE_ATTRIBUTES : 0),
        FILE_OPEN, FILE_NON_DIRECTORY_FILE, FILE_SHARE_READ);
    verifyPrivateChild(file.value, parent);
    BY_HANDLE_FILE_INFORMATION before{};
    requireWin32(GetFileInformationByHandle(file.value, &before) != 0, "NATIVE_RETENTION_METADATA_FAILED");
    const unsigned long long size = (static_cast<unsigned long long>(before.nFileSizeHigh) << 32) | before.nFileSizeLow;
    require(before.nNumberOfLinks == 1 && size == expected.size && size <= 32 * 1024 * 1024 &&
        retentionDigest(file.value, size) == expected.sha256, "NATIVE_RETENTION_FILE_CHANGED");
    BY_HANDLE_FILE_INFORMATION after{};
    requireWin32(GetFileInformationByHandle(file.value, &after) != 0, "NATIVE_RETENTION_METADATA_FAILED");
    require(before.dwVolumeSerialNumber == after.dwVolumeSerialNumber && before.nFileIndexHigh == after.nFileIndexHigh
        &&
        before.nFileIndexLow == after.nFileIndexLow && before.nFileSizeHigh == after.nFileSizeHigh
            && before.nFileSizeLow == after.nFileSizeLow &&
        before.ftLastWriteTime.dwHighDateTime == after.ftLastWriteTime.dwHighDateTime
            && before.ftLastWriteTime.dwLowDateTime == after.ftLastWriteTime.dwLowDateTime,
        "NATIVE_RETENTION_FILE_CHANGED");
    if (isolated && (after.dwFileAttributes & FILE_ATTRIBUTE_READONLY)) {
        FILE_BASIC_INFO attributes{};
        requireWin32(GetFileInformationByHandleEx(file.value, FileBasicInfo, &attributes, sizeof(attributes)) != 0,
            "NATIVE_RETENTION_METADATA_FAILED");
        attributes.FileAttributes &= ~FILE_ATTRIBUTE_READONLY;
        requireWin32(SetFileInformationByHandle(file.value, FileBasicInfo, &attributes, sizeof(attributes)) != 0,
            "NATIVE_RETENTION_ATTRIBUTE_FAILED");
    }
    parent.validate();
    FILE_DISPOSITION_INFO remove{TRUE};
    requireWin32(SetFileInformationByHandle(file.value, FileDispositionInfo, &remove, sizeof(remove)) != 0,
        "NATIVE_RETENTION_REMOVE_FAILED");
    const HANDLE removed = std::exchange(file.value, INVALID_HANDLE_VALUE);
    requireWin32(CloseHandle(removed) != 0, "NATIVE_RETENTION_REMOVE_UNCONFIRMED");
}
/**
 * The raw evidence entry's directory suffix is fixed to offline/work/Attempt/evidence, and the file
 * name can only be one report manifest member. It performs no recursion or permission repair; a
 * genuine absence is completed idempotently by an explicit outer mapping, while other read, digest,
 * or close errors remain failures.
 */
inline void retirePrivateEvidence(const std::wstring& input, const RetentionFile& expected) {
    const FilePath path(input);
    const auto size = path.parts.size();
    require(size >= 5 && path.parts[size - 5] == L"offline" && path.parts[size - 4] == L"work" &&
        (path.parts[size - 2] == L"evidence" || (path.parts[size - 2] == L"metadata" && path.parts.back(
            ) == L"report-display.json")), "NATIVE_RETENTION_PURPOSE_INVALID");
    DirectoryChain parent(path, size - 1);
    parent.verifyPrivateDirectory();
    retireRetentionFile(parent, path.parts.back(), expected, false);
    parent.close();
}
/**
 * Manifest paths can be opened only step by step inside the isolated cache root, and every
 * intermediate directory keeps the ancestor chain and does not share deletion. All finite objects
 * are enumerated first to confirm there is no file outside the manifest, and only then are allowed
 * members deleted; therefore an unknown subdirectory, link, or extra content preserves the whole
 * retirement scene instead of being recursively rm'd.
 */
inline void retirePrivateInventory(const std::wstring& input, const std::wstring& original,
    const std::wstring& retiring,
    const std::vector<RetentionFile>& files) {
    fileComponent(original); fileComponent(retiring);
    require(original.size() == 36 && original.find_first_not_of(L"0123456789abcdef-") == std::wstring::npos &&
        retiring.size() == 52 && retiring.substr(0, 16) == L".veriq-retiring-" && retiring.substr(16) == original,
        "NATIVE_RETENTION_NAME_INVALID");
    const FilePath root(input);
    require(!root.parts.empty() && root.parts.back() == L"bundles" && files.size() <= 4098,
        "NATIVE_RETENTION_PURPOSE_INVALID");
    DirectoryChain parent(root, root.parts.size(), false, FILE_ADD_SUBDIRECTORY);
    parent.verifyPrivateDirectory();
    bool hasOriginal = false, hasRetiring = false;
    const auto exists = [&](const std::wstring& name) {
        try {
            auto file = relativeFile(parent.handle(), name, READ_CONTROL | FILE_READ_ATTRIBUTES, FILE_OPEN,
                FILE_DIRECTORY_FILE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
            verifyPrivateChild(file.value, parent); return true;
        } catch (const NativeFailure& error) { if (error.win32 == ERROR_FILE_NOT_FOUND) return false; throw; }
    };
    hasOriginal = exists(original); hasRetiring = exists(retiring);
    require(!(hasOriginal && hasRetiring), "NATIVE_RETENTION_NAMESPACE_CONFLICT");
    if (!hasOriginal && !hasRetiring) { parent.close(); return; }
    std::unique_ptr<Handle> heldTree;
    if (hasOriginal) {
        auto tree = relativeFile(parent.handle(), original, DELETE | READ_CONTROL | FILE_READ_ATTRIBUTES,
            FILE_OPEN, FILE_DIRECTORY_FILE, FILE_SHARE_READ | FILE_SHARE_WRITE);
        verifyPrivateChild(tree.value, parent);
        const size_t size = offsetof(NativeFileRenameInformation, FileName) + retiring.size() * sizeof(wchar_t);
        std::vector<BYTE> storage(size);
        auto* rename = reinterpret_cast<NativeFileRenameInformation*>(storage.data());
        rename->ReplaceIfExists = FALSE; rename->RootDirectory = parent.handle();
        rename->FileNameLength = static_cast<DWORD>(retiring.size() * sizeof(wchar_t));
        std::memcpy(rename->FileName, retiring.data(), rename->FileNameLength);
        IO_STATUS_BLOCK statusBlock{};
        const auto status = NtSetInformationFile(tree.value, &statusBlock, rename, static_cast<ULONG>(size),
            static_cast<FILE_INFORMATION_CLASS>(10));
        require(status == 0 && statusBlock.Status == 0, "NATIVE_RETENTION_ISOLATION_UNCONFIRMED");
        heldTree = std::make_unique<Handle>(std::move(tree));
    } else {
        heldTree = std::make_unique<Handle>(relativeFile(parent.handle(), retiring,
            DELETE | READ_CONTROL | FILE_READ_ATTRIBUTES,
            FILE_OPEN, FILE_DIRECTORY_FILE, FILE_SHARE_READ | FILE_SHARE_WRITE));
        verifyPrivateChild(heldTree->value, parent);
    }
    const std::wstring base = input + L"\\" + retiring;
    std::map<std::wstring, RetentionFile> inventory;
    std::set<std::wstring> directories;
    unsigned long long bytes = 0;
    for (const auto& file : files) {
        require(file.size <= 32 * 1024 * 1024 && file.sha256.size() == 64 && file.sha256.find_first_not_of(
            "0123456789abcdef") == std::string::npos,
            "NATIVE_RETENTION_INVENTORY_INVALID");
        std::wstring path = file.path;
        require(!path.empty() && path.size() <= 240 && path.find(L'\\') == std::wstring::npos,
            "NATIVE_RETENTION_INVENTORY_INVALID");
        size_t start = 0; unsigned depth = 0;
        for (;;) {
            const auto end = path.find(L'/', start);
            fileComponent(path.substr(start, end == std::wstring::npos ? end : end - start));
            require(++depth <= 16, "NATIVE_RETENTION_INVENTORY_INVALID");
            if (end == std::wstring::npos) break;
            directories.insert(path.substr(0, end)); start = end + 1;
        }
        require(inventory.emplace(path, file).second, "NATIVE_RETENTION_INVENTORY_INVALID");
        bytes += file.size; require(bytes <= 128 * 1024 * 1024, "NATIVE_RETENTION_INVENTORY_LIMIT");
    }
    size_t seen = 0;
    const auto scan = [&](const auto& walk, const std::wstring& relative) -> void {
        const auto full = relative.empty() ? base : base + L"\\" + relative;
        const FilePath path(full);
        DirectoryChain directory(path, path.parts.size(), false, FILE_LIST_DIRECTORY,
            true); directory.verifyPrivateDirectory();
        std::vector<BYTE> buffer(65536);
        bool restart = true;
        for (;;) {
            const BOOL ok = GetFileInformationByHandleEx(directory.handle(),
                restart ? FileIdBothDirectoryRestartInfo : FileIdBothDirectoryInfo, buffer.data(), static_cast<DWORD>(
                    buffer.size()));
            restart = false;
            if (!ok) { if (GetLastError() == ERROR_NO_MORE_FILES) break; throw NativeFailure(
                "NATIVE_RETENTION_ENUMERATION_FAILED", GetLastError()); }
            auto* entry = reinterpret_cast<FILE_ID_BOTH_DIR_INFO*>(buffer.data());
            for (;;) {
                const std::wstring name(entry->FileName, entry->FileNameLength / sizeof(wchar_t));
                if (name != L"." && name != L"..") {
                    require(++seen <= 8192 && !(entry->FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT),
                        "NATIVE_RETENTION_UNKNOWN_MEMBER");
                    const auto child = relative.empty() ? name : relative + L"/" + name;
                    if (entry->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                        require(directories.count(child) == 1, "NATIVE_RETENTION_UNKNOWN_MEMBER"); walk(walk, child);
                    } else require(inventory.count(child) == 1, "NATIVE_RETENTION_UNKNOWN_MEMBER");
                }
                if (!entry->NextEntryOffset) break;
                entry = reinterpret_cast<FILE_ID_BOTH_DIR_INFO*>(reinterpret_cast<BYTE*>(
                    entry) + entry->NextEntryOffset);
            }
        }
        directory.close();
    };
    scan(scan, L"");
    for (const auto& [relative, expected] : inventory) {
        std::wstring full = base + L"\\" + relative;
        std::replace(full.begin(), full.end(), L'/', L'\\');
        try {
            const FilePath path(full); DirectoryChain directory(path, path.parts.size() - 1, false, 0,
                true); directory.verifyPrivateDirectory();
            retireRetentionFile(directory, path.parts.back(), expected, true);
            directory.close();
        } catch (const NativeFailure& error) { if (error.win32 != ERROR_FILE_NOT_FOUND
            && error.win32 != ERROR_PATH_NOT_FOUND) throw; }
    }
    std::vector<std::wstring> ordered(directories.begin(), directories.end());
    std::sort(ordered.begin(), ordered.end(), [](const auto& a, const auto& b) { return a.size() > b.size(); });
    for (auto relative : ordered) {
        std::wstring full = relative.empty() ? base : base + L"\\" + relative;
        std::replace(full.begin(), full.end(), L'/', L'\\');
        try {
            const FilePath path(full); DirectoryChain directory(path, path.parts.size() - 1, false, 0,
                true); directory.verifyPrivateDirectory();
            auto tree = relativeFile(directory.handle(), path.parts.back(),
                DELETE | READ_CONTROL | FILE_READ_ATTRIBUTES,
                FILE_OPEN, FILE_DIRECTORY_FILE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
            verifyPrivateChild(tree.value, directory);
            FILE_DISPOSITION_INFO remove{TRUE};
            requireWin32(SetFileInformationByHandle(tree.value, FileDispositionInfo, &remove, sizeof(remove)) != 0,
                "NATIVE_RETENTION_REMOVE_FAILED");
            const HANDLE removed = std::exchange(tree.value, INVALID_HANDLE_VALUE);
            requireWin32(CloseHandle(removed) != 0, "NATIVE_RETENTION_REMOVE_UNCONFIRMED");
            directory.close();
        } catch (const NativeFailure& error) { if (error.win32 != ERROR_FILE_NOT_FOUND
            && error.win32 != ERROR_PATH_NOT_FOUND) throw; }
    }
    FILE_DISPOSITION_INFO removeRoot{TRUE};
    requireWin32(SetFileInformationByHandle(heldTree->value, FileDispositionInfo, &removeRoot, sizeof(removeRoot)) != 0,
        "NATIVE_RETENTION_REMOVE_FAILED");
    const HANDLE removedRoot = std::exchange(heldTree->value, INVALID_HANDLE_VALUE);
    requireWin32(CloseHandle(removedRoot) != 0, "NATIVE_RETENTION_REMOVE_UNCONFIRMED");
    parent.close();
}
}
