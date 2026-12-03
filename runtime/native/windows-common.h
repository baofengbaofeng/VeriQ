/**
 * Windows native boundaries uniformly use the current user SID, a protected DACL, and precise
 * FILETIME identity; handles are released through a single owner, and any permission-check failure
 * throws a stable error instead of falling back to public pipes or PID-only operations.
 */
#pragma once
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <string>
#include <vector>
#include <stdexcept>
#include <utility>

namespace veriq {
/**
 * Native failures carry a fixed source error code and the Win32 state at call time, while the
 * system code for logical-condition failures is fixed at zero. The attached bits represent only the
 * ACL check result and store no path, SID, or business data, so asynchronous pipe diagnostics do not
 * lose the real failure cause during exception unwinding.
 */
class NativeFailure : public std::runtime_error {
public:
    DWORD win32;
    DWORD checks;
    NativeFailure(const char* code, DWORD system = 0, DWORD evidence = 0) : std::runtime_error(code), win32(
        system), checks(evidence) {}
};
/**
 * Each kernel handle has exactly one releaser in this layer; a move clears the original value, and
 * leaving scope by exception still closes the resource. Invalid and null handles are uniformly
 * rejected, and a bare HANDLE value may never be passed to JavaScript or treated as a Node file
 * descriptor.
 */
class Handle {
public:
    HANDLE value = INVALID_HANDLE_VALUE;
    explicit Handle(HANDLE handle = INVALID_HANDLE_VALUE) : value(handle) {}
    ~Handle() { if (valid()) CloseHandle(value); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    Handle(Handle&& other) noexcept : value(std::exchange(other.value, INVALID_HANDLE_VALUE)) {}
    bool valid() const { return value != INVALID_HANDLE_VALUE && value != nullptr; }
};
inline void require(bool ok, const char* code) { if (!ok) throw NativeFailure(code); }
inline void requireWin32(bool ok, const char* code) { if (!ok) throw NativeFailure(code, GetLastError()); }
inline std::wstring wide(const std::string& text) {
    if (text.empty()) return {};
    int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr,
        0);
    require(size > 0 && text.find('\0') == std::string::npos, "NATIVE_UTF8_INVALID");
    std::wstring result(size, L'\0');
    require(MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), result.data(
        ), size) == size, "NATIVE_UTF8_INVALID");
    return result;
}
inline std::string utf8(const std::wstring& text) {
    if (text.empty()) return {};
    int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr,
        0, nullptr, nullptr);
    require(size > 0, "NATIVE_UTF16_INVALID");
    std::string result(size, '\0');
    require(WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), result.data(
        ), size, nullptr, nullptr) == size, "NATIVE_UTF16_INVALID");
    return result;
}
inline std::wstring processSid(HANDLE process) {
    HANDLE raw = nullptr;
    requireWin32(OpenProcessToken(process, TOKEN_QUERY, &raw) != 0, "NATIVE_TOKEN_UNAVAILABLE");
    Handle token(raw);
    DWORD size = 0;
    GetTokenInformation(token.value, TokenUser, nullptr, 0, &size);
    require(size > 0 && size <= 65536, "NATIVE_TOKEN_INVALID");
    std::vector<BYTE> data(size);
    requireWin32(GetTokenInformation(token.value, TokenUser, data.data(), size, &size) != 0, "NATIVE_TOKEN_INVALID");
    LPWSTR value = nullptr;
    requireWin32(ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(data.data())->User.Sid, &value) != 0,
        "NATIVE_SID_INVALID");
    std::wstring sid(value);
    LocalFree(value);
    return sid;
}
inline std::wstring currentSid() { return processSid(GetCurrentProcess()); }
inline std::string creationTime(HANDLE process) {
    FILETIME creation{}, exit{}, kernel{}, user{};
    require(GetProcessTimes(process, &creation, &exit, &kernel, &user) != 0, "NATIVE_IDENTITY_UNAVAILABLE");
    ULARGE_INTEGER exact{};
    exact.LowPart = creation.dwLowDateTime;
    exact.HighPart = creation.dwHighDateTime;
    return std::to_string(exact.QuadPart);
}
/**
 * The stop event name binds a random nonce, the daemon and worker PIDs, and the full FILETIME, and
 * both sides must generate the name from the same ownership relation. The creation time always
 * remains a decimal string without any floating-point conversion, and the old name that opens
 * another task's event from the nonce alone is not supported.
 */
