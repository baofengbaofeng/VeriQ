/**
 * The Windows vault helper serves only one bounded private-pipe request, using the current logon
 * token to call the mature Credential Manager and store a thirty-two-byte random key. There is no
 * arbitrary-command, credential-enumeration, user-switch, or prompt entry, and closing the control
 * input immediately ends this process to isolate calls that might be waiting on a system service.
 */
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <wincred.h>
#include <wincrypt.h>
#include <array>
#include <string>
#include <vector>
#include <thread>
#include <stdexcept>

namespace {
constexpr size_t frameLimit = 512;
using Key = std::array<BYTE, 32>;
void require(bool value) { if (!value) throw std::runtime_error("VAULT_REQUEST_FAILED"); }
void output(const std::string& value) {
    require(value.size() <= frameLimit);
    DWORD count = 0;
    require(WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), value.data(), static_cast<DWORD>(value.size()), &count,
        nullptr) && count == value.size());
}
std::string failure(DWORD error) {
    if (error == ERROR_NOT_FOUND) return "missing";
    if (error == ERROR_NO_SUCH_LOGON_SESSION || error == ERROR_NOT_SUPPORTED ||
        error == ERROR_SERVICE_NOT_ACTIVE) return "unavailable";
    return "failed";
}
bool uuid(const std::string& value) {
    if (value.size() != 36) return false;
    for (size_t i = 0; i < value.size(); ++i) {
        const char c = value[i];
        if (i == 8 || i == 13 || i == 18 || i == 23) { if (c != '-') return false; }
        else if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return false;
    }
    return true;
}
/**
 * Credential Manager target matching may ignore case, so the target component encodes each ASCII
 * byte of the original UUID rather than using the UUID text directly. The canonical lowercase hex
 * representation keeps inputs differing only in case as distinct identities, and the original
 * binding is never silently normalized or guessed to the latest version.
 */
std::wstring component(const std::string& value) {
    static constexpr wchar_t digits[] = L"0123456789abcdef";
    std::wstring result;
    for (const unsigned char c : value) { result += digits[c >> 4]; result += digits[c & 15]; }
    return result;
}
std::wstring target(const std::string& profile, const std::string& version) {
    require(uuid(profile) && uuid(version));
    return L"VeriQ/RuntimeVault/v1/" + component(profile) + L"/" + component(version);
}
/**
 * The pipe encoding of raw key bytes reuses the system Crypt32 standard Base64 implementation and
 * then applies padding-free URL alphabet substitution. After decoding, re-encoding must be exactly
 * equal and the length exactly thirty-two; truncation, non-canonical trailing bits, or using binary
 * content as a text key is not accepted.
 */
std::string encode(const BYTE* bytes) {
    DWORD size = 0;
    require(CryptBinaryToStringA(bytes, 32, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, nullptr, &size) != 0);
    std::string text(size, '\0');
    require(CryptBinaryToStringA(bytes, 32, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, text.data(), &size) != 0);
    while (!text.empty() && (text.back() == '\0' || text.back() == '=')) text.pop_back();
    for (char& c : text) { if (c == '+') c = '-'; else if (c == '/') c = '_'; }
    require(text.size() == 43);
    return text;
}
Key decode(const std::string& text) {
    require(text.size() == 43 &&
        text.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") ==
        std::string::npos);
    std::string base64 = text + "=";
    for (char& c : base64) { if (c == '-') c = '+'; else if (c == '_') c = '/'; }
    Key key{};
    DWORD size = static_cast<DWORD>(key.size());
    require(CryptStringToBinaryA(base64.data(), static_cast<DWORD>(base64.size()),
        CRYPT_STRING_BASE64 | CRYPT_STRING_STRICT, key.data(), &size, nullptr, nullptr) != 0);
    require(size == key.size() && encode(key.data()) == text);
    SecureZeroMemory(base64.data(), base64.size());
    return key;
}
struct Credential {
    PCREDENTIALW value = nullptr;
    ~Credential() {
        if (value) {
            if (value->CredentialBlob && value->CredentialBlobSize)
                SecureZeroMemory(value->CredentialBlob, value->CredentialBlobSize);
            CredFree(value);
        }
    }
};
void checkCredential(const Credential& credential, const std::wstring& name) {
    const auto* value = credential.value;
    require(value && value->Type == CRED_TYPE_GENERIC && value->Persist == CRED_PERSIST_LOCAL_MACHINE &&
        value->CredentialBlobSize == 32 && value->CredentialBlob && value->TargetName);
    require(CompareStringOrdinal(value->TargetName, -1, name.c_str(), -1, TRUE) == CSTR_EQUAL);
}
/**
 * Same-value writing first reads the exact target and compares all key bytes, and a conflict cannot
 * overwrite; a real absence permits exactly one CredWrite. This logic is not a cross-client CAS, and
 * the production profile still owns the exclusive transaction and unknown-result recovery; the
 * helper never automatically retries system modifications.
 */
