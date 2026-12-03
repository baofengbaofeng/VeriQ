/**
 * The dedicated keychain controller creates random owned storage only in a disposable graphical login session
 * explicitly authorized by the operator, and creation and deletion may change that account's persistent preferences;
 * the normal pipeline does not run this entry point, and the actual UID or session facts by themselves are not treated
 * as disposable authorization.
 */
#include "../../native/vault/darwin-acl.hpp"
#include "../../native/vault/darwin-read-evidence.hpp"
#include "private-keychain-mode.hpp"
#include <Security/AuthSession.h>
#include <mach-o/dyld.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <fcntl.h>
#include <poll.h>
#include <limits.h>
#include <cerrno>
#include <csignal>
#include <chrono>
#include <memory>

using namespace veriq;
namespace {
const char *acknowledgement = "I authorize Keychain preference changes in this disposable login session.";
using Clock = std::chrono::steady_clock;

/**
 * Diagnostic stages only describe existing startup, creation, and cleanup boundaries, and enumerations and filters are
 * checked item by item without accepting runtime names; these facts do not constitute proof of storage deletion, and a
 * missing stage record must still remain unknown rather than inferring system state from process exit.
 */
enum class DiagnosticStage {
    STARTUP, NO_UI, RECEIVE, CREATE_STATE, LIVE_UID_LOGIN,
    LIVE_SECURITY_SESSION, LIVE_SESSION_BITS, ATTEST_DISPOSABLE, ATTEST_ACK,
    ATTEST_UID, ATTEST_LOGIN, ATTEST_SESSION, HELPER_REALPATH, HELPER_NAME,
    HELPER_STAT, RANDOM, DIRECTORY, DIRECTORY_BIND, KEYCHAIN_CREATE, KEYCHAIN_PATH,
    KEYCHAIN_BIND, KEYCHAIN_MODE, KEYCHAIN_IDENTITY,
    KEYCHAIN_STAT, CREATE_REPLY, CLEANUP_DELETE, CLEANUP_DIRECTORY, OP,
};
NSString *const diagnosticNames[] = {
    @"STARTUP", @"NO_UI", @"RECEIVE", @"CREATE_STATE", @"LIVE_UID_LOGIN",
    @"LIVE_SECURITY_SESSION", @"LIVE_SESSION_BITS", @"ATTEST_DISPOSABLE", @"ATTEST_ACK",
    @"ATTEST_UID", @"ATTEST_LOGIN", @"ATTEST_SESSION", @"HELPER_REALPATH", @"HELPER_NAME",
    @"HELPER_STAT", @"RANDOM", @"DIRECTORY", @"DIRECTORY_BIND", @"KEYCHAIN_CREATE", @"KEYCHAIN_PATH",
    @"KEYCHAIN_BIND", @"KEYCHAIN_MODE", @"KEYCHAIN_IDENTITY",
    @"KEYCHAIN_STAT", @"CREATE_REPLY", @"CLEANUP_DELETE", @"CLEANUP_DIRECTORY", @"OP",
};

/**
 * Operation substages advance only in controller memory, with a record written on entry and at the terminal state
 * rather than outputting step by step; fixed names cover the original boundaries of seed, denial observation, and first
 * removal, do not record accounts or ciphertext, and do not infer a system failure code for a call that has not yet
 * returned.
 */
enum class NativeSubstage {
    INPUT, ACCOUNT, KEY, POLICY, TRUSTED, ARRAY, ACCESS, EXTRA_TRUSTED, EXTRA_ARRAY,
    ACL, AUTH, ADD, HELPER_START, HELPER_COLLECT, HELPER_FRAME, HELPER_DECODE,
    READ, READ_TYPE, VALUE, SNAPSHOT_MATCH, SNAPSHOT_SHAPE, SNAPSHOT_ITEM, SNAPSHOT_ACCESS,
    SNAPSHOT_EXPORT, CIPHER_OPEN, CIPHER_STAT, CIPHER_READ, BASELINE, STATUS_BEFORE,
    EVENT_BEFORE, EVENT_DENIED, EVENT_AFTER, STATUS_AFTER, UNCHANGED_GUARD, DONE, ITEM_DELETE,
};
NSString *const nativeSubstageNames[] = {
    @"input", @"account", @"key", @"policy", @"trusted", @"array", @"access", @"extra-trusted", @"extra-array",
    @"acl", @"auth", @"add", @"helper-start", @"helper-collect", @"helper-frame", @"helper-decode",
    @"read", @"read-type", @"value", @"snapshot-match", @"snapshot-shape", @"snapshot-item", @"snapshot-access",
    @"snapshot-export", @"cipher-open", @"cipher-stat", @"cipher-read", @"baseline", @"status-before",
    @"event-before", @"event-denied", @"event-after", @"status-after", @"unchanged-guard", @"done", @"item-delete",
};
enum class NativeOperation { SEED, READ_DENIAL, REMOVE };
enum class NativeEventFailure { NONE, POLL_ERROR, READ_ERROR, EOF_CLOSED, MARKER, DEADLINE };
NSString *const nativeEventNames[] = {nil, @"poll-error", @"read-error", @"eof", @"marker", @"deadline"};

/**
 * The scoped observer writes fixed JSON before and after the original predicate executes, and during exception
 * unwinding only marks the current stage failed and never catches business exceptions; errors in log writing itself are
 * isolated and errno is restored, and the number of native calls, short-circuit order, and original rejection path do
 * not depend on observation success.
 */
class DiagnosticGate {
    inline static bool outputEnabled = false;
    DiagnosticStage stage;
    bool enabled, passed = false, hasStatus = false, hasErrno = false, hasStore = false;
    OSStatus statusValue = 0;
    int errnoValue = 0;
    bool created = false, storeReferencePresent = false;
    bool hasRegularFile = false, hasOwnerMatches = false, hasPrivateMode = false;
    bool regularFileValue = false, ownerMatchesValue = false, privateModeValue = false;
    NativeOperation operation = NativeOperation::SEED;
    NativeSubstage substage = NativeSubstage::INPUT;
    bool hasPredicate = false, predicateValue = false;
    NativeEventFailure eventFailure = NativeEventFailure::NONE;
    bool hasControllerReply = false;
    int controllerExit = -1;
    NSString *controllerReply = nil;
    void emit(NSString *state) noexcept {
        if (!enabled) return;
        const int savedErrno = errno;
        try {
            @try {
                {
                    NSMutableDictionary *record = [@{@"schemaVersion": @1,
                        @"stage": diagnosticNames[static_cast<size_t>(stage)], @"state": state} mutableCopy];
                    if (stage == DiagnosticStage::OP) {
                        record[@"nativeOperation"] = operation == NativeOperation::SEED ? @"seed" : operation ==
                            NativeOperation::READ_DENIAL ? @"read-denial" : @"remove";
                        record[@"substage"] = nativeSubstageNames[static_cast<size_t>(substage)];
                        if (hasControllerReply) {
                            record[@"controllerExit"] = controllerExit < 0 ? (id)@"NON_NORMAL_OR_UNKNOWN" :
                                @(controllerExit);
                            record[@"controllerReply"] = controllerReply;
                        }
                        if (hasPredicate) record[@"predicate"] = @(predicateValue);
                        if (eventFailure != NativeEventFailure::NONE) record[@"eventFailure"] =
                            nativeEventNames[static_cast<size_t>(eventFailure)];
                    }
                    if (hasStatus) record[@"osStatus"] = @(statusValue);
                    if (hasErrno) record[@"errno"] = @(errnoValue);
                    if (hasStore) { record[@"created"] = @(created);
                        record[@"storeReferencePresent"] = @(storeReferencePresent); }
                    if (hasRegularFile) record[@"regularFile"] = @(regularFileValue);
                    if (hasOwnerMatches) record[@"ownerMatches"] = @(ownerMatchesValue);
                    if (hasPrivateMode) record[@"privateMode"] = @(privateModeValue);
                    writeRecord(record);
                }
            } @catch (...) {}
        } catch (...) {}
        errno = savedErrno;
    }
public:
    /**
     * All stages and read diagnostics share the original count and byte budget, and records enter the same output sink
     * only after being rebuilt inside the parent controller; new read records do not open another log path, and the
     * existing wait buffer, single-line limit, and signal-safety enabling conditions remain consistent.
     */
    static void writeRecord(NSDictionary *record) noexcept {
        if (!record) return;
        const int savedErrno = errno;
        static size_t count = 0, total = 0;
        static NSMutableData *waiting = nil;
        try { @try {
            if (count < 96 && total < 8192) {
                NSData *json = [NSJSONSerialization dataWithJSONObject:record options:0 error:nullptr];
                if (json && json.length < 512 && total + json.length + 1 <= 8192) {
                    NSMutableData *line = [json mutableCopy];
                    [line appendBytes:"\n" length:1];
                    ++count; total += line.length;
                    if (!outputEnabled) {
                        if (!waiting) waiting = [NSMutableData data];
                        [waiting appendData:line];
                    } else {
                        if (waiting) { (void)write(2, waiting.bytes, waiting.length); waiting = nil; }
                        (void)write(2, line.bytes, line.length);
                    }
                }
            }
        } @catch (...) {} } catch (...) {}
        errno = savedErrno;
    }
    /**
     * Startup records are first kept in bounded memory, and writing to the pipe is allowed only after the original
     * SIGPIPE-ignore setting actually succeeds; this avoids the observer terminating the process early while handling a
     * closed stderr, without changing the original signal call order or adding new system calls.
     */
    static void enableOutput(bool safe) noexcept { outputEnabled = safe; }
    /**
     * The entry record uses only compile-time stages and a boolean switch, and ordinary subsequent requests do not
     * enable initial receive observation; the constructor performs no security or file operations, and failure
     * observation does not throw new exceptions to the caller or change the existing request processing order.
     */
    explicit DiagnosticGate(DiagnosticStage value, bool active = true) noexcept : stage(value), enabled(active) {
        emit(@"entered"); }
    /**
     * The destructor only supplements the failure fact for stages that have not yet passed, does not infer whether
     * system calls modified storage, and does not try to clean up or retry; therefore the existing order of replying
     * rejection before cleanup in catch, and the race window where the outer layer may force-kill the process, remain
     * unchanged.
     */
    ~DiagnosticGate() noexcept { if (!passed) emit(@"failed"); }
    /**
     * The pass flag is updated only after the original predicate has passed, the removal terminal state retains the
     * current deletion stage and real return code while other operations still clear to done; a log failure does not
     * retract the business result, and the caller must still wait for the original control protocol receipt and test
     * completion.
     */
    void pass() noexcept {
        if (stage == DiagnosticStage::OP && operation != NativeOperation::REMOVE) {
            step(this, NativeSubstage::DONE);
        }
        passed = true;
        emit(@"passed");
    }
    /**
     * Each observed operation constructs the scope only once, first writes a resultless entry and then reuses the
     * current substage slot, and first removal receives the admission bit from the owning fixture; a non-admitted call
     * does not output, exceptions unwind along the original path, and absent a terminal state the result remains
     * unknown rather than guessing system results.
     */
    explicit DiagnosticGate(NativeOperation value, bool active = true) noexcept : stage(DiagnosticStage::OP),
        enabled(active), operation(value),
        substage(value == NativeOperation::READ_DENIAL ? NativeSubstage::BASELINE : NativeSubstage::INPUT) {
            emit(@"entered"); }
    /**
     * Advancing the substage only modifies the bounded memory slot and clears the previous step's return facts,
     * performing no system query, allocation, or log output; shared helper functions remain no-ops without an observer,
     * so normal commands produce no extra diagnostics or borrow facts from the previous seed.
     */
    static void step(DiagnosticGate *gate, NativeSubstage value) noexcept {
        if (!gate) return;
        gate->substage = value;
        gate->hasStatus = gate->hasErrno = gate->hasPredicate = gate->hasControllerReply = false;
        gate->eventFailure = NativeEventFailure::NONE;
    }
    /**
     * The exit and reply classification after collection completion come from the original objects the controller
     * already holds, bytes are classified only in memory and not copied into the record; this fact slot binds only to
     * the helper-frame stage and is cleared by subsequent advances, and does not populate helper fields for a command
     * Node did not run.
     */
    static void reply(DiagnosticGate *gate, int code, NSString *shape) noexcept {
        if (gate) { gate->hasControllerReply = true; gate->controllerExit = code; gate->controllerReply = shape; }
    }
    /**
     * The complete short-circuit expression of the original predicate is evaluated only once and returned unchanged,
     * and subsequent conditions that are not executed produce no separate fact; retaining the true value also allows
     * subsequent memory allocation to throw, so a scope failure cannot be miswritten as the predicate itself having
     * returned false.
     */
    static bool predicate(DiagnosticGate *gate, bool value) noexcept {
        if (gate) { gate->hasPredicate = true; gate->predicateValue = value; }
        return value;
    }
    /**
     * The status proxy only wraps the return value of a Security call that would have executed anyway, and hands the
     * number back directly when there is no observer; it calls no error description or retry, does not change the
     * original comparison constants, and subsequent original predicates still control failure and short-circuit
     * execution direction.
     */
    static OSStatus status(DiagnosticGate *gate, OSStatus value) noexcept { return gate ? gate->status(value) : value; }
    /**
     * File calls return the original integer type and save the immediate errno only on failure, and each success clears
     * an error previously saved by an EINTR retry; loop reads, close ordering, and exception text remain unchanged, and
     * positive return values carry no file content or identity facts.
     */
    template <typename T> static T fileResult(DiagnosticGate *gate, T value) noexcept {
        if (gate) { gate->hasErrno = value < 0; if (value < 0) gate->errnoValue = errno; }
        return value;
    }
    /**
     * Event classification uses only the return value of the current original poll or read and the original byte
     * comparison result, with the class provided by the fixed call site rather than input text; only a failed system
     * call saves the immediate errno, and EOF, error markers, and deadline exhaustion cannot fake a helper exit code.
     */
    static void event(DiagnosticGate *gate, NativeEventFailure failure, bool syscall = false) noexcept {
        if (gate) { gate->eventFailure = failure; gate->hasErrno = syscall; if (syscall) gate->errnoValue = errno; }
    }
    /**
     * The event read proxy adds no reads and fully preserves the original read return value, and the original
     * equals-one check still decides whether to continue comparing the marker; negative returns and EOF produce only
     * bounded failure classes, and do not export the bytes read or interpret channel closure as a normal child exit.
     */
    static ssize_t eventRead(DiagnosticGate *gate, ssize_t value) noexcept {
        if (value < 0) event(gate, NativeEventFailure::READ_ERROR, true);
        else if (value == 0) event(gate, NativeEventFailure::EOF_CLOSED);
        return value;
    }
    /**
     * Marker comparison only receives the equality boolean result actually executed by the original short-circuit
     * chain, and on error records a fixed class without saving expected or actual bytes; the caller's require continues
     * to throw the original exception, and the observer does not change the success condition or wait deadline of that
     * event.
     */
    static bool eventMarker(DiagnosticGate *gate, bool value) noexcept {
        if (!value) {
            event(gate, NativeEventFailure::MARKER);
        }
        return value;
    }
    /**
     * System status is saved immediately from the return value of the executed call, without calling any Security API
     * again or querying an error description; here only bounded numeric values are recorded to locate real target
     * failures, and the original success constants and subsequent short-circuit predicates remain determined by the
     * call site.
     */
    OSStatus status(OSStatus value) noexcept { hasStatus = true; statusValue = value; return value; }
    /**
     * POSIX integer failure saves errno immediately after the original call, subsequent logging will not overwrite the
     * actual error number, and no file or identity query is added; a success result does not output an errno possibly
     * belonging to an old call, and the call site continues to judge by the original return value and short-circuit
     * conditions.
     */
    int posix(int value) noexcept { if (value < 0) { hasErrno = true; errnoValue = errno; } return value; }
    /**
     * The permission guard only hands back the number already saved when a system call failed, and a zero value
     * indicates a policy rejection with no errno; diagnostics must not re-read logs or a destructor's possibly changed
     * process error state, and must not add fixed exception text or file attributes to the record.
     */
    void privateModeError(int value) noexcept { if (value != 0) { hasErrno = true; errnoValue = value; } }
    /**
     * Null-pointer failure of path and directory functions saves only the immediate errno, not the pointer value or
     * path text, and does not re-parse or create; the pointer is still handed back to the original condition unchanged,
     * thereby maintaining the existing short-circuit semantics and the order of object assignment when failure occurs.
     */
    template <typename T> T *posix(T *value) noexcept { if (!value) { hasErrno = true; errnoValue = errno;
        } return value; }
    /**
     * The login query preserves the failure number according to its own error return convention without recording the
     * user name, and a negative return reads the immediate errno on the compatible path; here no identity read or
     * session re-query is added, and the actual UID and login conditions still execute only the originally permitted
     * single judgment.
     */
    int login(int value) noexcept { if (value != 0) { hasErrno = true; errnoValue = value > 0 ? value : errno;
        } return value; }
    /**
     * Creation state only copies whether the flag already set on the object and whether the existing reference is
     * empty, and never adds a storage query or converts it into a deletion-complete conclusion; in particular, when
     * system creation returns failure but a reference exists, both facts are retained so the existing cleanup path
     * decides subsequent operations.
     */
    void store(bool wasCreated, bool referencePresent) noexcept { hasStore = true; created = wasCreated;
        storeReferencePresent = referencePresent; }
    /**
     * File type facts only save the boolean result already evaluated by the original short-circuit chain and return it
     * unchanged, executing no extra query and emitting nothing immediately; when subsequent conditions are not executed
     * the field stays missing, so the terminal record can distinguish a type failure from an owner and permission
     * judgment not yet observed.
     */
    bool regularFile(bool value) noexcept { hasRegularFile = true; regularFileValue = value; return value; }
    /**
     * The owner fact only receives the result of the original equality judgment without reading an identity or numeric
     * UID, and the return value does not change short-circuit direction; this point is reached only if the preceding
     * file type judgment passed, so a missing field still means not evaluated rather than an erroneous negative
     * conclusion.
     */
    bool ownerMatches(bool value) noexcept { hasOwnerMatches = true; ownerMatchesValue = value; return value; }
    /**
     * The private permission fact only records the boolean result of the original predicate over group and other user
     * permission bits, neither modifying the mode nor exporting the numeric mode; recording is deferred to the existing
     * pass or destructor failure boundary, thereby preserving the order of original rejection, exception unwinding, and
     * cleanup execution.
     */
    bool privateMode(bool value) noexcept { hasPrivateMode = true; privateModeValue = value; return value; }
};

/**
 * The control channel uses Foundation to parse a single-line bounded JSON, and the raw input is cleaned up by scope
 * after parsing and never written to logs; all errors return only a static boolean state, and the controller does not
 * hand framework exceptions or system descriptions containing request bodies to the external test report.
 */
NSDictionary *receive() {
    Secret bytes;
    bytes.bytes.reserve(8192);
    for (;;) {
        uint8_t byte = 0;
        ssize_t count = read(0, &byte, 1);
        if (count < 0 && errno == EINTR) continue;
        if (count == 0 && bytes.bytes.empty()) return nil;
        require(count == 1 && bytes.bytes.size() < 8192);
        if (byte == '\n') break;
        bytes.bytes.push_back(byte);
    }
    id value = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:bytes.bytes.data()
        length:bytes.bytes.size()] options:0 error:nullptr];
    require([value isKindOfClass:[NSDictionary class]]);
    return value;
}
/**
 * The controller reply is generated as single-line JSON by Foundation and its length is checked before writing, and the
 * call site can only provide established result fields and cannot append exception reasons; the private response may
 * contain V1 data for in-memory test verification, so the external caller must continue to forbid outputting the body
 * as logs or assertion differences.
 */
