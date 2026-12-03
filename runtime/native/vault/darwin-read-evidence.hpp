/**
 * Test read diagnostics share one write implementation and bounded phase type, and the controller's
 * storage-free self-test calls this code directly instead of copying expected output. This file is
 * included only by the test helper and the controller; the production binary gains no extra
 * descriptor or read interface.
 */
#pragma once
#include <Foundation/Foundation.h>
#include <Security/Security.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <cerrno>
#include <climits>

namespace veriq::test {
enum class ReadPhase { ENTRY, NO_UI, STORE, STATUS, PERMISSION, ACCOUNT, DISPATCH, CHANNEL, BEFORE, READ, AFTER, ARRAY,
    UNIQUE, DATA32, ENCODING, DONE, LOOKUP };
inline NSString *const readPhaseNames[] = { @"entry", @"no-ui", @"store", @"status", @"permission", @"account",
    @"dispatch", @"channel", @"before", @"read", @"after", @"array", @"unique", @"data32", @"encoding", @"done",
        @"lookup" };

/**
 * Diagnostic writing attempts exactly one bounded non-blocking send, and the dedicated socket's
 * no-SIGPIPE option protects a closed read end. A length error, full buffer, or dead endpoint only
 * loses evidence; errno is always restored before the call, and there is no retry, wait, or change to
 * the original operation result.
 */
inline void writeReadPacket(int fd, const void *bytes, size_t length) noexcept {
    const int saved = errno;
    const int one = 1;
    if (fd >= 5 && length > 0 && length <= 512 && setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one)) == 0)
        (void)send(fd, bytes, length, MSG_DONTWAIT);
    errno = saved;
}

/**
 * The read observer saves only the integer and boolean prefixes returned by the original expression
 * and emits one fixed fact before destruction or a rejection marker. A missing field means not yet
 * executed; the observer cannot query system error descriptions, hold result data, or replace the
 * original exception during unwinding.
 */