inline std::wstring stopEventName(const std::wstring& nonce, DWORD guardianPid, const std::string& guardianTime,
    DWORD workerPid, const std::string& workerTime) {
    return L"Local\\VeriQ-stop-" + nonce + L"-" + std::to_wstring(guardianPid) + L"-" + wide(guardianTime) +
        L"-" + std::to_wstring(workerPid) + L"-" + wide(workerTime);
}
/**
 * The current user's exclusive protected DACL is installed when the object is created, and a
 * directory may explicitly let current SID permissions inherit to child objects created by the
 * library. Handles are non-inheritable by default, and only explicit child-process standard streams
 * may inherit, avoiding the exposure window of creating a public file and tightening it afterward.
 */
class PrivateSecurity {
    PSECURITY_DESCRIPTOR descriptor = nullptr;
public:
    SECURITY_ATTRIBUTES attributes{};
    explicit PrivateSecurity(bool inherit = false, bool children = false) {
        const auto sid = currentSid();
        const auto sddl = L"O:" + sid + (children ? L"D:P(A;OICI;GA;;;" : L"D:P(A;;GA;;;") + sid + L")";
        require(ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor,
            nullptr) != 0, "NATIVE_DACL_FAILED");
        attributes = {sizeof(SECURITY_ATTRIBUTES), descriptor, inherit ? TRUE : FALSE};
    }
    ~PrivateSecurity() { if (descriptor) LocalFree(descriptor); }
    PrivateSecurity(const PrivateSecurity&) = delete;
    PrivateSecurity& operator=(const PrivateSecurity&) = delete;
};
/**
 * The ACL check uses the already-open handle to reject owners other than the current user and extra
 * allow entries, and by default still requires a protected, non-inherited single current SID. The
 * file adapter permits inherited entries only when it already holds a private parent chain; pipes
 * and kernel objects do not use this exception.
 */
inline void verifyPrivate(HANDLE handle, SE_OBJECT_TYPE type = SE_FILE_OBJECT, bool privateParent = false) {
    require(!privateParent || type == SE_FILE_OBJECT, "NATIVE_ACL_NOT_PRIVATE");
    PSID owner = nullptr;
    PACL acl = nullptr;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    const DWORD securityError = GetSecurityInfo(handle, type, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        &owner, nullptr, &acl, nullptr, &descriptor);
    if (securityError != ERROR_SUCCESS) throw NativeFailure("NATIVE_ACL_UNAVAILABLE", securityError);
    bool valid = false;
    LPWSTR ownerText = nullptr;
    LPWSTR aceText = nullptr;
    SECURITY_DESCRIPTOR_CONTROL control = 0;
    DWORD revision = 0;
    void* rawAce = nullptr;
    DWORD checks = owner ? 1 : 0;
    if (acl) checks |= 2;
    if (acl && acl->AceCount == 1) checks |= 4;
    if (owner && acl && acl->AceCount == 1 && ConvertSidToStringSidW(owner, &ownerText) &&
        GetSecurityDescriptorControl(descriptor, &control, &revision) && ((control & SE_DACL_PROTECTED)
            || privateParent) &&
        GetAce(acl, 0, &rawAce)) {
        checks |= 8;
        auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(rawAce);
        if (ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE) checks |= 16;
        if (!(ace->Header.AceFlags & INHERITED_ACE)) checks |= 32;
        if (ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE && (!(ace->Header.AceFlags & INHERITED_ACE)
            || privateParent) &&
            ((control & SE_DACL_PROTECTED) || (ace->Header.AceFlags & INHERITED_ACE)) &&
            ConvertSidToStringSidW(&ace->SidStart, &aceText)) {
            const auto sid = currentSid();
            if (sid == ownerText) checks |= 64;
            if (sid == aceText) checks |= 128;
            valid = sid == ownerText && sid == aceText;
        }
    }
    if (control & SE_DACL_PROTECTED) checks |= 256;
    if (ownerText) LocalFree(ownerText);
    if (aceText) LocalFree(aceText);
    if (descriptor) LocalFree(descriptor);
    if (!valid) throw NativeFailure("NATIVE_ACL_NOT_PRIVATE", 0, checks);
}
inline void writeAll(HANDLE handle, const std::string& bytes) {
    size_t offset = 0;
    while (offset < bytes.size()) {
        DWORD written = 0;
        require(WriteFile(handle, bytes.data() + offset, static_cast<DWORD>(bytes.size() - offset), &written, nullptr)
            && written > 0, "NATIVE_WRITE_FAILED");
        offset += written;
    }
}
inline std::wstring quote(const std::wstring& input) {
    std::wstring result = L"\"";
    size_t slashes = 0;
    for (wchar_t c : input) {
        if (c == L'\\') { ++slashes; continue; }
        result.append(c == L'"' ? slashes * 2 + 1 : slashes, L'\\');
        slashes = 0;
        result += c;
    }
    result.append(slashes * 2, L'\\');
    return result + L"\"";
}
}