void send(NSDictionary *value) {
    NSData *bytes = [NSJSONSerialization dataWithJSONObject:value options:0 error:nullptr];
    require(bytes && bytes.length < 8192);
    const uint8_t *data = static_cast<const uint8_t *>(bytes.bytes);
    size_t offset = 0;
    while (offset < bytes.length) {
        ssize_t count = write(1, data + offset, bytes.length - offset);
        if (count < 0 && errno == EINTR) continue;
        require(count > 0); offset += count;
    }
    require(write(1, "\n", 1) == 1);
}
/**
 * Session facts come from the real UID, login name, and public Security session API, not from a redirectable HOME or
 * configured user name; only a non-root graphical login session is accepted, and the returned facts are for the
 * operator to declare an exact binding, as the facts themselves do not authorize creating disposable storage.
 */
NSDictionary *sessionFacts() {
    char login[256] {};
    SecuritySessionId session = 0;
    SessionAttributeBits attributes = 0;
    { DiagnosticGate gate(DiagnosticStage::LIVE_UID_LOGIN);
        require(getuid() != 0 && getuid() == geteuid() && gate.login(getlogin_r(login, sizeof(login))) == 0);
            gate.pass(); }
    { DiagnosticGate gate(DiagnosticStage::LIVE_SECURITY_SESSION);
        require(gate.status(SessionGetInfo(callerSecuritySession, &session, &attributes)) == errSecSuccess &&
            session != 0); gate.pass(); }
    { DiagnosticGate gate(DiagnosticStage::LIVE_SESSION_BITS);
        require((attributes & sessionHasGraphicAccess) && !(attributes & sessionIsRoot)); gate.pass(); }
    return @{ @"uid": @(getuid()), @"login": [NSString stringWithUTF8String:login], @"session": @(session) };
}
/**
 * Before creating the fixture, the operator's explicit disposable declaration, the fixed side-effect acknowledgement
 * text, and field-by-field equal actual session facts must all be present; knowing only the UID or being able to run
 * sudo does not satisfy the authorization condition here, and rejection occurs before any keychain creation call.
 */
void attest(NSDictionary *value, NSDictionary *facts) {
    { DiagnosticGate gate(DiagnosticStage::ATTEST_DISPOSABLE);
        require([value isKindOfClass:[NSDictionary class]] && [value[@"disposable"] isEqual:@YES]); gate.pass(); }
    { DiagnosticGate gate(DiagnosticStage::ATTEST_ACK);
        require([value[@"acknowledgement"] isEqual:[NSString stringWithUTF8String:acknowledgement]]); gate.pass(); }
    size_t index = 0;
    const DiagnosticStage stages[] = {DiagnosticStage::ATTEST_UID, DiagnosticStage::ATTEST_LOGIN,
        DiagnosticStage::ATTEST_SESSION};
    for (NSString *key in @[@"uid", @"login", @"session"]) {
        DiagnosticGate gate(stages[index++]); require([value[key] isEqual:facts[key]]); gate.pass();
    }
}

