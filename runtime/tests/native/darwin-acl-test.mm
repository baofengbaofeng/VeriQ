/**
 * This program constructs only in-memory SecAccess templates and public type trees, and does not create, open, read, or
 * lock any persistent keychain; cross-process snapshots pass only through anonymous pipes and are compared inside the
 * parent process, and stdout reports only fixed results without leaking signing subject content.
 */
#include "../../native/vault/darwin-acl.hpp"
#include <sys/wait.h>
#include <sys/event.h>
#include <mach-o/dyld.h>
#include <limits.h>
#include <functional>
#include <cerrno>

using namespace veriq;
namespace {
/**
 * The state regression passes only explicitly marked synthetic public OSStatus values to the error boundary and
 * classifier shared with production, without calling the keychain service or claiming to have observed a service
 * failure; the test verifies original-code propagation, the classification convention for real state facts, and the
 * modified-uncertainty priority, emitting only a fixed marker on failure.
 */
bool securityStatusRegression() {
    const auto captured = [](OSStatus code) {
        try { requireSecurity(code); return static_cast<OSStatus>(errSecSuccess); }
        catch (...) { return securityFailureCode(std::current_exception()); }
    };
    const SecKeychainStatus unlocked = kSecUnlockStateStatus | kSecReadPermStatus;
    bool correct = captured(errSecSuccess) == errSecSuccess;
    const OSStatus unavailable[] = {errSecNotAvailable, errSecNoDefaultKeychain, errSecNoSuchKeychain,
        errSecInvalidKeychain};
    for (OSStatus code : unavailable) {
        const OSStatus observed = captured(code);
        correct = observed == code && correct;
        correct = strcmp(securityFailureStatus(observed, errSecAuthFailed, 0, true, false), "unavailable") == 0 &&
            correct;
        correct = strcmp(securityFailureStatus(errSecAuthFailed, code, 0, true, false), "unavailable") == 0 && correct;
        correct = strcmp(securityFailureStatus(errSecAuthFailed, code, 0, false, false), "failed") == 0 && correct;
        correct = strcmp(securityFailureStatus(observed, code, 0, true, true), "mutation-unconfirmed") == 0 && correct;
    }
    OSStatus structural = errSecSuccess;
    try { require(false); }
    catch (...) { structural = securityFailureCode(std::current_exception()); }
    correct = structural == errSecAuthFailed && correct;
    correct = strcmp(securityFailureStatus(structural, errSecSuccess, unlocked, true, false), "failed") == 0 && correct;
    correct = strcmp(securityFailureStatus(errSecAuthFailed, errSecNotAvailable, 0, true, false), "unavailable") == 0 &&
        correct;
    correct = strcmp(securityFailureStatus(errSecAuthFailed, errSecAuthFailed, 0, true, false), "failed") == 0 &&
        correct;
    correct = strcmp(securityFailureStatus(errSecAuthFailed, errSecSuccess, 0, true, false), "locked") == 0 && correct;
    correct = strcmp(securityFailureStatus(errSecAuthFailed, errSecSuccess, 0, false, false), "failed") == 0 && correct;
    correct = strcmp(securityFailureStatus(errSecItemNotFound, errSecSuccess, unlocked, true, false), "failed") == 0 &&
        correct;
    correct = strcmp(securityFailureStatus(errSecNotAvailable, errSecSuccess, 0, true, true),
        "mutation-unconfirmed") == 0 && correct;
    correct = strcmp(securityFailureStatus(errSecAuthFailed, errSecNotAvailable, 0, false, true),
        "mutation-unconfirmed") == 0 && correct;
    return correct;
}

/**
 * The real parent-death check has a re-executed dedicated parent process hold the helper input until the ancestor
 * completes kernel exit-observation registration for the exact PID; the parent retains the unreaped child relation,
 * preventing the PID from being reclaimed before registration or a name scan from substituting for real ownership.
 */
int pipeOwner(const char *self) {
    try {
        std::string helper(self);
        helper.replace(helper.find_last_of('/') + 1, std::string::npos, "veriq_agent");
        int input[2], output[2], capability[2];
        require(pipe(input) == 0 && pipe(output) == 0 && pipe(capability) == 0);
        const pid_t child = fork();
        require(child >= 0);
        if (child == 0) {
            if (dup2(input[0], 0) < 0 || dup2(output[1], 1) < 0 || dup2(capability[0], 3) < 0) _exit(2);
            for (int descriptor = 4; descriptor < getdtablesize(); ++descriptor) close(descriptor);
            char *arguments[] = {const_cast<char *>(helper.c_str()), nullptr};
            char path[] = "PATH=/usr/bin:/bin";
            char *environment[] = {path, nullptr};
            execve(helper.c_str(), arguments, environment);
            _exit(2);
        }
        close(input[0]); close(output[1]); close(capability[0]);
        const char setup[] = "{\"mode\":\"gate\"}\n";
        require(write(capability[1], setup, sizeof(setup) - 1) == sizeof(setup) - 1);
        close(capability[1]);
        require(write(input[1], "V1 probe\n", 9) == 9);
        char ready[14] {}; size_t offset = 0;
        while (offset < 14) {
            ssize_t count = read(output[0], ready + offset, 14 - offset);
            if (count < 0 && errno == EINTR) continue;
            require(count > 0); offset += count;
        }
        require(memcmp(ready, "V1 test-ready\n", 14) == 0);
        int status = 0;
        require(waitpid(child, &status, WNOHANG) == 0);
        require(write(1, &child, sizeof(child)) == sizeof(child));
        char acknowledged = 0;
        require(read(0, &acknowledged, 1) == 1 && acknowledged == 'y');
        _exit(0);
    } catch (...) { _exit(2); }
}

/**
 * The ancestor process observes only the helper reported by the directly created parent and registers NOTE_EXIT while
 * the parent still holds the input; registration failure or early exit fails closed, and the parent-death keepalive
 * test passes only when the parent's actual exit and the helper's subsequent kernel exit event both hold.
 */
void parentDeath(const char *self) {
    int input[2], output[2];
    require(pipe(input) == 0 && pipe(output) == 0);
    const pid_t owner = fork();
    require(owner >= 0);
    if (owner == 0) {
        if (dup2(input[0], 0) < 0 || dup2(output[1], 1) < 0) _exit(2);
        for (int descriptor = 3; descriptor < getdtablesize(); ++descriptor) close(descriptor);
        execl(self, self, "--owner", nullptr);
        _exit(2);
    }
    close(input[0]); close(output[1]);
    int queue = -1;
    try {
        pid_t helper = 0;
        require(read(output[0], &helper, sizeof(helper)) == sizeof(helper) && helper > 1);
        queue = kqueue(); require(queue >= 0);
        struct kevent change {}, observed {};
        EV_SET(&change, static_cast<uintptr_t>(helper), EVFILT_PROC, EV_ADD | EV_ENABLE | EV_ONESHOT, NOTE_EXIT, 0,
            nullptr);
        require(kevent(queue, &change, 1, nullptr, 0, nullptr) == 0);
        timespec immediate {0, 0};
        require(kevent(queue, nullptr, 0, &observed, 1, &immediate) == 0);
        require(write(input[1], "y", 1) == 1);
        close(input[1]); input[1] = -1;
        int status = 0;
        require(waitpid(owner, &status, 0) == owner && WIFEXITED(status) && WEXITSTATUS(status) == 0);
        timespec timeout {2, 0};
        require(kevent(queue, nullptr, 0, &observed, 1, &timeout) == 1 &&
            observed.ident == static_cast<uintptr_t>(helper) &&
            observed.filter == EVFILT_PROC && !(observed.flags & EV_ERROR) && (observed.fflags & NOTE_EXIT));
        close(output[0]); close(queue);
    } catch (...) {
        if (input[1] >= 0) close(input[1]);
        close(output[0]); if (queue >= 0) close(queue);
        int status = 0; waitpid(owner, &status, 0);
        throw;
    }
}

/**
 * The re-execution uses the same fixed test binary, the child exits immediately after export, and the parent requires a
 * successful actual waitpid and a complete read of bounded data; this check proves only the repeatability of the new
 * template, not that persistent entry reopening or signature upgrade is compatible.
 */
Bytes restartSnapshot(const char *self) {
    int descriptors[2];
    require(pipe(descriptors) == 0);
    const pid_t child = fork();
    require(child >= 0);
    if (child == 0) {
        close(descriptors[0]);
        if (dup2(descriptors[1], 1) < 0) _exit(2);
        close(descriptors[1]);
        execl(self, self, "--snapshot", nullptr);
        _exit(2);
    }
    close(descriptors[1]);
    Bytes result;
    std::array<uint8_t, 4096> bytes;
    for (;;) {
        const ssize_t count = read(descriptors[0], bytes.data(), bytes.size());
        if (count < 0 && errno == EINTR) continue;
        require(count >= 0 && result.size() + static_cast<size_t>(count) <= 1048576);
        if (!count) break;
        result.insert(result.end(), bytes.begin(), bytes.begin() + count);
    }
    close(descriptors[0]);
    int status = 0;
    require(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0);
    return result;
}

/**
 * Malicious-structure tests construct cycles, aliases, and over-limit nodes in an independent child process and assert
 * that the checker chooses an explicit failure exit rather than infinite recursion or releasing stack objects; these
 * synthetic objects are only in-memory algorithm counterexamples and are not taken as evidence that the system actually
 * returned a corrupted ACL.
 */
void rejectsTree(SecAccessRef expected, unsigned scenario) {
    const pid_t child = fork();
    require(child >= 0);
    if (child == 0) {
        RawAccess raw(expected);
        auto *node = static_cast<CSSM_LIST_ELEMENT *>(calloc(1, sizeof(CSSM_LIST_ELEMENT)));
        CSSM_LIST list {CSSM_LIST_TYPE_SEXPR, node, node};
        node->ElementType = CSSM_LIST_ELEMENT_WORDID;
        if (scenario == 0) node->NextElement = node;
        if (scenario == 1) list.Tail = nullptr;
        if (scenario == 2) node->ElementType = 0xffffffff;
        if (scenario == 3) {
            node->ElementType = CSSM_LIST_ELEMENT_DATUM;
            node->Element.Word.Length = 1048577;
            node->Element.Word.Data = reinterpret_cast<uint8_t *>(node);
        }
        if (scenario == 4) {
            node->ElementType = CSSM_LIST_ELEMENT_SUBLIST;
            node->Element.Sublist = list;
        }
        if (scenario == 5) raw.nodes = 4096;
        if (scenario == 6) list.ListType = 0xffffffff;
        if (scenario == 8) raw.allocations.resize(8192);
        if (scenario == 9) {
            raw.dataBytes = 1048576;
            node->ElementType = CSSM_LIST_ELEMENT_DATUM;
            node->Element.Word.Length = 1;
            node->Element.Word.Data = static_cast<uint8_t *>(malloc(1));
        }
        if (scenario == 10) {
            node->ElementType = CSSM_LIST_ELEMENT_DATUM;
            node->Element.Word.Length = 1;
            node->Element.Word.Data = reinterpret_cast<uint8_t *>(node) + 1;
        }
        Bytes out;
        raw.list(out, list, scenario == 7 ? 33 : 0);
        _exit(1);
    }
    int status = 0;
    require(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 126);
}

/**
 * Additional permission entries are created through the public API on a storage-detached template, and any wildcard,
 * empty set, or extra secret authorization must fail verification; a standalone standard cryptographic metadata entry
 * remains acceptable, avoiding a false judgment that a normal platform template allows open secret access.
 */
void rejectsGrant(SecAccessRef expected, CFArrayRef rights) {
    Owned<SecAccessRef> changed(restrictedAccess());
    Owned<SecACLRef> added;
    require(SecACLCreateWithSimpleContents(changed.value, nullptr, CFSTR("VeriQ Runtime Vault v1"), 0,
        &added.value) == errSecSuccess);
    require(SecACLUpdateAuthorizations(added.value, rights) == errSecSuccess);
    require(!verifiedAccess(changed.value, expected));
}

/**
 * Opaque code-subject data is changed byte by byte only in the test without interpreting the private signature format,
 * and localization relies on the public subject type rather than guessed path or digest layout; the modified public
 * import must fail or be rejected by the verifier, and an identical display path must not cause the actual subject
 * difference to be ignored.
 */
bool changeCodeDatum(CSSM_LIST &list, bool codeSubject = false) {
    if (list.Head && list.Head->ElementType == CSSM_LIST_ELEMENT_WORDID &&
        list.Head->WordID == CSSM_ACL_SUBJECT_TYPE_CODE_SIGNATURE)
        codeSubject = true;
    for (auto *node = list.Head; node; node = node->NextElement) {
        if (codeSubject && node->ElementType == CSSM_LIST_ELEMENT_DATUM && node->Element.Word.Length) {
            node->Element.Word.Data[0] ^= 1;
            return true;
        }
        if (node->ElementType == CSSM_LIST_ELEMENT_SUBLIST && changeCodeDatum(node->Element.Sublist,
            codeSubject)) return true;
    }
    return false;
}

/**
 * Public CSSM import is used only to create storage-detached malicious permission candidates, and the test observes
 * real verification results after changing the owner, delegation, unknown entitlement, or complete code subject; these
 * candidates are not persisted, and this does not claim to simulate signature upgrade or system-hidden validity
 * conditions.
 */
void rejectsAlteration(SecAccessRef expected, unsigned scenario) {
    RawAccess raw(expected);
    CSSM_ACL_ENTRY_PROTOTYPE *secret = nullptr, *metadata = nullptr;
    for (uint32 index = 0; index < raw.count; ++index) {
        auto &entry = raw.entries[index].EntryPublicInfo;
        for (uint32 right = 0; right < entry.Authorization.NumberOfAuthTags; ++right) {
            if (entry.Authorization.AuthTags[right] == CSSM_ACL_AUTHORIZATION_DECRYPT) secret = &entry;
            if (entry.Authorization.AuthTags[right] == CSSM_ACL_AUTHORIZATION_ENCRYPT) metadata = &entry;
        }
    }
    require(secret && metadata);
    if (scenario == 0) raw.owner->Delegate = CSSM_TRUE;
    if (scenario == 1) secret->Delegate = CSSM_TRUE;
    if (scenario == 2) raw.owner->TypedSubject.Head->WordID = CSSM_ACL_SUBJECT_TYPE_ANY;
    if (scenario == 3) secret->Authorization.AuthTags[0] = 0x7fffffff;
    if (scenario == 4) require(changeCodeDatum(secret->TypedSubject));
    if (scenario == 5) metadata->TypedSubject.Head->WordID = 0x7fffffff;
    Owned<SecAccessRef> changed;
    const OSStatus imported = SecAccessCreateFromOwnerAndACL(raw.owner, raw.count, raw.entries, &changed.value);
    require(imported != errSecSuccess || (changed.value && !verifiedAccess(changed.value, expected)));
}

/**
 * Two real trusted application objects form a broader subject than the single-helper template, and the verifier must
 * reject the entire alternative authorization rather than passing because it found one matching program; the second
 * application is only an in-memory identity object, and that program is not executed nor any keychain or system trust
 * setting changed.
 */
void rejectsSecondPrincipal(SecAccessRef expected) {
    Owned<SecTrustedApplicationRef> self, other;
    require(SecTrustedApplicationCreateFromPath(nullptr, &self.value) == errSecSuccess);
    require(SecTrustedApplicationCreateFromPath("/usr/bin/true", &other.value) == errSecSuccess);
    const void *values[] = {self.value, other.value};
    Owned<CFArrayRef> applications(CFArrayCreate(nullptr, values, 2, &kCFTypeArrayCallBacks));
    Owned<SecAccessRef> changed;
    require(SecAccessCreate(CFSTR("VeriQ Runtime Vault v1"), applications.value, &changed.value) == errSecSuccess);
    require(!verifiedAccess(changed.value, expected));
}
}

