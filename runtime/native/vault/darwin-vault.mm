/**
 * The Mac file-based vault helper handles one existing V1 request at a time and holds one selected
 * keychain reference, completing all identity, permission, and binary-length checks before returning
 * the secret; it is not responsible for installation authorization, user interface, or
 * key-replacement decisions for an existing profile.
 */
#include "darwin-acl.hpp"
#ifdef VERIQ_VAULT_TESTING
#include "darwin-read-evidence.hpp"
#endif
#include <Security/AuthSession.h>
#include <cerrno>
#include <csignal>
#include <thread>
#include <sys/stat.h>
#include <sys/resource.h>

using namespace veriq;
namespace {
bool mutating = false;

/**
 * The frame UUID is validated by raw ASCII case and then encoded byte by byte, avoiding platform
 * comparison rules merging different profiles or versions. Aliases, latest-version search, or service
 * names from environment variables are not accepted here, so every request keeps the same fixed
 * product namespace.
 */
bool uuid(const std::string &value) {
    if (value.size() != 36) return false;
    for (size_t index = 0; index < value.size(); ++index) {
        const char c = value[index];
        if (index == 8 || index == 13 || index == 18 || index == 23) { if (c != '-') return false; }
        else if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return false;
    }
    return true;
}
/**
 * The account component uses the canonical lowercase hexadecimal representation of each raw ASCII
 * byte, and the encoded result contains no separator itself and is unaffected by platform string
 * case folding. This preserves the UUID's original character identity instead of first converting
 * input to a uniform case and generating possibly conflicting names.
 */
std::string component(const std::string &value) {
    const char *digits = "0123456789abcdef";
    std::string result;
    for (uint8_t byte : value) { result.push_back(digits[byte >> 4]); result.push_back(digits[byte & 15]); }
    return result;
}
/**
 * The fixed account name consists only of the verified profile and version, with a single slash
 * separating two equal-length hex components. It searches no similar or latest version and does not
 * let a request pass an extra service name, so reads and deletes can repeatedly bind the same logical
 * entry.
 */
NSString *account(const std::string &profile, const std::string &version) {
    require(uuid(profile) && uuid(version));
    return [NSString stringWithUTF8String:(component(profile) + "/" + component(version)).c_str()];
}

/**
 * Base64 conversion reuses Foundation's mature implementation, and after URL alphabet substitution
 * it re-encodes to check all text and strictly limit to thirty-two bytes. Any non-canonical trailing
 * bit, padding, character, or length is rejected before touching Security; no encoder or cipher is
 * implemented here.
 */
std::string encode(const uint8_t *bytes
#ifdef VERIQ_VAULT_TESTING
    , test::ReadEvidence *observation = nullptr
#endif
) {
    NSString *encoded = [[NSData dataWithBytes:bytes length:32] base64EncodedStringWithOptions:0];
    encoded = [[encoded stringByReplacingOccurrencesOfString:@"+" withString:@"-"]
        stringByReplacingOccurrencesOfString:@"/" withString:@"_"];
    encoded = [encoded stringByReplacingOccurrencesOfString:@"=" withString:@""];
#ifdef VERIQ_VAULT_TESTING
    const bool valid = encoded && [encoded lengthOfBytesUsingEncoding:NSASCIIStringEncoding] == 43;
    require(observation ? observation->predicate(test::ReadPhase::ENCODING, valid) : valid);
#else
    require(encoded && [encoded lengthOfBytesUsingEncoding:NSASCIIStringEncoding] == 43);
#endif
    return encoded.UTF8String;
}
/**
 * The decode entry requires the exact length and URL-safe alphabet, and the bytes returned by
 * Foundation must also be thirty-two long with exactly equal re-encoding. On validation failure the
 * supplied scope buffer is still overwritten by destruction, and non-canonical trailing bits cannot
 * enter a storage request through a lenient system decoder.
 */
void decode(const std::string &text, Secret &key) {
    require(text.size() == 43 &&
        text.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") ==
        std::string::npos);
    NSString *base64 = [NSString stringWithUTF8String:text.c_str()];
    base64 = [[[base64 stringByReplacingOccurrencesOfString:@"-" withString:@"+"]
        stringByReplacingOccurrencesOfString:@"_" withString:@"/"] stringByAppendingString:@"="];
    NSData *data = [[NSData alloc] initWithBase64EncodedString:base64 options:0];
    require(data.length == 32);
    key.bytes.resize(32);
    memcpy(key.bytes.data(), data.bytes, 32);
    SecretText canonical(encode(key.bytes.data()));
    const bool equal = canonical.value == text;
    require(equal);
}

/**
 * Whether the user has locked the keychain can be proven only by the same keychain reference already
 * held by the current request; a denied interaction that still unlocks counts as failure, not
 * locking. A known default-store or service absence returns unavailable separately, and an unknown
 * error never becomes a missing entry.
 */
std::string status(SecKeychainRef keychain, OSStatus error, bool mutation = false) {
    if (mutation) return securityFailureStatus(error, errSecParam, 0, keychain != nullptr, true);
    SecKeychainStatus state = 0;
    const OSStatus stateError = keychain ? SecKeychainGetStatus(keychain, &state) : errSecParam;
    return securityFailureStatus(error, stateError, state, keychain != nullptr, false);
}
/**
 * The query dictionary always contains the unique keychain reference actually held this time plus
 * the fixed service and exact account, and a call site may only add constraints such as return type
 * or current-entry reference. The default global search list never participates, and omitted fields
 * cannot widen the query to other products or other stores.
 */
NSMutableDictionary *query(SecKeychainRef keychain, NSString *name) {
    return [@{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: @"VeriQ/RuntimeVault/v1", (__bridge id)kSecAttrAccount: name,
        (__bridge id)kSecMatchSearchList: @[(__bridge id)keychain]} mutableCopy];
}

/**
 * The exact query first fetches only attributes and the item reference without requiring secret
 * data, and the match count must be unique with returned attributes matching item by item. It then
 * fully verifies that reference's access policy, avoiding a circular proof that reads the secret
 * first and infers sufficiently strict permissions from a successful read.
 */
OSStatus findItem(SecKeychainRef keychain, NSString *name, SecAccessRef expected, Owned<SecKeychainItemRef> &item) {
    NSMutableDictionary *request = query(keychain, name);
    request[(__bridge id)kSecReturnRef] = @YES;
    request[(__bridge id)kSecReturnAttributes] = @YES;
    request[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitAll;
    Owned<CFTypeRef> result;
    const OSStatus error = SecItemCopyMatching((__bridge CFDictionaryRef)request, &result.value);
    if (error != errSecSuccess) return error;
    require(result.value && CFGetTypeID(result.value) == CFArrayGetTypeID());
    CFArrayRef array = static_cast<CFArrayRef>(result.value);
    require(CFArrayGetCount(array) == 1);
    CFTypeRef raw = CFArrayGetValueAtIndex(array, 0);
    require(raw && CFGetTypeID(raw) == CFDictionaryGetTypeID());
    CFDictionaryRef attributes = static_cast<CFDictionaryRef>(raw);
    CFTypeRef returnedService = CFDictionaryGetValue(attributes, kSecAttrService);
    CFTypeRef returnedAccount = CFDictionaryGetValue(attributes, kSecAttrAccount);
    require(returnedService && returnedAccount && CFEqual(returnedService, CFSTR("VeriQ/RuntimeVault/v1")) &&
        CFEqual(returnedAccount, (__bridge CFStringRef)name));
    CFTypeRef reference = CFDictionaryGetValue(attributes, kSecValueRef);
    require(reference && CFGetTypeID(reference) == SecKeychainItemGetTypeID());
    item.value = static_cast<SecKeychainItemRef>(const_cast<void *>(CFRetain(reference)));
    Owned<SecAccessRef> access;
    requireSecurity(SecKeychainItemCopyAccess(item.value, &access.value));
    require(access.value != nullptr);
    require(verifiedAccess(access.value, expected));
    return errSecSuccess;
}
/**
 * Secret reading reuses the already-verified item reference while retaining the exact store and
 * account constraints, avoiding reading another candidate through a broad re-query after attribute
 * checking. The return value must be a complete CFData exactly thirty-two bytes long; otherwise the
 * upper layer retains failure or uncertainty according to the modification phase.
 */
void readKey(SecKeychainRef keychain, NSString *name, SecKeychainItemRef item, Secret &key) {
    NSMutableDictionary *request = query(keychain, name);
    request[(__bridge id)kSecMatchItemList] = @[(__bridge id)item];
    request[(__bridge id)kSecReturnData] = @YES;
    Owned<CFTypeRef> result;
    requireSecurity(SecItemCopyMatching((__bridge CFDictionaryRef)request, &result.value));
    require(result.value && CFGetTypeID(result.value) == CFDataGetTypeID() &&
        CFDataGetLength(static_cast<CFDataRef>(result.value)) == 32);
    key.bytes.resize(32);
    memcpy(key.bytes.data(), CFDataGetBytePtr(static_cast<CFDataRef>(result.value)), 32);
}

#ifdef VERIQ_VAULT_TESTING
/**
 * The dedicated test target receives controller configuration only from an inherited private pipe,
 * and the production build removes this branch entirely. The isolated store must also match the real
 * parent process, user, security session, and file ownership; ordinary protocol tests use only a
 * wait latch that does not touch storage.
 */
NSDictionary *testConfiguration() {
    Secret bytes;
    bytes.bytes.reserve(4096);
    for (;;) {
        uint8_t byte;
        ssize_t count = read(3, &byte, 1);
        if (count < 0 && errno == EINTR) continue;
        require(count == 1 && bytes.bytes.size() < 4096);
        if (byte == '\n') break;
        bytes.bytes.push_back(byte);
    }
    close(3);
    NSData *data = [NSData dataWithBytes:bytes.bytes.data() length:bytes.bytes.size()];
    id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nullptr];
    require([parsed isKindOfClass:[NSDictionary class]]);
    return parsed;
}
/**
 * The dedicated store entry exists only in test builds and requires the current UID, security
 * session, parent relation, and random fixture-file shape all to match. It opens only a self-owned
 * file already created by the controller, does not create or choose a default store, and these checks
 * are not claimed as isolation from arbitrary same-user processes.
 */
SecKeychainRef testStore(NSDictionary *config) {
    require([config[@"mode"] isEqual:@"store"] && [config[@"disposable"] isEqual:@YES]);
    require([config[@"uid"] unsignedLongLongValue] == getuid() && getuid() == geteuid() && getuid() != 0);
    require([config[@"parent"] longLongValue] == getppid());
    SecuritySessionId session = 0;
    SessionAttributeBits attributes = 0;
    require(SessionGetInfo(callerSecuritySession, &session, &attributes) == errSecSuccess && session != 0);
    require([config[@"session"] unsignedLongLongValue] == session && (attributes & sessionHasGraphicAccess));
    NSString *path = config[@"path"];
    require([path isKindOfClass:[NSString class]] && path.length < 1024 && [path hasPrefix:@"/private/tmp/veriq-d1-"] &&
        [path hasSuffix:@"/owned.keychain-db"]);
    struct stat info {};
    require(lstat(path.fileSystemRepresentation, &info) == 0 && S_ISREG(info.st_mode) && info.st_uid == getuid() &&
        !(info.st_mode & 0077));
    Owned<SecKeychainRef> keychain;
    require(SecKeychainOpen(path.fileSystemRepresentation, &keychain.value) == errSecSuccess && keychain.value);
    const SecKeychainRef result = keychain.value;
    keychain.value = nullptr;
    return result;
}

/**
 * Test reading first fetches all metadata and references from the same private store, and the unique
 * predicate checks count, dictionary, exact service account, and reference type together. It does not
 * call the production ACL admission so negative cases can still request the secret from the system
 * independently; the borrowed reference adds one retain until the container is released.
 */
SecKeychainItemRef testReadItem(SecKeychainRef keychain, NSString *name, test::ReadEvidence &observation) {
    NSMutableDictionary *request = query(keychain, name);
    request[(__bridge id)kSecReturnRef] = @YES;
    request[(__bridge id)kSecReturnAttributes] = @YES;
    request[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitAll;
    Owned<CFTypeRef> result;
    observation.step(test::ReadPhase::LOOKUP);
    require(observation.status(test::ReadPhase::LOOKUP, SecItemCopyMatching((__bridge CFDictionaryRef)request,
        &result.value)) == errSecSuccess);
    observation.step(test::ReadPhase::ARRAY);
    require(observation.predicate(test::ReadPhase::ARRAY, result.value &&
        CFGetTypeID(result.value) == CFArrayGetTypeID()));
    CFArrayRef values = static_cast<CFArrayRef>(result.value);
    CFTypeRef reference = nullptr;
    const auto exactItem = [&] {
        if (CFArrayGetCount(values) != 1) return false;
        CFTypeRef raw = CFArrayGetValueAtIndex(values, 0);
        if (!raw || CFGetTypeID(raw) != CFDictionaryGetTypeID()) return false;
        CFDictionaryRef attributes = static_cast<CFDictionaryRef>(raw);
        CFTypeRef service = CFDictionaryGetValue(attributes, kSecAttrService);
        CFTypeRef accountName = CFDictionaryGetValue(attributes, kSecAttrAccount);
        if (!service || CFGetTypeID(service) != CFStringGetTypeID() ||
            !accountName || CFGetTypeID(accountName) != CFStringGetTypeID() ||
            !CFEqual(service, CFSTR("VeriQ/RuntimeVault/v1")) || !CFEqual(accountName,
                (__bridge CFStringRef)name)) return false;
        reference = CFDictionaryGetValue(attributes, kSecValueRef);
        return reference && CFGetTypeID(reference) == SecKeychainItemGetTypeID();
    };
    observation.step(test::ReadPhase::UNIQUE);
    require(observation.predicate(test::ReadPhase::UNIQUE, exactItem()));
    return static_cast<SecKeychainItemRef>(const_cast<void *>(CFRetain(reference)));
}

/**
 * Only the test build target launched by the dedicated controller may perform this read-only check;
 * it first verifies the unique exact entry in all metadata and then reads through the held reference.
 * The single CFData actually returned by the system must be exactly thirty-two bytes, and the
 * diagnostic array and unique fact belong to the earlier real metadata guard.
 */
std::string inspectValue(SecKeychainRef keychain, NSString *name, test::ReadEvidence &observation) {
    Owned<SecKeychainItemRef> item(testReadItem(keychain, name, observation));
    NSMutableDictionary *request = query(keychain, name);
    request[(__bridge id)kSecMatchItemList] = @[(__bridge id)item.value];
    request[(__bridge id)kSecReturnData] = @YES;
    Owned<CFTypeRef> result;
    observation.step(test::ReadPhase::READ);
    require(observation.status(test::ReadPhase::READ, SecItemCopyMatching((__bridge CFDictionaryRef)request,
        &result.value)) == errSecSuccess);
    CFTypeRef data = result.value;
    observation.step(test::ReadPhase::DATA32);
    require(observation.predicate(test::ReadPhase::DATA32, data && CFGetTypeID(data) == CFDataGetTypeID() &&
        CFDataGetLength(static_cast<CFDataRef>(data)) == 32));
    observation.step(test::ReadPhase::ENCODING);
    SecretText encoded(encode(CFDataGetBytePtr(static_cast<CFDataRef>(data)), &observation));
    std::string response = "V1 ok " + encoded.value + "\n";
    observation.step(test::ReadPhase::DONE);
    return response;
}

/**
 * The dedicated rejection observation requests the exact entry's secret data directly from the
 * system without the production policy verifier, and queries the same actual reference's unlock state
 * before and after. Only an explicit authorization denial or interaction-forbidden error counts as
 * rejection; the private control end sends only a boolean fact, and accidentally read data is neither
 * encoded nor output.
 */
std::string observeReadDenial(SecKeychainRef keychain, NSString *name, test::ReadEvidence &observation) {
    observation.step(test::ReadPhase::CHANNEL);
    struct stat channel {};
    require(fstat(4, &channel) == 0 && S_ISSOCK(channel.st_mode));
    Owned<SecKeychainItemRef> item(testReadItem(keychain, name, observation));
    NSMutableDictionary *request = query(keychain, name);
    request[(__bridge id)kSecMatchItemList] = @[(__bridge id)item.value];
    request[(__bridge id)kSecReturnData] = @YES;
    SecKeychainStatus before = 0, after = 0;
    observation.step(test::ReadPhase::BEFORE);
    const OSStatus beforeError = observation.status(test::ReadPhase::BEFORE, SecKeychainGetStatus(keychain, &before));
    Owned<CFTypeRef> result;
    observation.step(test::ReadPhase::READ);
    const OSStatus error = observation.status(test::ReadPhase::READ,
        SecItemCopyMatching((__bridge CFDictionaryRef)request, &result.value));
    observation.step(test::ReadPhase::AFTER);
    const OSStatus afterError = observation.status(test::ReadPhase::AFTER, SecKeychainGetStatus(keychain, &after));
    const bool denied = error == errSecAuthFailed || error == errSecInteractionNotAllowed ||
        error == errSecInteractionRequired;
    const char facts[] = {
        beforeError == errSecSuccess && (before & kSecUnlockStateStatus) ? 'U' : 'F',
        denied ? 'D' : 'F',
        afterError == errSecSuccess && (after & kSecUnlockStateStatus) ? 'U' : 'F'
    };
    observation.unlocked(facts[0] == 'U', facts[2] == 'U');
    observation.emit();
    require(write(4, facts, sizeof(facts)) == sizeof(facts));
    return "V1 " + status(keychain, error) + "\n";
}

/**
 * The race test's barrier uses only the additionally inherited private control socket, while the V1
 * input is still exclusively owned by the EOF-monitoring thread. The ready byte is sent only after a
 * real missing query, no new call is made before the controller releases, and any exception ends this
 * operation rather than guessing another process's state.
 */
void raceBarrier() {
    struct stat info {};
    require(fstat(4, &info) == 0 && S_ISSOCK(info.st_mode));
    require(write(4, "R", 1) == 1);
    char release = 0;
    ssize_t count;
    do { count = read(4, &release, 1); } while (count < 0 && errno == EINTR);
    require(count == 1 && release == 'G');
}
#endif

/**
 * A write is sent only on a real absence, and a repeated race does not overwrite an existing value
 * but re-queries the same scope for reconciliation. An exception after the modification call starts,
 * including a read-back or ACL verification failure, retains uncertainty; a normal read error
 * rechecks the real lock state through the same reference.
 */
std::string execute(const std::vector<std::string> &parts, Secret &incoming) {
#ifdef VERIQ_VAULT_TESTING
    NSDictionary *configuration = testConfiguration();
    test::ReadEvidence observation(configuration);
    if ([configuration[@"mode"] isEqual:@"gate"]) {
        const char ready[] = "V1 test-ready\n";
        require(write(STDOUT_FILENO, ready, sizeof(ready) - 1) == sizeof(ready) - 1);
        for (;;) pause();
    }
#ifdef VERIQ_VAULT_RED_STUB
    return "V1 failed\n";
#endif
    if ([configuration[@"mode"] isEqual:@"validate"]) return "V1 ok\n";
#endif
#ifdef VERIQ_VAULT_TESTING
    observation.step(test::ReadPhase::NO_UI);
#endif
    NoUI noUI;
    Owned<SecKeychainRef> keychain;
#ifdef VERIQ_VAULT_TESTING
    observation.step(test::ReadPhase::STORE);
    keychain.value = testStore(configuration);
    OSStatus error = errSecSuccess;
#else
    OSStatus error = SecKeychainCopyDefault(&keychain.value);
#endif
    if (error != errSecSuccess || !keychain.value) return "V1 " + status(keychain.value, error) + "\n";
    try {
        SecKeychainStatus state = 0;
#ifdef VERIQ_VAULT_TESTING
        observation.step(test::ReadPhase::STATUS);
#endif
        error = SecKeychainGetStatus(keychain.value, &state);
        if (error != errSecSuccess || !(state & kSecUnlockStateStatus)) return "V1 " + status(keychain.value, error) +
            "\n";
#ifdef VERIQ_VAULT_TESTING
        observation.step(test::ReadPhase::PERMISSION);
#endif
        if (!(state & kSecReadPermStatus)) return "V1 failed\n";
        if (parts[1] == "probe") return "V1 ready\n";
#ifdef VERIQ_VAULT_TESTING
        observation.step(test::ReadPhase::ACCOUNT);
#endif
        NSString *name = account(parts[2], parts[3]);
#ifdef VERIQ_VAULT_TESTING
        observation.step(test::ReadPhase::DISPATCH);
        if ([configuration[@"observeReadDenial"] isEqual:@YES]) {
            require(parts[1] == "get");
            return observeReadDenial(keychain.value, name, observation);
        }
        if ([configuration[@"inspection"] isEqual:@YES]) {
            require(parts[1] == "get");
            return inspectValue(keychain.value, name, observation);
        }
#endif
        Owned<SecAccessRef> expected(restrictedAccess());
        require(verifiedAccess(expected.value, expected.value));
        Owned<SecKeychainItemRef> item;
        error = findItem(keychain.value, name, expected.value, item);
        if (error != errSecSuccess && error != errSecItemNotFound) return "V1 " + status(keychain.value, error) + "\n";
        if (parts[1] == "delete") {
            if (error == errSecItemNotFound) return "V1 missing\n";
            require(state & kSecWritePermStatus);
            NSMutableDictionary *request = query(keychain.value, name);
            request[(__bridge id)kSecMatchItemList] = @[(__bridge id)item.value];
            mutating = true;
            error = SecItemDelete((__bridge CFDictionaryRef)request);
#ifdef VERIQ_VAULT_TESTING
            if ([configuration[@"fault"] isEqual:@"after-delete"]) _exit(127);
#endif
            return error == errSecSuccess ? "V1 ok\n" : "V1 mutation-unconfirmed\n";
        }
        Secret previous;
        if (item.value) readKey(keychain.value, name, item.value, previous);
        if (parts[1] == "get") {
            if (!item.value) return "V1 missing\n";
            SecretText encoded(encode(previous.bytes.data()));
            std::string response = "V1 ok " + encoded.value + "\n";
            return response;
        }
        if (item.value) return previous.bytes == incoming.bytes ? "V1 ok\n" : "V1 failed\n";
        require(state & kSecWritePermStatus);
#ifdef VERIQ_VAULT_TESTING
        const bool racing = [configuration[@"barrier"] isEqual:@YES];
        if (racing) raceBarrier();
#endif
        NSDictionary *request = @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService: @"VeriQ/RuntimeVault/v1", (__bridge id)kSecAttrAccount: name,
            (__bridge id)kSecUseKeychain: (__bridge id)keychain.value,
                (__bridge id)kSecAttrAccess: (__bridge id)expected.value,
            (__bridge id)kSecValueData: [NSData dataWithBytes:incoming.bytes.data() length:incoming.bytes.size()]};
        mutating = true;
        error = SecItemAdd((__bridge CFDictionaryRef)request, nullptr);
        if (error != errSecSuccess && error != errSecDuplicateItem) return "V1 mutation-unconfirmed\n";
        const bool duplicate = error == errSecDuplicateItem;
#ifdef VERIQ_VAULT_TESTING
        if (racing) require(write(4, duplicate ? "D" : "A", 1) == 1);
        if ([configuration[@"fault"] isEqual:@"after-add"]) _exit(127);
#endif
        Owned<SecKeychainItemRef> inserted;
        require(findItem(keychain.value, name, expected.value, inserted) == errSecSuccess);
        readKey(keychain.value, name, inserted.value, previous);
        return previous.bytes == incoming.bytes ? "V1 ok\n" : duplicate ? "V1 failed\n" : "V1 mutation-unconfirmed\n";
    } catch (...) {
        return "V1 " + status(keychain.value, securityFailureCode(std::current_exception()), mutating) + "\n";
    }
}
}