/**
 * The fixed test member must be in the same real build directory as the controller, and path resolution occurs only
 * inside the test binary and does not read business configuration; the parent PID only corroborates the inheritance
 * relationship, and the actual storage authorization still comes from the explicit session declaration and the random
 * directory owned by the current controller.
 */
std::string helperPath() {
    char executable[PATH_MAX], physical[PATH_MAX];
    uint32_t size = sizeof(executable);
    { DiagnosticGate gate(DiagnosticStage::HELPER_REALPATH);
        require(_NSGetExecutablePath(executable, &size) == 0 && gate.posix(realpath(executable, physical)));
            gate.pass(); }
    std::string path(physical);
    { DiagnosticGate gate(DiagnosticStage::HELPER_NAME);
        require(path.substr(path.find_last_of('/') + 1) == "veriq_keychain_controller"); gate.pass(); }
    path.replace(path.find_last_of('/') + 1, std::string::npos, "veriq_agent");
    struct stat info {};
    { DiagnosticGate gate(DiagnosticStage::HELPER_STAT);
        require(gate.posix(lstat(path.c_str(), &info)) == 0 && S_ISREG(info.st_mode) && info.st_uid == getuid() &&
            !(info.st_mode & 0022)); gate.pass(); }
    return path;
}
/**
 * The controller itself verifies the two exact UUIDs and encodes the account by raw bytes, and cannot directly accept
 * an arbitrary Keychain account or service name; these rules match the helper's V1 scope, ensuring that the injected
 * negative cases, readback, and deletion always belong to the test entry declared in this request.
 */
NSString *account(NSDictionary *request) {
    std::string result;
    const char *digits = "0123456789abcdef";
    for (NSString *field in @[@"profile", @"version"]) {
        id value = request[field];
        require([value isKindOfClass:[NSString class]] && [value length] == 36);
        const char *text = [value UTF8String];
        require(text && strlen(text) == 36);
        for (size_t index = 0; index < 36; ++index) {
            const unsigned char c = text[index];
            if (index == 8 || index == 13 || index == 18 || index == 23) require(c == '-');
            else require((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'));
            result.push_back(digits[c >> 4]); result.push_back(digits[c & 15]);
        }
        if ([field isEqual:@"profile"]) result.push_back('/');
    }
    return [NSString stringWithUTF8String:result.c_str()];
}

/**
 * The complete ciphertext file of the owned test store is read only into memory for comparison, to observe whether the
 * rejection path modifies persistent state, and the content is not written into evidence or temporary copies; this
 * comparison is not decryption readback proof, and the actual thirty-two-byte readback is still verified by an
 * independent process request from the normal helper.
 */
Bytes ciphertext(const std::string &path, DiagnosticGate *gate = nullptr) {
    DiagnosticGate::step(gate, NativeSubstage::CIPHER_OPEN);
    const int fd = DiagnosticGate::fileResult(gate, open(path.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
    require(fd >= 0);
    struct stat info {};
    DiagnosticGate::step(gate, NativeSubstage::CIPHER_STAT);
    if (DiagnosticGate::fileResult(gate, fstat(fd, &info)) != 0 || !S_ISREG(info.st_mode) || info.st_uid != getuid() ||
        info.st_size < 0 || info.st_size > 1048576) {
        close(fd); throw std::runtime_error("VAULT_FIXTURE_FILE_INVALID");
    }
    Bytes bytes(static_cast<size_t>(info.st_size));
    size_t offset = 0;
    DiagnosticGate::step(gate, NativeSubstage::CIPHER_READ);
    while (offset < bytes.size()) {
        ssize_t count = DiagnosticGate::fileResult(gate, read(fd, bytes.data() + offset, bytes.size() - offset));
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) { close(fd); throw std::runtime_error("VAULT_FIXTURE_FILE_INVALID"); }
        offset += count;
    }
    close(fd);
    return bytes;
}

/**
 * Each pair of pipes is held by a local object until the endpoints are handed over, and descriptors already obtained
 * are also closed when creating subsequent endpoints or when fork fails; the child inherits only standard input/output,
 * the configuration pipe, and the dedicated barrier, and other controller endpoints do not prolong another helper's
 * parent lifetime.
 */
struct Pair {
    int fd[2] {-1, -1};
    /**
     * Construction only allocates an anonymous local pipe or bidirectional barrier socket, creating no path or named
     * service; both endpoints remain in the same ownership object until explicitly handed over, so a later preparation
     * failure does not leave behind a write end still holding helper control input.
     */
    explicit Pair(bool socket = false) { require((socket ? socketpair(AF_UNIX, SOCK_STREAM, 0, fd) : pipe(fd)) == 0); }
    Pair(const Pair &) = delete;
    /**
     * The destructor closes only endpoints still recorded in this object, and descriptors already handed over via take
     * are the responsibility of Child or another explicit scope; this single transfer avoids a repeated close
     * unexpectedly closing other control connections whose numbers the system later reuses.
     */
    ~Pair() { for (int descriptor : fd) if (descriptor >= 0) close(descriptor); }
    /**
     * Endpoint transfer returns the original descriptor and immediately invalidates the local slot, thereby handing
     * close responsibility to the object that actually uses the endpoint; the index is provided only by fixed internal
     * call sites, is not read from JSON requests, and does not allow external selection of an arbitrary process file
     * descriptor.
     */
    int take(size_t index) { const int result = fd[index]; fd[index] = -1; return result; }
};

/**
 * The first-admission selector stores only the admission bits for the two fixed test modes, a non-selected call
 * consumes no quota and subsequent calls of the same kind do not open a channel again; the self-test drives this
 * instance directly to prove at most two per fixture, and must not miswrite a later uncollected read as already
 * observed.
 */
class ReadAdmission {
    bool inspected = false, denied = false;
public:
    /**
     * Admission only changes in-memory boolean bits and returns whether it belongs to the first legitimate mode, and
     * the two modes appearing together or both missing are not accepted; this selection occurs in the original helper
     * startup path and does not depend on query results, protocol output, or sequence numbers in external input.
     */
    bool take(bool inspection, bool denial) noexcept {
        if (inspection == denial) return false;
        bool &used = inspection ? inspected : denied;
        if (used) return false;
        used = true;
        return true;
    }
};

/**
 * The controller private read channel is allocated after the original four endpoint groups and duplicates both sides to
 * free numbers five and above, so new descriptors do not overwrite configuration or the barrier; creation failure
 * leaves only missing evidence and does not throw into the original startup path or add waiting and retries.
 */
class ReadChannel {
    int reader = -1, writer = -1;
    bool selected = false, denial = false, eof = false, bad = false, finished = false;
    unsigned char bytes[513] {};
    size_t used = 0;
    /**
     * Decoding accepts only strict numbers, booleans, and phase prefixes and rebuilds a bounded dictionary, rejecting
     * any extra field or read type mismatch; the raw packet is never given to logs, and Foundation exceptions only
     * affect diagnostic availability and cannot change controller business errors.
     */
    NSDictionary *decode() {
        if (!used || used > 512 || bytes[used - 1] != '\n') return nil;
        for (size_t index = 0; index + 1 < used; ++index) if (bytes[index] == '\n') return nil;
        id raw = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:bytes length:used - 1] options:0
            error:nullptr];
        if (![raw isKindOfClass:[NSDictionary class]]) return nil;
        NSDictionary *value = raw;
        if (![value[@"source"] isEqual:@"TEST_HELPER"] || ![value[@"read"] isEqual:denial ? @"denial" : @"inspection"])
            return nil;
        NSString *phase = value[@"phase"];
        NSArray *common = @[@"entry", @"no-ui", @"store", @"status", @"permission", @"account", @"dispatch"];
        NSArray *phases = denial ? @[@"channel", @"before", @"read", @"after", @"done"] : @[@"read", @"array",
            @"unique", @"data32", @"encoding", @"done"];
        const bool lookupFlow = value[@"lookupStatus"] != nil || [phase isEqual:@"lookup"];
        if (lookupFlow) phases = denial ? @[@"lookup", @"array", @"unique", @"before", @"read", @"after",
            @"done"] : @[@"lookup", @"array", @"unique", @"read", @"data32", @"encoding", @"done"];
        if (![phase isKindOfClass:[NSString class]] || (![phases containsObject:phase] && (lookupFlow ||
            ![common containsObject:phase]))) return nil;
        NSMutableArray *fields = [NSMutableArray array];
        NSString *optional = nil;
        /**
         * The new flow first accepts the array and complete unique-target predicates of the same metadata query, then
         * allows independent secret read state to appear; when an old record has no query slot, the original phase
         * prefix is still used, and query failure or shape failure is never patched into an authorization-denial fact.
         */
        if (lookupFlow) {
            [fields addObject:@"lookupStatus"];
            if (![phase isEqual:@"lookup"]) {
                if (![value[@"lookupStatus"] isEqual:@0]) return nil;
                NSArray *predicates = @[@"array", @"unique"];
                const NSUInteger position = [predicates indexOfObject:phase];
                const NSUInteger index = position == NSNotFound ? 2 : position;
                for (NSUInteger n = 0; n < std::min(index + 1, static_cast<NSUInteger>(2)); ++n) {
                    NSString *key = predicates[n];
                    if (n < index && value[key] != (__bridge id)kCFBooleanTrue) return nil;
                    if (value[key]) [fields addObject:key];
                    else if (n < index) return nil;
                }
            }
            if (!denial && [@[@"read", @"data32", @"encoding", @"done"] containsObject:phase]) {
                [fields addObject:@"readStatus"];
                NSArray *predicates = @[@"data32", @"encoding"];
                const NSUInteger index = [phase isEqual:@"done"] ? 2 : [predicates indexOfObject:phase];
                if (index != NSNotFound) {
                    if (![value[@"readStatus"] isEqual:@0]) return nil;
                    for (NSUInteger n = 0; n < std::min(index + 1, static_cast<NSUInteger>(2)); ++n) {
                        NSString *key = predicates[n];
                        if (n < index && value[key] != (__bridge id)kCFBooleanTrue) return nil;
                        if (value[key]) [fields addObject:key];
                        else if (n < index) return nil;
                    }
                }
            }
        }
        if (denial) {
            if ([@[@"before", @"read", @"after", @"done"] containsObject:phase]) [fields addObject:@"beforeStatus"];
            if ([@[@"read", @"after", @"done"] containsObject:phase]) [fields addObject:@"readStatus"];
            if ([@[@"after", @"done"] containsObject:phase]) [fields addObject:@"afterStatus"];
            if ([phase isEqual:@"done"]) [fields addObjectsFromArray:@[@"unlockedBefore", @"unlockedAfter"]];
        } else if (!lookupFlow) {
            if ([phases containsObject:phase]) [fields addObject:@"readStatus"];
            NSArray *predicates = @[@"array", @"unique", @"data32", @"encoding"];
            const NSUInteger index = [phase isEqual:@"done"] ? 4 : [predicates indexOfObject:phase];
            if (index != NSNotFound) {
                if (![value[@"readStatus"] isEqual:@0]) return nil;
                for (NSUInteger n = 0; n < std::min(index + 1, static_cast<NSUInteger>(4)); ++n) {
                    NSString *key = predicates[n];
                    if (n < index && value[key] != (__bridge id)kCFBooleanTrue) return nil;
                    if (value[key]) [fields addObject:key];
                    else if (n < index) return nil;
                }
            }
        }
        if ([phase isEqual:@"lookup"]) optional = @"lookupStatus";
        if ([phase isEqual:@"before"]) optional = @"beforeStatus";
        if ([phase isEqual:@"read"]) optional = @"readStatus";
        if ([phase isEqual:@"after"]) optional = @"afterStatus";
        for (id key in value) if (![@[@"source", @"read", @"phase"] containsObject:key] &&
            ![fields containsObject:key]) return nil;
        NSMutableDictionary *safe = [@{@"source": @"TEST_HELPER", @"phase": phase} mutableCopy];
        for (NSString *key in fields) {
            id number = value[key];
            if (!number) { if ([key isEqual:optional]) continue; return nil; }
            if (![number isKindOfClass:[NSNumber class]]) return nil;
            const bool boolean = CFGetTypeID((__bridge CFTypeRef)number) == CFBooleanGetTypeID();
            if ([key hasSuffix:@"Status"]) {
                const double actual = [number doubleValue];
                if (boolean || actual < INT32_MIN || actual > INT32_MAX || actual != [number longLongValue]) return nil;
                safe[key] = @([number intValue]);
            } else {
                if (!boolean) return nil;
                safe[key] = @([number boolValue]);
            }
        }
        if (([safe[@"unlockedBefore"] isEqual:@YES] && ![safe[@"beforeStatus"] isEqual:@0]) ||
            ([safe[@"unlockedAfter"] isEqual:@YES] && ![safe[@"afterStatus"] isEqual:@0])) return nil;
        return safe;
    }
public:
    /**
     * The default channel has no allocated resources and no implicit selection, so ordinary helper calls keep the
     * original file descriptor set; only prepare after the first mode selection attempts to establish the private
     * transport, and failure is still settled within the same object.
     */
    ReadChannel() = default;
    ReadChannel(const ReadChannel &) = delete;
    /**
     * The first admission for a single fixture is decided by Fixture, and the channel is responsible only for the
     * descriptor lifecycle of that selected startup; nonblocking and CLOEXEC on both ends are configured before
     * delivery, and any intermediate error closes allocated endpoints and restores the original errno.
     */
    void prepare(bool denied) noexcept {
        selected = true; denial = denied;
        const int saved = errno;
        int pair[2] {-1, -1};
        if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0) {
            reader = fcntl(pair[0], F_DUPFD_CLOEXEC, 5);
            writer = fcntl(pair[1], F_DUPFD_CLOEXEC, 5);
            close(pair[0]); close(pair[1]);
            if (reader < 0 || writer < 0 || fcntl(reader, F_SETFL, O_NONBLOCK) < 0 || fcntl(writer, F_SETFL,
                O_NONBLOCK) < 0) {
                if (reader >= 0) close(reader);
                if (writer >= 0) close(writer);
                reader = writer = -1;
            }
        }
        errno = saved;
    }
    /**
     * The child retains only this dynamic write end and clears its execute-close flag, while the other parent ends are
     * still handled by the existing close loop; the number is allocated by the kernel and does not participate in the
     * zero-to-four dup2 mapping, so the new capability cannot reuse or overwrite the existing control flow.
     */
    int childWriter() const noexcept { return writer; }
    /**
     * The parent closes its own write end immediately after fork, so the helper can observe a normal EOF after
     * explicitly sending and closing; an invalid endpoint remains a no-op, and a single close zeroes the slot to avoid
     * the destructor later mistakenly closing a system-reused number.
     */
    void closeWriter() noexcept { const int saved = errno; if (writer >= 0) close(writer); writer = -1; errno = saved; }
    /**
     * Each existing event or collection boundary attempts at most two nonblocking reads, with a total buffer of at most
     * five hundred thirteen bytes to detect overlong input; no poll, sleep, or EOF wait is added, a full buffer is
     * judged rejected directly, and all system errors restore the pre-call errno.
     */
    void drain() noexcept {
        if (reader < 0 || eof || bad || finished) return;
        const int saved = errno;
        for (int attempt = 0; attempt < 2 && !eof && !bad; ++attempt) {
            const ssize_t count = recv(reader, bytes + used, sizeof(bytes) - used, MSG_DONTWAIT);
            if (count > 0) { used += static_cast<size_t>(count); if (used == sizeof(bytes)) bad = true; }
            else if (count == 0) eof = true;
            else { if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) bad = true; break; }
        }
        errno = saved;
    }
    /**
     * The terminal state returns only bounded records with explicit provenance, and data admitted but not yet EOF is
     * marked incomplete rather than guessed as helper state; parse exceptions and extra bytes beyond the packet are
     * rejected directly, the original packet is overwritten afterward, and the caller outputs at most once without
     * rescuing business results.
     */
    NSDictionary *finish() noexcept {
        if (!selected || finished) return nil;
        const int saved = errno;
        NSDictionary *result = nil;
        drain(); finished = true;
        try {
            @try {
                NSDictionary *helper = (!bad && eof && used) ? decode() : nil;
                const bool truncated = used && bytes[used - 1] != '\n';
                NSString *transport = bad || (eof && used && !helper &&
                    !truncated) ? @"REJECTED" : helper ? @"AVAILABLE" : used ? @"INCOMPLETE" : @"MISSING";
                NSMutableDictionary *record = [@{@"schemaVersion": @1, @"stage": @"HR", @"state": @"observed",
                    @"source": @"NATIVE_CONTROLLER",
                    @"read": denial ? @"denial" : @"inspection", @"admission": @"FIRST",
                        @"transport": transport} mutableCopy];
                if (helper) record[@"helper"] = helper;
                result = record;
            } @catch (...) {}
        } catch (...) {}
        wipe(bytes, sizeof(bytes));
        errno = saved;
        return result;
    }
    /**
     * The destructor releases only endpoints still belonging to the current channel and overwrites the candidate buffer
     * of at most five hundred thirteen bytes, running no business cleanup; the terminal state is settled by Child
     * before the original close and reap, so the helper's original exit deadline is not extended for diagnostics.
     */
    ~ReadChannel() noexcept {
        const int saved = errno;
        if (reader >= 0) close(reader);
        if (writer >= 0) close(writer);
        wipe(bytes, sizeof(bytes));
        errno = saved;
    }
};