std::string execute(const std::vector<std::string>& parts) {
    require(parts.size() >= 2 && parts[0] == "V1");
    const std::string& operation = parts[1];
    if (operation == "probe") {
        require(parts.size() == 2);
        Credential value;
        if (CredReadW(L"VeriQ/RuntimeVault/v1/probe", CRED_TYPE_GENERIC, 0, &value.value)) return "V1 ready\n";
        const DWORD error = GetLastError();
        return error == ERROR_NOT_FOUND ? "V1 ready\n" : "V1 " + failure(error) + "\n";
    }
    require(operation == "get" || operation == "set" || operation == "delete");
    require(parts.size() == (operation == "set" ? 5u : 4u));
    const auto name = target(parts[2], parts[3]);
    if (operation == "delete") {
        if (CredDeleteW(name.c_str(), CRED_TYPE_GENERIC, 0)) return "V1 ok\n";
        /**
         * The delete call has already entered the system credential service, so an error other than an
         * explicit absence cannot prove the service did not commit. The uncertain state is retained for
         * profile recovery; an unknown RPC or system failure is never collapsed into an ordinary safely
         * replayable failure.
         */
        return GetLastError() == ERROR_NOT_FOUND ? "V1 missing\n" : "V1 mutation-unconfirmed\n";
    }
    Credential previous;
    const bool found = CredReadW(name.c_str(), CRED_TYPE_GENERIC, 0, &previous.value) != 0;
    const DWORD error = found ? ERROR_SUCCESS : GetLastError();
    if (found) checkCredential(previous, name);
    else if (error != ERROR_NOT_FOUND) return "V1 " + failure(error) + "\n";
    if (operation == "get") return found ? "V1 ok " + encode(previous.value->CredentialBlob) + "\n" : "V1 missing\n";
    Key key = decode(parts[4]);
    if (found) {
        BYTE different = 0;
        for (size_t i = 0; i < key.size(); ++i) different |= key[i] ^ previous.value->CredentialBlob[i];
        SecureZeroMemory(key.data(), key.size());
        return different ? "V1 failed\n" : "V1 ok\n";
    }
    CREDENTIALW credential{};
    credential.Type = CRED_TYPE_GENERIC;
    credential.TargetName = const_cast<LPWSTR>(name.c_str());
    credential.CredentialBlobSize = static_cast<DWORD>(key.size());
    credential.CredentialBlob = key.data();
    credential.Persist = CRED_PERSIST_LOCAL_MACHINE;
    const BOOL written = CredWriteW(&credential, 0);
    SecureZeroMemory(key.data(), key.size());
    /**
     * CredWrite has received one complete modification request, and a failed return provides no
     * cross-service commit receipt, so every unsuccessful return conservatively retains commit
     * uncertainty. The caller can only read back and reconcile the original exact version; it never
     * generates a replacement key or directly replays the write.
     */
    return written ? "V1 ok\n" : "V1 mutation-unconfirmed\n";
}
}

/**
 * After the request frame is fully read, a separate thread monitors only the anonymous control
 * input; extra data or EOF immediately ends the owned helper. Normal completion exits the process to
 * close that thread, and the parent host must still wait for the real exit and pipe close rather than
 * treating a termination request as already released resources.
 */
int wmain(int argc, wchar_t**) {
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
    try {
        require(argc == 1);
        require(SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) != 0);
        const HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
        require(GetFileType(input) == FILE_TYPE_PIPE && GetFileType(GetStdHandle(STD_OUTPUT_HANDLE)) == FILE_TYPE_PIPE);
        std::string frame;
        for (;;) {
            char c = 0;
            DWORD count = 0;
            if (!ReadFile(input, &c, 1, &count, nullptr) || count != 1) ExitProcess(125);
            if (c == '\n') break;
            require(c >= 32 && c <= 126 && frame.size() + 1 < frameLimit);
            frame += c;
        }
        std::vector<std::string> parts;
        size_t start = 0;
        for (size_t i = 0; i <= frame.size(); ++i) {
            if (i == frame.size() || frame[i] == ' ') {
                require(i > start);
                parts.push_back(frame.substr(start, i - start));
                start = i + 1;
            }
        }
        require(parts.size() <= 5);
        std::thread([input] {
            char extra = 0;
            DWORD count = 0;
            ReadFile(input, &extra, 1, &count, nullptr);
            ExitProcess(125);
        }).detach();
#ifdef VERIQ_VAULT_TEST_GATE
        /**
         * The isolated test target waits only after a real control monitor is established, to observe
         * host timeout and parent death, and the official target does not compile this latch. This branch
         * calls no system credential API and never disguises an artificial wait as latency or locking
         * actually occurring in the system service.
         */
        output("V1 test-ready\n");
        Sleep(INFINITE);
#else
        const auto response = execute(parts);
        SecureZeroMemory(frame.data(), frame.size());
        for (auto& part : parts) SecureZeroMemory(part.data(), part.size());
        output(response);
#endif
        return 0;
    } catch (...) { return 2; }
}