/**
 * The main entry requires an anonymous pipe and empty arguments, and after the frame completes it
 * installs EOF and extra-byte monitoring before entering any Security operation. Raw material stays
 * only in the private pipe and memory; normal exit cleans up buffers owned by this program, and a
 * forced death only means process termination, not modification rollback.
 */
int main(int argc, char **) {
    @autoreleasepool {
        Secret frame;
        frame.bytes.reserve(frameLimit);
        std::vector<std::string> parts;
        std::string response;
        try {
            require(argc == 1);
            rlimit core {0, 0};
            require(setrlimit(RLIMIT_CORE, &core) == 0);
            signal(SIGPIPE, SIG_IGN);
            struct stat input {}, output {};
            require(fstat(0, &input) == 0 && fstat(1, &output) == 0 &&
                (S_ISFIFO(input.st_mode) || S_ISSOCK(input.st_mode)) && (S_ISFIFO(output.st_mode) ||
                    S_ISSOCK(output.st_mode)));
            for (;;) {
                uint8_t byte = 0;
                ssize_t count = read(0, &byte, 1);
                if (count < 0 && errno == EINTR) continue;
                if (count != 1) _exit(125);
                if (byte == '\n') break;
                require(byte >= 32 && byte <= 126 && frame.bytes.size() + 1 < frameLimit);
                frame.bytes.push_back(byte);
            }
            std::thread([] {
                uint8_t byte;
                while (read(0, &byte, 1) < 0 && errno == EINTR) {}
                _exit(125);
            }).detach();
            size_t start = 0;
            for (size_t index = 0; index <= frame.bytes.size(); ++index) {
                if (index == frame.bytes.size() || frame.bytes[index] == ' ') {
                    require(index > start && parts.size() < 5);
                    parts.emplace_back(reinterpret_cast<const char *>(frame.bytes.data() + start), index - start);
                    start = index + 1;
                }
            }
            require(parts.size() >= 2 && parts[0] == "V1");
            const bool probe = parts[1] == "probe", set = parts[1] == "set";
            require(probe || set || parts[1] == "get" || parts[1] == "delete");
            require(parts.size() == (probe ? 2 : set ? 5 : 4));
            if (!probe) require(uuid(parts[2]) && uuid(parts[3]));
            Secret key;
            if (set) decode(parts[4], key);
            response = execute(parts, key);
            require(response.size() <= frameLimit);
            size_t offset = 0;
            while (offset < response.size()) {
                ssize_t count = write(1, response.data() + offset, response.size() - offset);
                if (count < 0 && errno == EINTR) continue;
                require(count > 0);
                offset += count;
            }
            for (auto &part : parts) wipe(part.data(), part.size());
            wipe(response.data(), response.size());
            return 0;
        } catch (...) {
            for (auto &part : parts) wipe(part.data(), part.size());
            wipe(response.data(), response.size());
            return 2;
        }
    }
}