/**
 * The handle of a single test child stores the real fork relationship and all private endpoints, and the destructor
 * first ends input and then waits with a bound for exit; if the kernel has not confirmed exit, the PID remains in the
 * controller's ownership set and blocks storage deletion, and a sent termination signal must not be written as cleanup
 * success.
 */
struct Child {
    std::set<pid_t> &owners;
    pid_t pid = -1;
    int input = -1, output = -1, control = -1, status = 0;
    bool exited = false, waitLost = false;
    Secret response;
    ReadChannel evidence;
    /**
     * The child object binds to the controller's ownership set and reserves maximum response capacity, so subsequent
     * accumulation of secret output does not repeatedly free the old buffer; it has not forked yet at this point, so a
     * construction failure does not produce a child that needs termination but whose handle has already been lost.
     */
    explicit Child(std::set<pid_t> &value) : owners(value) { response.bytes.reserve(512); }
    Child(const Child &) = delete;
    /**
     * Before reaping, first use waitpid to verify the real child relationship is still held, and only send a
     * termination signal when the relationship still exists; when the wait relationship is lost, preserve the unknown
     * state and forbid sending a signal for this PID again, so number reuse does not affect unrelated processes.
     */
    void reap(bool terminate) {
        if (pid <= 0 || exited || waitLost) return;
        const pid_t initial = waitpid(pid, &status, WNOHANG);
        if (initial == pid) { exited = true; owners.erase(pid); return; }
        if (initial < 0 && errno != EINTR) { waitLost = true; return; }
        if (terminate) kill(pid, SIGKILL);
        const auto deadline = Clock::now() + std::chrono::milliseconds(600);
        while (Clock::now() < deadline) {
            const pid_t observed = waitpid(pid, &status, WNOHANG);
            if (observed == pid) { exited = true; owners.erase(pid); return; }
            if (observed < 0 && errno != EINTR) { waitLost = true; return; }
            poll(nullptr, 0, 5);
        }
    }
    /**
     * The destructor closes the private input so the EOF monitor can finish the helper, then reaps the direct child
     * with a bound and cleans the response buffer; if the kernel still has not confirmed exit, the ownership set keeps
     * the record, so upper layers cannot successfully delete or claim to have cleaned up storage still in use.
     */
    ~Child() {
        DiagnosticGate::writeRecord(evidence.finish());
        if (input >= 0) close(input);
        if (output >= 0) close(output);
        if (control >= 0) close(control);
        reap(true);
    }
    /**
     * The exit code is extracted only from a normal exit status already confirmed by waitpid, and signal death or
     * unconfirmed exit uniformly keeps a separate negative value; this value lets the test judge whether a complete
     * reply was received, and does not treat a signal request, EOF close, or successful pipe write as system operation
     * success.
     */
    int code() const { return exited && WIFEXITED(status) ? WEXITSTATUS(status) : -1; }
    /**
     * The reply classification only checks the bounded shape of the existing complete buffer and does not decode or
     * export the key; OK_FRAME_SHAPE is the same as the original frame predicate and only means length and boundaries
     * conform, and whether the encoding is valid is still decided by the original subsequent parser.
     */
    NSString *replyClass() const noexcept {
        if (response.bytes.empty()) return @"EMPTY";
        if (response.bytes.size() == 50 && memcmp(response.bytes.data(), "V1 ok ", 6) == 0 &&
            response.bytes.back() == '\n') return @"OK_FRAME_SHAPE";
        for (const char *value : {"V1 ok\n", "V1 ready\n", "V1 missing\n", "V1 locked\n", "V1 unavailable\n",
            "V1 failed\n", "V1 mutation-unconfirmed\n"}) if (equals(value)) return @"KNOWN_V1_STATUS";
        return @"OTHER";
    }
    /**
     * Barrier confirmation only reads the current child's private control socket and is constrained by a shared
     * monotonic-clock deadline, and error bytes and early closure cause the test to fail; the call site only expects
     * the ready marker after a genuine absence, and does not guess the race window by polling the keychain or waiting a
     * fixed time.
     */
    void event(char expected, Clock::time_point deadline, DiagnosticGate *gate = nullptr) {
        while (Clock::now() < deadline) {
            evidence.drain();
            pollfd watched {control, POLLIN, 0};
            const int ready = poll(&watched, 1, 25);
            if (ready < 0 && errno == EINTR) continue;
            if (ready < 0) DiagnosticGate::event(gate, NativeEventFailure::POLL_ERROR, true);
            require(ready >= 0);
            if (!ready) continue;
            char value = 0;
            require(DiagnosticGate::eventRead(gate, read(control, &value, 1)) == 1 && DiagnosticGate::eventMarker(gate,
                value == expected));
            return;
        }
        DiagnosticGate::event(gate, NativeEventFailure::DEADLINE);
        require(false);
    }
    /**
     * The new outcome marker comes from the actual SecItemAdd status already returned by the helper, accepting only two
     * fixed bytes for success or duplicate; it is not a substitute for the V1 modification receipt, and the controller
     * must still collect the official reply and confirm both processes exited before reporting the race verification
     * result.
     */
    char outcome(Clock::time_point deadline) {
        while (Clock::now() < deadline) {
            pollfd watched {control, POLLIN, 0};
            const int ready = poll(&watched, 1, 25);
            if (ready < 0 && errno == EINTR) continue;
            require(ready >= 0);
            if (!ready) continue;
            char value = 0;
            require(read(control, &value, 1) == 1 && (value == 'A' || value == 'D'));
            return value;
        }
        require(false); return 0;
    }
    /**
     * Standard output is collected into a cleanable buffer under a fixed upper bound, and returned to the caller only
     * when both pipe EOF and real exit hold; read errors, exceeding the limit, or deadline expiry trigger protected
     * child cleanup, and receiving partial V1 text must not be treated as a complete deterministic result.
     */
    void collect(Clock::time_point deadline) {
        bool eof = false;
        while (!eof && Clock::now() < deadline) {
            evidence.drain();
            pollfd watched {output, POLLIN, 0};
            const int ready = poll(&watched, 1, 25);
            if (ready < 0 && errno == EINTR) continue;
            require(ready >= 0);
            if (!ready) continue;
            Secret chunk(512);
            ssize_t count = read(output, chunk.bytes.data(), chunk.bytes.size());
            if (count < 0 && errno == EINTR) continue;
            require(count >= 0 && response.bytes.size() + static_cast<size_t>(count) <= 512);
            if (!count) eof = true;
            else response.bytes.insert(response.bytes.end(), chunk.bytes.begin(), chunk.bytes.begin() + count);
        }
        reap(!eof);
        evidence.drain();
        require(eof && exited);
    }
    /**
     * Response equality compares the full length first and then all bytes, and the caller passes only fixed status text
     * or the expected key encoding kept in memory; here only a boolean result is returned, not a diff object containing
     * actual material, so an assertion failure does not print secret content to the test log.
     */
    bool equals(const char *value) const {
        return response.bytes.size() == strlen(value) && memcmp(response.bytes.data(), value,
            response.bytes.size()) == 0;
    }
};