/**
 * The test entry accepts only an internal snapshot, synthetic state regression, or no-argument check, and system APIs
 * are limited to in-memory permission objects and real child processes; failure returns only a static exit code and
 * fixed marker, by which the parent caller preserves an unverified state, without emitting raw ACLs, paths, or system
 * exception text.
 */
int main(int argc, char **argv) {
    if (argc == 2 && std::string(argv[1]) == "--status-regression") {
        const bool passed = securityStatusRegression();
        const char *result = passed ? "SECURITY_STATUS_CHECKS_PASSED\n" : "SECURITY_STATUS_CHECKS_FAILED\n";
        if (write(1, result, strlen(result)) != static_cast<ssize_t>(strlen(result))) return 2;
        return passed ? 0 : 1;
    }
    if (argc == 2 && std::string(argv[1]) == "--owner") return pipeOwner(argv[0]);
    @autoreleasepool {
        try {
            NoUI noUI;
            Owned<SecAccessRef> expected(restrictedAccess());
            require(verifiedAccess(expected.value, expected.value));
            if (argc == 2 && std::string(argv[1]) == "--snapshot") {
                const Bytes bytes = accessSnapshot(expected.value);
                size_t offset = 0;
                while (offset < bytes.size()) {
                    ssize_t count = write(1, bytes.data() + offset, bytes.size() - offset);
                    if (count < 0 && errno == EINTR) continue;
                    require(count > 0); offset += count;
                }
                return 0;
            }
            require(argc == 1);
            char source[PATH_MAX], path[PATH_MAX];
            uint32_t length = sizeof(source);
            require(_NSGetExecutablePath(source, &length) == 0 && realpath(source, path));
            parentDeath(path);
            require(restartSnapshot(path) == restartSnapshot(path));
            for (unsigned index = 0; index < 11; ++index) rejectsTree(expected.value, index);
            for (unsigned index = 0; index < 6; ++index) rejectsAlteration(expected.value, index);
            rejectsSecondPrincipal(expected.value);
            rejectsGrant(expected.value, (__bridge CFArrayRef)@[(__bridge id)kSecACLAuthorizationDecrypt]);
            rejectsGrant(expected.value, (__bridge CFArrayRef)@[(__bridge id)kSecACLAuthorizationAny]);
            rejectsGrant(expected.value, (__bridge CFArrayRef)@[]);
            rejectsGrant(expected.value, (__bridge CFArrayRef)@[(__bridge id)kSecACLAuthorizationChangeOwner]);
            rejectsGrant(expected.value, (__bridge CFArrayRef)@[(__bridge id)kSecACLAuthorizationChangeACL]);
            rejectsGrant(expected.value, (__bridge CFArrayRef)@[(__bridge id)kSecACLAuthorizationDecrypt,
                (__bridge id)kSecACLAuthorizationKeychainItemRead]);
            rejectsGrant(expected.value, (__bridge CFArrayRef)@[@"VERIQ_UNKNOWN_RIGHT"]);
            Owned<SecAccessRef> metadata(restrictedAccess());
            Owned<SecACLRef> added;
            require(SecACLCreateWithSimpleContents(metadata.value, nullptr, CFSTR("VeriQ Runtime Vault v1"), 0,
                &added.value) == errSecSuccess);
            require(SecACLUpdateAuthorizations(added.value, (__bridge CFArrayRef)@[(__bridge
                id)kSecACLAuthorizationEncrypt]) == errSecSuccess);
            require(verifiedAccess(metadata.value, expected.value));
            const char passed[] = "ACL_MEMORY_CHECKS_PASSED\n";
            require(write(1, passed, sizeof(passed) - 1) == sizeof(passed) - 1);
            return 0;
        } catch (...) { return 2; }
    }
}