class ReadEvidence {
    int descriptor = -1;
    bool denial = false;
    ReadPhase phase = ReadPhase::ENTRY;
    bool hasBefore = false, hasRead = false, hasAfter = false, hasUnlocked = false, hasLookup = false;
    OSStatus before = 0, readStatus = 0, after = 0, lookupStatus = 0;
    bool unlockedBefore = false, unlockedAfter = false;
    int predicates[4] {-1, -1, -1, -1};
public:
    /**
     * Accept only the dedicated test mode and strict integer descriptor from the controller
     * configuration, and the endpoint must lie outside the standard channels and already be
     * non-blocking. On parse or transport validation failure the observer stays invalid, but the
     * original configuration validation and Security execution are still owned by the original
     * function.
     */
    explicit ReadEvidence(NSDictionary *config) noexcept {
        const int saved = errno;
        try { @try {
            id value = config[@"readEvidenceFd"];
            const bool inspect = [config[@"inspection"] isEqual:@YES];
            const bool denied = [config[@"observeReadDenial"] isEqual:@YES];
            if ([config[@"mode"] isEqual:@"store"] && inspect != denied &&
                [value isKindOfClass:[NSNumber class]] && CFGetTypeID((__bridge CFTypeRef)value) != CFBooleanGetTypeID(
                    )) {
                const double number = [value doubleValue];
                if (number >= 5 && number <= INT_MAX && number == [value intValue]) {
                    const int fd = [value intValue];
                    struct stat info {};
                    const int flags = fcntl(fd, F_GETFL);
                    if (flags >= 0 && (flags & O_NONBLOCK) && fstat(fd, &info) == 0 && S_ISSOCK(info.st_mode)) {
                        descriptor = fd; denial = denied;
                    }
                }
            }
        } @catch (...) {} } catch (...) {}
        errno = saved;
    }
    ReadEvidence(const ReadEvidence &) = delete;
    /**
     * Destruction settles only the private endpoint owned by this observer; after an explicit send
     * the descriptor has already been moved and is not closed again. This boundary covers NoUI,
     * storage-guard, and read-shape exceptions, and the original return value and exception identity
     * do not depend on whether writing succeeded.
     */
    ~ReadEvidence() noexcept { emit(); }
    /**
     * Phase advancement happens before the original operation and neither queries status nor
     * triggers output; previously returned real read facts remain in their own slots. When the
     * current predicate has not been evaluated its slot stays missing, so a boolean from the previous
     * call is never borrowed.
     */
    void step(ReadPhase value) noexcept { phase = value; }
    /**
     * The status proxy accepts only the integer actually returned by the current call and hands it
     * back unchanged to the original decision expression. Metadata queries have dedicated slots and
     * persist with this observation, while secret-read slots bind only real data requests; a query
     * failure never borrows or forges a read-rejection state.
     */
    OSStatus status(ReadPhase value, OSStatus result) noexcept {
        phase = value;
        if (value == ReadPhase::LOOKUP) { hasLookup = true; lookupStatus = result; }
        if (value == ReadPhase::BEFORE) { hasBefore = true; before = result; }
        if (value == ReadPhase::READ) { hasRead = true; readStatus = result; }
        if (value == ReadPhase::AFTER) { hasAfter = true; after = result; }
        return result;
    }
    /**
     * The four shape slots record only short-circuit predicates already evaluated; the new query
     * flow's array and unique slots belong to metadata and only that flow contains the complete
     * exact-target guard. The data and encoding slots belong to the later secret read, an unexecuted
     * slot stays missing, and the decoder preserves the original meaning of old records.
     */
    bool predicate(ReadPhase value, bool result) noexcept {
        phase = value;
        const int slot = static_cast<int>(value) - static_cast<int>(ReadPhase::ARRAY);
        if (slot >= 0 && slot < 4) predicates[slot] = result ? 1 : 0;
        return result;
    }
    /**
     * The unlock boolean comes directly from the same result as the original U marker decision,
     * adding no state query or changing marker bytes. The complete combination is registered only
     * after all three calls return, and sending happens before the original marker write so the error
     * marker path can also read evidence.
     */
    void unlocked(bool first, bool last) noexcept {
        hasUnlocked = true; unlockedBefore = first; unlockedAfter = last; phase = ReadPhase::DONE; }
    /**
     * After rebuilding the allowlist dictionary, output sends one record of at most five hundred
     * twelve bytes and closes its own endpoint; a Foundation or POSIX failure stays confined to
     * diagnostics. There is no retry or fallback log, and original data and framework exceptions
     * cannot enter this record.
     */
    void emit() noexcept {
        if (descriptor < 0) return;
        const int saved = errno, fd = descriptor;
        descriptor = -1;
        try {
            @try {
                NSMutableDictionary *record = [@{@"source": @"TEST_HELPER", @"read": denial ? @"denial" : @"inspection",
                    @"phase": readPhaseNames[static_cast<size_t>(phase)]} mutableCopy];
                if (hasLookup) record[@"lookupStatus"] = @(lookupStatus);
                if (hasBefore) record[@"beforeStatus"] = @(before);
                if (hasRead) record[@"readStatus"] = @(readStatus);
                if (hasAfter) record[@"afterStatus"] = @(after);
                if (hasUnlocked) { record[@"unlockedBefore"] = @(unlockedBefore); record[@"unlockedAfter"] = @(
                    unlockedAfter); }
                NSArray *names = @[@"array", @"unique", @"data32", @"encoding"];
                for (size_t index = 0; index < 4; ++index) if (predicates[index] >= 0) record[names[index]] = @(
                    predicates[index] != 0);
                NSData *json = [NSJSONSerialization dataWithJSONObject:record options:0 error:nullptr];
                if (json && json.length < 512) {
                    NSMutableData *line = [json mutableCopy]; [line appendBytes:"\n" length:1];
                    writeReadPacket(fd, line.bytes, line.length);
                }
            } @catch (...) {}
        } catch (...) {}
        (void)close(fd);
        errno = saved;
    }
};
}