/**
 * The storage-free self-test creates only anonymous local sockets and calls the actual shared writer and controller
 * reader, and bounded bad packets and backpressure verification trigger no Security API; only after all assertions pass
 * is a fixed success marker written, and the build driver must also check the real exit and exact output.
 */
int readEvidenceSelftest() {
    try {
        const auto config = [](int fd, bool denied = false) {
            return @{@"mode": @"store", @"inspection": @(!denied), @"observeReadDenial": @(denied),
                @"readEvidenceFd": @(fd)};
        };
        const auto check = [](bool value) { if (!value) throw std::runtime_error("READ_EVIDENCE_SELFTEST_FAILED"); };
        {
            ReadAdmission admission;
            check(!admission.take(false, false) && !admission.take(true, true));
            check(admission.take(true, false) && !admission.take(true, false));
            check(admission.take(false, true) && !admission.take(false, true));
        }
        {
            ReadChannel channel; channel.prepare(false);
            const int writer = fcntl(channel.childWriter(), F_DUPFD_CLOEXEC, 5);
            check(writer >= 5); channel.closeWriter();
            test::ReadEvidence observation(config(writer));
            observation.status(test::ReadPhase::READ, 0);
            observation.predicate(test::ReadPhase::ARRAY, true);
            observation.predicate(test::ReadPhase::UNIQUE, true);
            observation.predicate(test::ReadPhase::DATA32, true);
            observation.predicate(test::ReadPhase::ENCODING, true);
            observation.step(test::ReadPhase::DONE);
            errno = EDOM; observation.emit(); check(errno == EDOM);
            NSDictionary *record = channel.finish();
            check([record[@"transport"] isEqual:@"AVAILABLE"] && [record[@"helper"][@"encoding"] isEqual:@YES]);
            check(channel.finish() == nil);
        }
        {
            ReadChannel channel; channel.prepare(true);
            const int writer = fcntl(channel.childWriter(), F_DUPFD_CLOEXEC, 5);
            check(writer >= 5); channel.closeWriter();
            test::ReadEvidence observation(config(writer, true));
            observation.status(test::ReadPhase::BEFORE, 0);
            observation.status(test::ReadPhase::READ, -25293);
            observation.status(test::ReadPhase::AFTER, 0);
            observation.unlocked(true, true); observation.emit();
            NSDictionary *record = channel.finish();
            check([record[@"transport"] isEqual:@"AVAILABLE"] && [record[@"helper"][@"readStatus"] isEqual:@(-25293)]);
        }
        /**
         * Each independent observer restarts from the query phase, covering metadata errors, shape rejection, real read
         * slots, and complete terminal states respectively; these synthetic states only verify provenance separation of
         * the actual writer and decoder, and do not call Security or claim that local system authorization succeeded.
         */
        for (bool denied : {false, true}) for (int variant = 0; variant < 7; ++variant) {
            ReadChannel channel; channel.prepare(denied);
            const int writer = fcntl(channel.childWriter(), F_DUPFD_CLOEXEC, 5);
            check(writer >= 5); channel.closeWriter();
            test::ReadEvidence observation(config(writer, denied));
            observation.step(test::ReadPhase::LOOKUP);
            if (variant > 0) observation.status(test::ReadPhase::LOOKUP, variant == 1 ? -25293 : 0);
            if (variant > 1) observation.predicate(test::ReadPhase::ARRAY, variant != 2);
            if (variant > 2) observation.predicate(test::ReadPhase::UNIQUE, variant != 3);
            if (variant > 3) {
                if (denied) observation.status(test::ReadPhase::BEFORE, 0);
                observation.status(test::ReadPhase::READ, variant == 4 ? -50 : denied ? -25293 : 0);
                if (variant > 4) {
                    if (denied) {
                        observation.status(test::ReadPhase::AFTER, 0);
                        observation.unlocked(true, true);
                    } else {
                        observation.predicate(test::ReadPhase::DATA32, variant != 5);
                        if (variant == 6) {
                            observation.predicate(test::ReadPhase::ENCODING, true);
                            observation.step(test::ReadPhase::DONE);
                        }
                    }
                }
            }
            observation.emit();
            NSDictionary *record = channel.finish();
            NSDictionary *facts = record[@"helper"];
            check([record[@"transport"] isEqual:@"AVAILABLE"]);
            check(variant == 0 ? !facts[@"lookupStatus"] : [facts[@"lookupStatus"] isEqual:@(variant == 1 ? -25293 :
                0)]);
            if (variant < 4) check(!facts[@"readStatus"] && !facts[@"beforeStatus"] && !facts[@"unlockedBefore"]);
            else check([facts[@"readStatus"] isEqual:@(variant == 4 ? -50 : denied ? -25293 : 0)]);
            if (variant == 6) check([facts[@"unique"] isEqual:@YES] &&
                [facts[denied ? @"unlockedAfter" : @"encoding"] isEqual:@YES]);
        }
        for (bool denied : {false, true}) for (NSDictionary *invalid in @[
            @{@"phase": @"lookup", @"lookupStatus": @(-25293), @"readStatus": @(-25293)},
            @{@"phase": @"array", @"lookupStatus": @(-50), @"array": @NO},
            @{@"phase": @"unique", @"lookupStatus": @0, @"array": @NO, @"unique": @YES},
            @{@"phase": @"read", @"lookupStatus": @0, @"array": @YES, @"unique": @NO, @"readStatus": @(-25293)},
            @{@"phase": @"lookup", @"lookupStatus": @YES},
            @{@"phase": @"lookup", @"lookupStatus": @"0"},
            @{@"phase": @"lookup", @"lookupStatus": @0, @"key": @"SECRET_CANARY"}
        ]) {
            ReadChannel channel; channel.prepare(denied);
            NSMutableDictionary *record = [invalid mutableCopy];
            record[@"source"] = @"TEST_HELPER"; record[@"read"] = denied ? @"denial" : @"inspection";
            NSData *json = [NSJSONSerialization dataWithJSONObject:record options:0 error:nullptr];
            check(json && json.length < 512);
            NSMutableData *line = [json mutableCopy]; [line appendBytes:"\n" length:1];
            test::writeReadPacket(channel.childWriter(), line.bytes, line.length); channel.closeWriter();
            NSDictionary *result = channel.finish();
            check([result[@"transport"] isEqual:@"REJECTED"] && !result[@"helper"]);
        }
        const char *valid = "{\"read\":\"inspection\",\"source\":\"TEST_HELPER\",\"phase\":\"entry\"}\n";
        for (int variant = 0; variant < 8; ++variant) {
            ReadChannel channel; channel.prepare(false); check(channel.childWriter() >= 5);
            if (variant == 0) test::writeReadPacket(channel.childWriter(), "{}\n", 3);
            if (variant == 1) {
                const std::string extra = std::string(valid) + valid;
                test::writeReadPacket(channel.childWriter(), extra.data(), extra.size());
            }
            if (variant == 2) {
                const std::string overlong(512, 'x');
                test::writeReadPacket(channel.childWriter(), overlong.data(), overlong.size());
                test::writeReadPacket(channel.childWriter(), "\n", 1);
            }
            if (variant == 3) test::writeReadPacket(channel.childWriter(), "{", 1);
            if (variant == 5) test::writeReadPacket(channel.childWriter(), valid, strlen(valid));
            if (variant == 6) {
                const char *extra = "{\"read\":\"inspection\",\"source\":\"TEST_HELPER\","
                    "\"phase\":\"entry\",\"key\":\"SECRET_CANARY\"}\n";
                test::writeReadPacket(channel.childWriter(), extra, strlen(extra));
            }
            if (variant == 7) {
                const std::string extra = std::string(valid) + " \n";
                test::writeReadPacket(channel.childWriter(), extra.data(), extra.size());
            }
            if (variant != 5) channel.closeWriter();
            errno = ERANGE;
            NSDictionary *record = channel.finish(); check(errno == ERANGE);
            NSString *expected = variant == 4 ? @"MISSING" : (variant == 3 ||
                variant == 5) ? @"INCOMPLETE" : @"REJECTED";
            check([record[@"transport"] isEqual:expected] && !record[@"helper"]);
        }
        {
            Pair sockets(true);
            const int writer = fcntl(sockets.fd[1], F_DUPFD_CLOEXEC, 5);
            check(writer >= 5 && fcntl(writer, F_SETFL, O_NONBLOCK) == 0);
            close(sockets.take(0)); close(sockets.take(1));
            test::ReadEvidence observation(config(writer));
            const bool original = false; errno = EDOM; observation.emit();
            check(!original && errno == EDOM);
            const int sentinel = 7;
            bool caught = false;
            try {
                test::ReadEvidence missing(config(-1));
                throw &sentinel;
            } catch (const int *identity) { caught = identity == &sentinel; }
            check(caught);
        }
        {
            ReadChannel channel; channel.prepare(false);
            const int writer = fcntl(channel.childWriter(), F_DUPFD_CLOEXEC, 5);
            check(writer >= 5);
            const unsigned char filler[512] {};
            bool full = false;
            for (int attempt = 0; attempt < 4096; ++attempt) {
                if (::send(writer, filler, sizeof(filler), MSG_DONTWAIT) < 0) { full = errno == EAGAIN ||
                    errno == EWOULDBLOCK; break; }
            }
            check(full); channel.closeWriter();
            test::ReadEvidence observation(config(writer));
            const bool original = true; errno = ERANGE; observation.emit();
            check(original && errno == ERANGE);
            check([channel.finish()[@"transport"] isEqual:@"REJECTED"]);
        }
        {
            std::set<pid_t> owners;
            Child child(owners);
            check(child.code() == -1 && [child.replyClass() isEqual:@"EMPTY"]);
            child.exited = true; child.status = 2 << 8; check(child.code() == 2);
            child.status = 0; check(child.code() == 0);
            child.status = SIGKILL; check(child.code() == -1);
            const auto response = [&](const std::string &text) { child.response.bytes.assign(text.begin(), text.end());
                };
            response("V1 failed\n"); check([child.replyClass() isEqual:@"KNOWN_V1_STATUS"]);
            response("V1 ok " + std::string(43, 'A') + "\n"); check([child.replyClass() isEqual:@"OK_FRAME_SHAPE"]);
            response("V1 invalid\n"); check([child.replyClass() isEqual:@"OTHER"]);
        }
        const char marker[] = "DARWIN_READ_EVIDENCE_SELFTEST_PASSED\n";
        return write(1, marker, sizeof(marker) - 1) == sizeof(marker) - 1 ? 0 : 2;
    } catch (...) { return 2; }
}

/**
 * The semantic snapshot separately saves the non-secret attributes returned by the system and the complete publicly
 * exported ACL representation, removing temporary references in attributes to avoid mistaking object addresses for
 * changes; both parts are compared only in controller memory, and raw principals, paths, and attributes are not written
 * to test output.
 */
struct ItemSnapshot {
    NSDictionary *attributes = nil;
    Bytes policy;
};

/**
 * The storage lifecycle belongs only to one confirmed test session, and the controller generates a binary password from
 * the system random source and always keeps it in memory; cleanup must first confirm all actual child processes have
 * exited, and when it cannot confirm, it retains the files and failure facts without restoring or faking the user's
 * original preferences.
 */
struct Fixture {
    Owned<SecKeychainRef> store;
    Secret password {32};
    std::string directory, path, helper;
    NSDictionary *facts = nil;
    std::set<pid_t> children;
    Bytes baseline;
    ItemSnapshot baselineState;
    Secret baselineValue;
    NSString *baselineAccount = nil;
    bool controllerReader = false;
    ReadAdmission readAdmission;
    bool removeObserved = false;
    bool created = false;

    /**
     * Actual creation must occur after session declaration verification and fixed helper path resolution, the password
     * comes from the system random source and is stored only in the current object; the path is generated by mkdtemp,
     * the actual path returned by creation and file ownership must match again, and any preference side effects belong
     * only to the authorized account.
     */
    void create(NSDictionary *attestation) {
        { DiagnosticGate gate(DiagnosticStage::CREATE_STATE);
            gate.store(created, store.value != nullptr); require(!created && directory.empty()); gate.pass(); }
        facts = sessionFacts();
        attest(attestation, facts);
        helper = helperPath();
        { DiagnosticGate gate(DiagnosticStage::RANDOM);
            require(gate.status(SecRandomCopyBytes(kSecRandomDefault, password.bytes.size(),
                password.bytes.data())) == errSecSuccess); gate.pass(); }
        char pattern[] = "/private/tmp/veriq-d1-XXXXXX";
        { DiagnosticGate gate(DiagnosticStage::DIRECTORY); require(gate.posix(mkdtemp(pattern))); gate.pass(); }
        directory = pattern;
        path = directory + "/owned.keychain-db";
        const uid_t expectedOwner = getuid();
        test::PrivateKeychainMode privateMode(directory, expectedOwner);
        /**
         * Guard phases are called only inside the native creation path, and the failure number comes from the actual
         * system call captured by the guard rather than a residual errno; exceptions continue to the original rejection
         * and cleanup flow, and the observer neither retries nor changes the ownership of the created flag.
         */
        const auto guarded = [&](DiagnosticStage stage, auto operation) {
            DiagnosticGate gate(stage);
            try { operation(); }
            catch (const test::PrivateModeFailure &failure) { gate.privateModeError(failure.error); throw; }
            gate.pass();
        };
        guarded(DiagnosticStage::DIRECTORY_BIND, [&] { privateMode.bindDirectory(); });
        { DiagnosticGate gate(DiagnosticStage::KEYCHAIN_CREATE);
            const OSStatus error = gate.status(SecKeychainCreate(path.c_str(),
                static_cast<UInt32>(password.bytes.size()), password.bytes.data(), false, nullptr, &store.value));
            created = store.value != nullptr;
            gate.store(created, store.value != nullptr);
            require(error == errSecSuccess && created); gate.pass(); }
        char actual[PATH_MAX]; UInt32 length = sizeof(actual);
        { DiagnosticGate gate(DiagnosticStage::KEYCHAIN_PATH);
            require(gate.status(SecKeychainGetPath(store.value, &length, actual)) == errSecSuccess &&
                std::string(actual, length) == path); gate.pass(); }
        guarded(DiagnosticStage::KEYCHAIN_BIND, [&] { privateMode.bindFile(); });
        guarded(DiagnosticStage::KEYCHAIN_MODE, [&] { privateMode.establishMode(); });
        guarded(DiagnosticStage::KEYCHAIN_IDENTITY, [&] { privateMode.verifyIdentity(); });
        struct stat info {};
        { DiagnosticGate gate(DiagnosticStage::KEYCHAIN_STAT);
            require(gate.posix(lstat(path.c_str(), &info)) == 0 && gate.regularFile(S_ISREG(info.st_mode)) &&
                gate.ownerMatches(info.st_uid == getuid()) && gate.privateMode(!(info.st_mode & 0077))); gate.pass(); }
        /**
         * The original attribute phase only proves its own short-circuit chain passed, and a subsequent explicit close
         * failure still rejects the entire creation request and does not start the helper; close errors are not mixed
         * into the three fully evaluated attribute facts, and exception destruction continues to preserve the first
         * error without closing again.
         */
        privateMode.close();
    }
    /**
     * Cleanup first requires the tracking set to be empty, then deletes only the test keychain and random directory
     * that this object successfully created and still holds references to; failure at any step prevents a successful
     * receipt, the password and baseline secret are overwritten on the normal path, and other users' storage or search
     * list state is not restored.
     */
    void cleanup() {
        require(children.empty());
        if (created) {
            DiagnosticGate gate(DiagnosticStage::CLEANUP_DELETE);
            gate.store(created, store.value != nullptr);
            require(gate.status(SecKeychainDelete(store.value)) == errSecSuccess);
            created = false;
            gate.store(created, store.value != nullptr); gate.pass();
        }
        if (!directory.empty()) {
            DiagnosticGate gate(DiagnosticStage::CLEANUP_DIRECTORY);
            require(gate.posix(rmdir(directory.c_str())) == 0);
            directory.clear(); gate.pass();
        }
        wipe(password.bytes.data(), password.bytes.size());
        wipe(baselineValue.bytes.data(), baselineValue.bytes.size());
    }

    /**
     * The controller only starts the fixed child program and holds its stdin until actual completion, extra
     * configuration and the barrier use independent inherited endpoints and do not enter arguments or environment; all
     * handles are closed by ownership objects on the exception path, and a real child that has not exited still blocks
     * deletion of storage it may be using.
     */
    std::unique_ptr<Child> start(NSDictionary *request, bool barrier = false, bool inspection = false,
        bool observeReadDenial = false) {
        require(created && [request[@"frame"] isKindOfClass:[NSString class]]);
        require(!(observeReadDenial && (barrier || inspection)));
        NSData *frame = [request[@"frame"] dataUsingEncoding:NSASCIIStringEncoding];
        require(frame && frame.length < 512);
        NSMutableDictionary *configuration = [@{ @"mode": @"store", @"disposable": @YES, @"uid": facts[@"uid"],
            @"session": facts[@"session"], @"parent": @(getpid()),
                @"path": [NSString stringWithUTF8String:path.c_str()],
            @"fault": request[@"fault"] ?: @"", @"barrier": @(barrier), @"inspection": @(inspection),
            @"observeReadDenial": @(observeReadDenial) } mutableCopy];
        Pair input, output, configurationPipe, barrierPipe(true);
        auto child = std::make_unique<Child>(children);
        if (readAdmission.take(inspection, observeReadDenial)) {
            child->evidence.prepare(observeReadDenial);
            if (child->evidence.childWriter() >= 5) {
                const int saved = errno;
                @try { configuration[@"readEvidenceFd"] = @(child->evidence.childWriter()); } @catch (...) {}
                errno = saved;
            }
        }
        NSData *capability = [NSJSONSerialization dataWithJSONObject:configuration options:0 error:nullptr];
        require(capability && capability.length < 4096);
        child->pid = fork();
        require(child->pid >= 0);
        if (child->pid == 0) {
            if (dup2(input.fd[0], 0) < 0 || dup2(output.fd[1], 1) < 0 ||
                dup2(configurationPipe.fd[0], 3) < 0 || dup2(barrierPipe.fd[1], 4) < 0) _exit(2);
            const int null = open("/dev/null", O_WRONLY);
            if (null < 0 || dup2(null, 2) < 0) _exit(2);
            const int diagnostic = child->evidence.childWriter();
            if (diagnostic >= 5 && fcntl(diagnostic, F_SETFD, 0) < 0) close(diagnostic);
            for (int fd = 5; fd < getdtablesize(); ++fd) if (fd != diagnostic) close(fd);
            char pathEnvironment[] = "PATH=/usr/bin:/bin";
            char *environment[] = {pathEnvironment, nullptr};
            char *arguments[] = {const_cast<char *>(helper.c_str()), nullptr};
            execve(helper.c_str(), arguments, environment);
            _exit(2);
        }
        child->evidence.closeWriter();
        children.insert(child->pid);
        child->input = input.take(1);
        child->output = output.take(0);
        child->control = barrierPipe.take(0);
        require(write(configurationPipe.fd[1], capability.bytes, capability.length) ==
            static_cast<ssize_t>(capability.length));
        require(write(configurationPipe.fd[1], "\n", 1) == 1);
        require(write(child->input, frame.bytes, frame.length) == static_cast<ssize_t>(frame.length));
        return child;
    }

    /**
     * A normal dedicated storage call delivers only a bounded V1 response and verified exit facts, and an abnormal exit
     * caused by a test fault retains the original uncertainty; the controller does not infer a failed rollback for a
     * modification the child did not return, and does not automatically resend the same add or delete operation.
     */
    NSDictionary *run(NSDictionary *request) {
        auto child = start(request);
        child->collect(Clock::now() + std::chrono::milliseconds(3800));
        NSString *response = [[NSString alloc] initWithBytes:child->response.bytes.data()
            length:child->response.bytes.size() encoding:NSASCIIStringEncoding];
        require(response);
        return @{ @"ok": @YES, @"exitConfirmed": @YES, @"code": @(child->code()), @"response": response };
    }

    /**
     * Two real requests must separately observe the absence and wait before adding, and the controller releases the
     * barrier simultaneously only after collecting both confirmations; it then accepts only one real addition and one
     * duplicate result, and reads back by the exact key of the winning request, so a race between different keys also
     * cannot silently overwrite.
     */
    NSDictionary *race(NSDictionary *request) {
        account(request);
        NSArray *keys = request[@"keys"];
        require([keys isKindOfClass:[NSArray class]] && keys.count == 2);
        for (id key : keys) require([key isKindOfClass:[NSString class]] && [key length] == 43);
        const auto frame = [&](NSString *key) {
            return [NSString stringWithFormat:@"V1 set %@ %@ %@\n", request[@"profile"], request[@"version"], key];
        };
        const auto deadline = Clock::now() + std::chrono::milliseconds(3700);
        auto first = start(@{@"frame": frame(keys[0])}, true);
        auto second = start(@{@"frame": frame(keys[1])}, true);
        first->event('R', deadline);
        second->event('R', deadline);
        require(write(first->control, "G", 1) == 1 && write(second->control, "G", 1) == 1);
        const char one = first->outcome(deadline), two = second->outcome(deadline);
        require((one == 'A' && two == 'D') || (one == 'D' && two == 'A'));
        first->collect(deadline); second->collect(deadline);
        const bool same = [keys[0] isEqual:keys[1]];
        Child &winner = one == 'A' ? *first : *second;
        Child &loser = one == 'D' ? *first : *second;
        const bool outcomes = winner.code() == 0 && winner.equals("V1 ok\n") && loser.code() == 0 &&
            loser.equals(same ? "V1 ok\n" : "V1 failed\n");
        auto readback = start(@{@"frame": [NSString stringWithFormat:@"V1 get %@ %@\n", request[@"profile"],
            request[@"version"]]});
        readback->collect(deadline);
        NSString *expected = [NSString stringWithFormat:@"V1 ok %@\n", one == 'A' ? keys[0] : keys[1]];
        const bool matches = readback->code() == 0 && readback->equals(expected.UTF8String);
        return @{@"ok": @YES, @"absent": @2, @"added": @1, @"duplicate": @1, @"exited": @2,
            @"outcomes": @(outcomes), @"readback": @(matches)};
    }

    /**
     * The persistent item snapshot first limits to the current test store, fixed service, and exact account, then
     * requires a unique attribute and reference result; the public access policy is recorded through an independent
     * export rather than reusing the production pass judgment, so a subsequent rejection check cannot rely on the same
     * erroneous verifier to prove itself unchanged.
     */
    ItemSnapshot snapshot(NSDictionary *request, DiagnosticGate *gate = nullptr) {
        DiagnosticGate::step(gate, NativeSubstage::SNAPSHOT_MATCH);
        NSDictionary *query = @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService: @"VeriQ/RuntimeVault/v1", (__bridge id)kSecAttrAccount: account(request),
            (__bridge id)kSecMatchSearchList: @[(__bridge id)store.value],
            (__bridge id)kSecReturnRef: @YES, (__bridge id)kSecReturnAttributes: @YES,
            (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitAll};
        Owned<CFTypeRef> result;
        require(DiagnosticGate::status(gate, SecItemCopyMatching((__bridge CFDictionaryRef)query,
            &result.value)) == errSecSuccess);
        DiagnosticGate::step(gate, NativeSubstage::SNAPSHOT_SHAPE);
        require(DiagnosticGate::predicate(gate, result.value && CFGetTypeID(result.value) == CFArrayGetTypeID() &&
            CFArrayGetCount(static_cast<CFArrayRef>(result.value)) == 1));
        CFTypeRef raw = CFArrayGetValueAtIndex(static_cast<CFArrayRef>(result.value), 0);
        require(DiagnosticGate::predicate(gate, raw && CFGetTypeID(raw) == CFDictionaryGetTypeID()));
        DiagnosticGate::step(gate, NativeSubstage::SNAPSHOT_ITEM);
        CFTypeRef item = CFDictionaryGetValue(static_cast<CFDictionaryRef>(raw), kSecValueRef);
        require(DiagnosticGate::predicate(gate, item && CFGetTypeID(item) == SecKeychainItemGetTypeID()));
        Owned<SecAccessRef> access;
        DiagnosticGate::step(gate, NativeSubstage::SNAPSHOT_ACCESS);
        require(DiagnosticGate::status(gate, SecKeychainItemCopyAccess(static_cast<SecKeychainItemRef>(const_cast<void
            *>(item)), &access.value)) == errSecSuccess);
        DiagnosticGate::step(gate, NativeSubstage::SNAPSHOT_EXPORT);
        NSMutableDictionary *attributes = [(__bridge NSDictionary *)raw mutableCopy];
        [attributes removeObjectForKey:(__bridge id)kSecValueRef];
        ItemSnapshot value;
        value.attributes = [attributes copy]; value.policy = accessSnapshot(access.value);
        return value;
    }

    /**
     * Independent readback of secret material is performed by the fixture principal actually allowed by the ACL,
     * ordinary negative cases use the same test helper's read-only check, while the rejection-helper negative case uses
     * the controller; any system read error directly fails the proof, and seeing only that the ciphertext file is
     * unchanged cannot be treated as the value having been verified.
     */
    void inspect(NSDictionary *request, Secret &value, DiagnosticGate *gate = nullptr) {
        if (controllerReader) {
            DiagnosticGate::step(gate, NativeSubstage::READ);
            NSDictionary *query = @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
                (__bridge id)kSecAttrService: @"VeriQ/RuntimeVault/v1", (__bridge id)kSecAttrAccount: account(request),
                (__bridge id)kSecMatchSearchList: @[(__bridge id)store.value], (__bridge id)kSecReturnData: @YES};
            Owned<CFTypeRef> result;
            require(DiagnosticGate::status(gate, SecItemCopyMatching((__bridge CFDictionaryRef)query,
                &result.value)) == errSecSuccess);
            DiagnosticGate::step(gate, NativeSubstage::READ_TYPE);
            require(DiagnosticGate::predicate(gate, result.value && CFGetTypeID(result.value) == CFDataGetTypeID() &&
                CFDataGetLength(static_cast<CFDataRef>(result.value)) == 32));
            value.bytes.resize(32);
            memcpy(value.bytes.data(), CFDataGetBytePtr(static_cast<CFDataRef>(result.value)), 32);
        } else {
            DiagnosticGate::step(gate, NativeSubstage::HELPER_START);
            auto child = start(@{@"frame": [NSString stringWithFormat:@"V1 get %@ %@\n", request[@"profile"],
                request[@"version"]]}, false, true);
            DiagnosticGate::step(gate, NativeSubstage::HELPER_COLLECT);
            child->collect(Clock::now() + std::chrono::milliseconds(3500));
            DiagnosticGate::step(gate, NativeSubstage::HELPER_FRAME);
            DiagnosticGate::reply(gate, child->code(), child->replyClass());
            require(DiagnosticGate::predicate(gate, child->code() == 0 && child->response.bytes.size() == 50 &&
                memcmp(child->response.bytes.data(), "V1 ok ", 6) == 0 && child->response.bytes.back() == '\n'));
            DiagnosticGate::step(gate, NativeSubstage::HELPER_DECODE);
            NSString *encoded = [[NSString alloc] initWithBytes:child->response.bytes.data() +
                6 length:43 encoding:NSASCIIStringEncoding];
            encoded = [[[encoded stringByReplacingOccurrencesOfString:@"-" withString:@"+"]
                stringByReplacingOccurrencesOfString:@"_" withString:@"/"] stringByAppendingString:@"="];
            NSData *decoded = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
            require(DiagnosticGate::predicate(gate, decoded.length == 32));
            value.bytes.resize(32); memcpy(value.bytes.data(), decoded.bytes, 32);
        }
    }

    /**
     * The proof before and after rejection simultaneously compares the real decrypted bytes, the complete public ACL
     * representation, and non-secret attributes, with the primary ciphertext file comparison only as an additional
     * fact; the test holds the initial account binding and refuses to replace the scope, so reading another unchanged
     * item cannot be used to mask modification of the target.
     */
    NSDictionary *unchanged(NSDictionary *request, DiagnosticGate *gate = nullptr) {
        DiagnosticGate::step(gate, NativeSubstage::UNCHANGED_GUARD);
        require(DiagnosticGate::predicate(gate, created && baselineAccount &&
            [baselineAccount isEqual:account(request)]));
        Secret current;
        inspect(request, current, gate);
        const ItemSnapshot state = snapshot(request, gate);
        return @{@"ok": @YES, @"valueUnchanged": @(current.bytes == baselineValue.bytes),
            @"aclUnchanged": @(state.policy == baselineState.policy),
            @"attributesUnchanged": @([state.attributes isEqualToDictionary:baselineState.attributes]),
            @"primaryCiphertextUnchanged": @(baseline == ciphertext(path, gate))};
    }

    /**
     * System denial observation is used only for an existing baseline item that the controller can read but the helper
     * is denied; the actual unlock state of the controller-held store is queried independently before and after
     * startup; the private end must prove an actual read call and unlocking before and after, then verify normal exit
     * and that the original value, public ACL, and attributes are all unchanged.
     */
    NSDictionary *readDenial(NSDictionary *request) {
        DiagnosticGate observation(NativeOperation::READ_DENIAL);
        DiagnosticGate *gate = &observation;
        require(DiagnosticGate::predicate(gate, created && controllerReader && baselineAccount &&
            [baselineAccount isEqual:account(request)]));
        SecKeychainStatus before = 0, after = 0;
        DiagnosticGate::step(gate, NativeSubstage::STATUS_BEFORE);
        require(DiagnosticGate::status(gate, SecKeychainGetStatus(store.value, &before)) == errSecSuccess &&
            (before & kSecUnlockStateStatus));
        DiagnosticGate::step(gate, NativeSubstage::HELPER_START);
        auto child = start(@{@"frame": [NSString stringWithFormat:@"V1 get %@ %@\n", request[@"profile"],
            request[@"version"]]}, false, false, true);
        const auto deadline = Clock::now() + std::chrono::milliseconds(3500);
        DiagnosticGate::step(gate, NativeSubstage::EVENT_BEFORE);
        child->event('U', deadline, gate);
        DiagnosticGate::step(gate, NativeSubstage::EVENT_DENIED);
        child->event('D', deadline, gate);
        DiagnosticGate::step(gate, NativeSubstage::EVENT_AFTER);
        child->event('U', deadline, gate);
        DiagnosticGate::step(gate, NativeSubstage::HELPER_COLLECT);
        child->collect(deadline);
        DiagnosticGate::step(gate, NativeSubstage::HELPER_FRAME);
        DiagnosticGate::reply(gate, child->code(), child->replyClass());
        require(DiagnosticGate::predicate(gate, child->code() == 0 && child->equals("V1 failed\n")));
        DiagnosticGate::step(gate, NativeSubstage::STATUS_AFTER);
        require(DiagnosticGate::status(gate, SecKeychainGetStatus(store.value, &after)) == errSecSuccess &&
            (after & kSecUnlockStateStatus));
        NSDictionary *proof = unchanged(request, gate);
        NSDictionary *result = @{@"ok": @YES, @"readAttempted": @YES, @"osDenied": @YES,
            @"helperUnlockedBefore": @YES, @"helperUnlockedAfter": @YES,
            @"controllerUnlockedBefore": @YES, @"controllerUnlockedAfter": @YES,
            @"exitConfirmed": @YES, @"classifiedFailed": @YES,
            @"valueUnchanged": proof[@"valueUnchanged"], @"aclUnchanged": proof[@"aclUnchanged"],
            @"attributesUnchanged": proof[@"attributesUnchanged"]};
        observation.pass();
        return result;
    }

    /**
     * Permission-denial negative cases use a real private keychain item, and after the template is created with the
     * test helper identity, the tested permission is added or replaced only in the fixture; production programs can
     * never call these modification entry points, and the post-rejection check compares the entire persistent
     * ciphertext file without repairing the rejected item.
     */
    void seed(NSDictionary *request) {
        DiagnosticGate observation(NativeOperation::SEED);
        DiagnosticGate *gate = &observation;
        require(DiagnosticGate::predicate(gate, created));
        DiagnosticGate::step(gate, NativeSubstage::ACCOUNT);
        NSString *name = account(request);
        DiagnosticGate::step(gate, NativeSubstage::KEY);
        NSData *key = [[NSData alloc] initWithBase64EncodedString:request[@"key"] options:0];
        require(DiagnosticGate::predicate(gate, key.length == 32));
        DiagnosticGate::step(gate, NativeSubstage::POLICY);
        NSString *policy = request[@"policy"];
        require(DiagnosticGate::predicate(gate, [@[@"broad", @"empty", @"any", @"second", @"owner", @"mixed",
            @"unknown", @"denied"] containsObject:policy]));
        Owned<SecTrustedApplicationRef> application;
        DiagnosticGate::step(gate, NativeSubstage::TRUSTED);
        require(DiagnosticGate::status(gate, SecTrustedApplicationCreateFromPath([policy isEqual:@"denied"] ? nullptr :
            helper.c_str(), &application.value)) == errSecSuccess);
        const void *value = application.value;
        DiagnosticGate::step(gate, NativeSubstage::ARRAY);
        Owned<CFArrayRef> applications(CFArrayCreate(nullptr, &value, 1, &kCFTypeArrayCallBacks));
        Owned<SecAccessRef> access;
        DiagnosticGate::step(gate, NativeSubstage::ACCESS);
        require(DiagnosticGate::status(gate, SecAccessCreate(CFSTR("VeriQ Runtime Vault v1"), applications.value,
            &access.value)) == errSecSuccess);
        if (![policy isEqual:@"denied"]) {
            Owned<SecACLRef> extra;
            Owned<SecTrustedApplicationRef> other;
            Owned<CFArrayRef> principals;
            if ([policy isEqual:@"second"]) {
                DiagnosticGate::step(gate, NativeSubstage::EXTRA_TRUSTED);
                require(DiagnosticGate::status(gate, SecTrustedApplicationCreateFromPath(nullptr,
                    &other.value)) == errSecSuccess);
                const void *principal = other.value;
                DiagnosticGate::step(gate, NativeSubstage::EXTRA_ARRAY);
                principals.value = CFArrayCreate(nullptr, &principal, 1, &kCFTypeArrayCallBacks);
                require(DiagnosticGate::predicate(gate, principals.value));
            }
            DiagnosticGate::step(gate, NativeSubstage::ACL);
            require(DiagnosticGate::status(gate, SecACLCreateWithSimpleContents(access.value, principals.value,
                CFSTR("VeriQ Runtime Vault v1"), 0, &extra.value)) == errSecSuccess);
            CFArrayRef rights = (__bridge CFArrayRef)@[(__bridge id)kSecACLAuthorizationDecrypt];
            if ([policy isEqual:@"empty"]) rights = (__bridge CFArrayRef)@[];
            if ([policy isEqual:@"any"]) rights = (__bridge CFArrayRef)@[(__bridge id)kSecACLAuthorizationAny];
            if ([policy isEqual:@"owner"]) rights = (__bridge CFArrayRef)@[(__bridge id)kSecACLAuthorizationChangeACL];
            if ([policy isEqual:@"mixed"]) rights = (__bridge CFArrayRef)@[(__bridge id)kSecACLAuthorizationDecrypt,
                (__bridge id)kSecACLAuthorizationKeychainItemRead];
            if ([policy isEqual:@"unknown"]) rights = (__bridge CFArrayRef)@[@"VERIQ_UNKNOWN_RIGHT"];
            DiagnosticGate::step(gate, NativeSubstage::AUTH);
            require(DiagnosticGate::status(gate, SecACLUpdateAuthorizations(extra.value, rights)) == errSecSuccess);
        }
        NSDictionary *query = @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService: @"VeriQ/RuntimeVault/v1", (__bridge id)kSecAttrAccount: name,
            (__bridge id)kSecUseKeychain: (__bridge id)store.value,
                (__bridge id)kSecAttrAccess: (__bridge id)access.value,
            (__bridge id)kSecValueData: key};
        DiagnosticGate::step(gate, NativeSubstage::ADD);
        require(DiagnosticGate::status(gate, SecItemAdd((__bridge CFDictionaryRef)query, nullptr)) == errSecSuccess);
        controllerReader = [policy isEqual:@"denied"];
        inspect(request, baselineValue, gate);
        DiagnosticGate::step(gate, NativeSubstage::VALUE);
        require(DiagnosticGate::predicate(gate, baselineValue.bytes.size() == key.length &&
            memcmp(baselineValue.bytes.data(), key.bytes, key.length) == 0));
        baselineState = snapshot(request, gate);
        baselineAccount = name;
        baseline = ciphertext(path, gate);
        observation.pass();
    }
    /**
     * The negative removal case first queries all attributes and references of the fixed service and exact account in
     * the owned store, and calls the legacy delete interface item by item only after complete validation; this fixture
     * path does not read secrets, does not rewrite permissions, and does not borrow production validation to admit
     * intentionally non-compliant test items.
     */
    void remove(NSDictionary *request) {
        DiagnosticGate observation(NativeOperation::REMOVE, !removeObserved);
        removeObserved = true;
        require(created);
        NSString *name = account(request);
        NSDictionary *query = @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService: @"VeriQ/RuntimeVault/v1", (__bridge id)kSecAttrAccount: name,
            (__bridge id)kSecMatchSearchList: @[(__bridge id)store.value],
            (__bridge id)kSecReturnAttributes: @YES, (__bridge id)kSecReturnRef: @YES,
            (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitAll};
        Owned<CFTypeRef> result;
        require(SecItemCopyMatching((__bridge CFDictionaryRef)query, &result.value) == errSecSuccess);
        require(result.value && CFGetTypeID(result.value) == CFArrayGetTypeID());
        CFArrayRef matches = static_cast<CFArrayRef>(result.value);
        const CFIndex count = CFArrayGetCount(matches);
        require(count > 0);
        /**
         * Metadata query failure and any member type or scope mismatch abort before the first deletion, and the first
         * few legitimate items cannot be treated as the whole batch being valid; the account is encoded by raw bytes
         * and compared exactly again, so system matching behavior cannot be used to widen the case or service boundary.
         */
        for (CFIndex index = 0; index < count; ++index) {
            CFTypeRef raw = CFArrayGetValueAtIndex(matches, index);
            require(raw && CFGetTypeID(raw) == CFDictionaryGetTypeID());
            CFDictionaryRef attributes = static_cast<CFDictionaryRef>(raw);
            CFTypeRef service = CFDictionaryGetValue(attributes, kSecAttrService);
            CFTypeRef selectedAccount = CFDictionaryGetValue(attributes, kSecAttrAccount);
            CFTypeRef item = CFDictionaryGetValue(attributes, kSecValueRef);
            require(service && CFGetTypeID(service) == CFStringGetTypeID() && CFEqual(service,
                CFSTR("VeriQ/RuntimeVault/v1")));
            require(selectedAccount && CFGetTypeID(selectedAccount) == CFStringGetTypeID() && CFEqual(selectedAccount,
                (__bridge CFStringRef)name));
            require(item && CFGetTypeID(item) == SecKeychainItemGetTypeID());
        }
        /**
         * The arrays and dictionaries owned by the query keep borrowed references throughout the deletion loop, and
         * before each call the old state is cleared and the actual return code is recorded; only if all deletions
         * succeed does it pass, and a later failure allows partial deletion but does not retry or pass off a previous
         * success as this call's missing result.
         */
        for (CFIndex index = 0; index < count; ++index) {
            CFDictionaryRef attributes = static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(matches, index));
            CFTypeRef item = CFDictionaryGetValue(attributes, kSecValueRef);
            DiagnosticGate::step(&observation, NativeSubstage::ITEM_DELETE);
            require(DiagnosticGate::status(&observation,
                SecKeychainItemDelete(static_cast<SecKeychainItemRef>(const_cast<void *>(item)))) == errSecSuccess);
        }
        observation.pass();
    }
};
}

/**
 * On normal EOF the controller only cleans up the test storage it created itself, and any permission, session, or
 * configuration failure exits with a fixed result; when the process is forcibly terminated it may retain encrypted
 * fixture files, and this situation must be handled as incomplete cleanup and must not claim to have revoked previous
 * system modifications.
 */
int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc == 2 && strcmp(argv[1], "--read-evidence-selftest") == 0) return readEvidenceSelftest();
        Fixture fixture;
        try {
            DiagnosticGate startup(DiagnosticStage::STARTUP);
            require(argc == 1);
            rlimit core {0, 0}; require(startup.posix(setrlimit(RLIMIT_CORE, &core)) == 0);
            const auto pipeSignal = signal(SIGPIPE, SIG_IGN);
            signal(SIGCHLD, SIG_DFL);
            DiagnosticGate::enableOutput(pipeSignal != SIG_ERR);
            startup.pass();
            DiagnosticGate noUIStage(DiagnosticStage::NO_UI);
            NoUI noUI;
            noUIStage.pass();
            bool initialEnvelope = true;
            for (;;) {
                @autoreleasepool {
                    DiagnosticGate envelope(DiagnosticStage::RECEIVE, initialEnvelope);
                    NSDictionary *request = receive();
                    if (!request) { envelope.pass(); break; }
                    NSString *operation = request[@"operation"];
                    require([operation isKindOfClass:[NSString class]]);
                    envelope.pass(); initialEnvelope = false;
                    if ([operation isEqual:@"session"]) { send(sessionFacts()); continue; }
                    bool createReply = false;
                    if ([operation isEqual:@"create"]) { fixture.create(request[@"attestation"]); createReply = true; }
                    else if ([operation isEqual:@"run"]) { send(fixture.run(request)); continue; }
                    else if ([operation isEqual:@"race"]) { send(fixture.race(request)); continue; }
                    else if ([operation isEqual:@"lock"]) require(fixture.created &&
                        SecKeychainLock(fixture.store.value) == errSecSuccess);
                    else if ([operation isEqual:@"unlock"]) require(fixture.created &&
                        SecKeychainUnlock(fixture.store.value, static_cast<UInt32>(fixture.password.bytes.size()),
                        fixture.password.bytes.data(), true) == errSecSuccess);
                    else if ([operation isEqual:@"seed"]) fixture.seed(request);
                    else if ([operation isEqual:@"remove"]) fixture.remove(request);
                    else if ([operation isEqual:@"unchanged"]) { send(fixture.unchanged(request)); continue; }
                    else if ([operation isEqual:@"read-denial"]) { send(fixture.readDenial(request)); continue; }
                    else if ([operation isEqual:@"cleanup"]) fixture.cleanup();
                    else require(false);
                    DiagnosticGate reply(DiagnosticStage::CREATE_REPLY, createReply);
                    send(@{@"ok": @YES});
                    reply.pass();
                }
            }
            fixture.cleanup();
            return 0;
        } catch (...) {
            try { send(@{@"ok": @NO}); } catch (...) {}
            try { NoUI noUI; fixture.cleanup(); } catch (...) {}
            return 2;
        }
    }
}
