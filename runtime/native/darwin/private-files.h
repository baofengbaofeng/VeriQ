/**
 * The Darwin private-file foundation provides only bounded directory and regular-file operations to the
 * fixed trusted host, and all member access is anchored to verified descriptors without re-resolving the
 * parent path; public POSIX flush failures always propagate, and readable content or an existing path is
 * never treated as durable commit success. Each owner exclusively owns close responsibility, and the raw
 * integer is lent to the CLI only for an explicit stdio mapping. Errors carry only a fixed phase, English
 * code, and errno, never a filename, path, or body. Test scheduling exists only in the standalone build
 * target, and the official addon reads no environment variable to enable faults.
 */
#pragma once
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/acl.h>
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <iterator>
#include <memory>
#include <set>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

/**
 * Production and fault targets must have different C++ symbols and ObjectWrap type identities, because
 * Darwin merges same-name weak inline definitions across dynamic modules; changing only the function body
 * inside a macro violates the one-definition rule and may make a test object silently call production
 * no-op observation points.
 * The independent namespace covers all core types and inline functions, not just the exported initializer
 * name. The official target always uses darwin, and only the test compile macro selects
 * darwin_private_tests. The Node-API surface stays identical, and binaries share no native object or
 * construction token.
 * The two actual load orders are verified separately by a fresh Node child process and cannot rely on this
 * process's accidental symbol choice.
 */
#ifdef VERIQ_DARWIN_PRIVATE_TESTS
#define VERIQ_DARWIN_NAMESPACE darwin_private_tests
#else
#define VERIQ_DARWIN_NAMESPACE darwin
#endif
namespace veriq::VERIQ_DARWIN_NAMESPACE {
constexpr size_t maximumBytes = 2 * 1024 * 1024;
constexpr size_t maximumCookieBytes = 64 * 1024 * 1024;
constexpr size_t maximumEntries = 8192;
constexpr unsigned retryLimit = 64;

/**
 * Stable errors preserve the phase and number of the real system failure, and only an explicit kernel
 * ENOENT may be treated by the upper layer as a missing member; commit uncertainty uses a separate code
 * overriding the absence classification, preventing a post-publication flush error from being swallowed
 * into the first-creation path. A custom boundary error uses errno zero, avoiding a forged system error
 * that did not occur.
 * what returns only the stable code, and no log accidentally contains a secret body or configuration
 * path.
 */
struct Failure : std::runtime_error {
    std::string phase;
    int number;
    Failure(std::string code, std::string at, int value = 0)
        : std::runtime_error(std::move(code)), phase(std::move(at)), number(value) {}
};
/**
 * Boundary-condition errors use an implementation-given fixed phase and keep errno zero, distinguishing
 * a deliberate rejection from kernel I/O failure; the caller cannot convert a mode error or size overrun
 * into ENOENT and then continue creating or deleting other members. Conditions derive from the currently
 * held object or bounded arguments, and no path is reopened.
 * Code uses a single fixed string, avoiding dynamic concatenation of names or bodies. The call stack is
 * converted uniformly by the Node-API outer layer, and no C++ exception leaks across the ABI.
 */
inline void require(bool condition, const char* phase) {
    if (!condition) throw Failure("DARWIN_PRIVATE_INVALID", phase);
}
/**
 * A system failure captures errno at the call-adjacent position with a fixed phase, and only a real
 * number of ENOENT returns the corresponding absence code; after commit the caller overrides it to
 * COMMIT_UNCONFIRMED, preventing a mistaken entry into the idempotent absence path. The explicit number
 * argument serves the number saved after close and does not read an errno later modified by a test
 * callback. EINVAL, EACCES, and unsupported fsync all preserve failure. Error descriptions, system paths,
 * and secret content are never attached to the exception.
 */
inline void systemFailure(const char* phase, int number = errno) {
    throw Failure(number == ENOENT ? "ENOENT" : "DARWIN_PRIVATE_IO", phase, number);
}

/**
 * The independent fault target injects bounded actions beside real system operations, and the official
 * build has no scheduling state or test export; short read/write operations still enter the same loop,
 * and an observation point lets tests create real changes on an opened inode rather than forging metadata
 * check results. Action zero means call the real system operation, action one means EINTR, action two
 * means a short operation, and action three means zero progress. Phase errors are thrown as Failure by
 * the test implementation, and production preprocessing leaves only a stateless zero-action function.
 */
#ifdef VERIQ_DARWIN_PRIVATE_TESTS
int testPoint(const char* phase, int fd);
#else
inline int testPoint(const char*, int = -1) { return 0; }
#endif

/**
 * A file descriptor belongs to a single native object from construction, and an explicit close first
 * revokes the internal integer and then calls close; even if close returns EINTR it is not retried,
 * because the descriptor may already be released and reused by another thread. Destruction only performs
 * final resource fallback and does not replace explicit close errors or commit confirmation. Copying is
 * forbidden, and moving only transfers ownership; there is no public construction interface for an
 * arbitrary caller integer.
 */
class Descriptor {
    int value_ = -1;
public:
    /**
     * A descriptor is owned by this class only after a successful return from a current public POSIX
     * operation, and the default negative one means no resource has been acquired; ownership cannot be
     * copied, and later File and Directory can only move an existing native owner rather than adopt an
     * integer supplied by JavaScript.
     * The default state lets a pre-construction failure exit naturally without closing an arbitrary number.
     * This internal constructor has no corresponding Node-API export.
     */
    explicit Descriptor(int value = -1) : value_(value) {}
    Descriptor(const Descriptor&) = delete;
    Descriptor& operator=(const Descriptor&) = delete;
    Descriptor(Descriptor&& other) noexcept : value_(other.take()) {}
    /**
     * Move assignment only replaces an already explicitly closed parent owner after opening a directory
     * level by level, and the source object immediately revokes its numeric state; destructor fallback
     * serves exceptional resource release and provides no close success or durable commit confirmation a
     * business layer may rely on. A normal call runs parent.close first, and when the target is empty this
     * does not call system close again. Self-move changes nothing, avoiding early release of a descriptor
     * still owned.
     */
    Descriptor& operator=(Descriptor&& other) noexcept {
        if (this != &other) {
            if (value_ >= 0) ::close(value_);
            value_ = other.take();
        }
        return *this;
    }
    /**
     * Destruction only releases, as a fallback, a descriptor still belonging to this object; it cannot
     * throw over the original failure and does not retry a number possibly already released. Every close
     * needed by the official success path is explicitly performed and checked, so destruction is never
     * used as commit-persistence evidence. An object whose close or take has run keeps negative one and
     * does not touch a later reused number. Garbage collection of a file object can only release
     * resources and cannot prove the owning CLI has ended.
     */
    ~Descriptor() { if (value_ >= 0) ::close(value_); }
    /**
     * Reading the raw integer is allowed only while the owner is still alive, and access after close
     * immediately returns a fixed error; this method neither copies nor transfers ownership, and only
     * File's bounded getter exposes a borrowed number to the trusted upper stdio mapping.
     * The directory integer always stays in the native layer and cannot be exported as generic filesystem
     * authorization.
     */
    int get() const { require(value_ >= 0, "descriptor.closed"); return value_; }
    /**
     * The transfer operation first sets itself to no-descriptor and then returns the old value, used to
     * move an owner or hand an independent cursor to fdopendir; there is no retry window and no reliance
     * on later destruction to revoke the original object's ownership of that number. After fdopendir
     * succeeds, only DIR closes the same descriptor it received.
     */
    int take() noexcept { return std::exchange(value_, -1); }
    /**
     * An explicit close first revokes its own descriptor state and then calls the kernel once, and a
     * necessary error propagates while the number is already invalid; the test observation happens after
     * the real close, ensuring neither an error path nor a repeated close closes a new file reused by
     * another call. close EINTR is also not retried, following the single-call constraint of descriptor
     * reuse risk. phase lets the call site distinguish ordinary close from required post-publication
     * close.
     */
    void close(const char* phase = "close") {
        const int value = take();
        if (value < 0) return;
        const int result = ::close(value);
        const int saved = errno;
        testPoint(phase, value);
        if (result != 0) systemFailure(phase, saved);
    }
};

/**
 * UTF8 validation works on actual filename bytes, rejecting overlong encodings, surrogate ranges,
 * out-of-range code points, and truncated sequences; directory enumeration does not replace a
 * non-strictly-decodable name with a new character and then locate another file. An ASCII zero byte is
 * separately rejected by the component constraint, and other legal UTF8 is not path-normalized.
 * The multi-byte lower bound prevents the same separator from bypassing the single-component rule via
 * non-standard encoding.
 */
inline bool utf8(const std::string& value) {
    for (size_t i = 0; i < value.size();) {
        const auto first = static_cast<uint8_t>(value[i++]);
        if (first < 0x80) continue;
        size_t count;
        uint32_t code;
        if (first >= 0xc2 && first <= 0xdf) { count = 1; code = first & 0x1f; }
        else if (first >= 0xe0 && first <= 0xef) { count = 2; code = first & 0x0f; }
        else if (first >= 0xf0 && first <= 0xf4) { count = 3; code = first & 7; }
        else return false;
        const size_t length = count;
        /**
         * The current first byte already determines the remaining length, so the whole sequence is
         * checked to lie within the bounded name before reading later bytes; every following byte must
         * carry the fixed prefix bits, otherwise it is rejected rather than letting malformed UTF8 become
         * another legal name. length saves the original sequence length, and later lower-bound decisions
         * cannot use the already decremented count. code uses unsigned thirty-two bit, so a four-byte
         * accumulation cannot overflow. Each round consumes at least one first byte, and an illegal
         * sequence returns failure immediately.
         */
        if (i + count > value.size()) return false;
        while (count--) {
            const auto next = static_cast<uint8_t>(value[i++]);
            if ((next & 0xc0) != 0x80) return false;
            code = (code << 6) | (next & 0x3f);
        }
        if ((length == 2 && code < 0x800) || (length == 3 && code < 0x10000) ||
            (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) return false;
    }
    return true;
}
/**
 * Single-component validation limits to two hundred fifty-five by actual UTF8 bytes, rejecting an empty
 * name, dot directory, both separator kinds, and embedded zero; the same rule also applies to kernel
 * names produced by enumeration, and an illegal member cannot be decoded-replaced or quietly filtered
 * after bypassing the check. A backslash may be an ordinary character on Darwin, but the cross-platform
 * purpose boundary still rejects it explicitly. Allowing a legal non-ASCII name does not equal business
 * purpose authorization; the official TS allowlist remains stricter. This calls no realpath or any string
 * path normalization.
 */
inline void component(const std::string& name) {
    require(!name.empty() && name.size() <= 255 && name != "." && name != ".." &&
        name.find_first_of(std::string("/\\\0", 3)) == std::string::npos && utf8(name), "name");
}

/**
 * System calls retry real EINTR only a bounded number of times and preserve the phase immediately for
 * other errors; a sustained interruption also fails with EINTR, preventing the synchronous host thread
 * from busy-waiting forever or treating an interruption as a completed flush. Every openat caller
 * explicitly passes NOFOLLOW and CLOEXEC, not relying on later path rechecking. mode applies only to
 * exclusive creation, and reading or an existing directory never repairs permissions.
 */
inline int openAt(int parent, const char* name, int flags, mode_t mode, const char* phase) {
    for (unsigned attempt = 0; attempt < retryLimit; attempt++) {
        const int fd = ::openat(parent, name, flags, mode);
        if (fd >= 0) return fd;
        if (errno != EINTR) systemFailure(phase);
    }
    systemFailure(phase, EINTR);
    return -1;
}
/**
 * Metadata queries always target the same opened descriptor, bounded retries handle only real EINTR, and
 * other kernel errors report immediately; reading, creation, and retirement all use that result to decide
 * the actual inode and cannot substitute a pre-check string path identity. The return value is zeroed
 * first, so a system failure does not treat uninitialized fields as a private object.
 * A sustained interruption reaching the fixed cap still returns EINTR failure and is never swallowed as
 * an empty file. The query has no write, permission repair, or delete side effect.
 */
inline struct stat metadata(int fd) {
    struct stat info{};
    for (unsigned attempt = 0; attempt < retryLimit; attempt++) {
        if (::fstat(fd, &info) == 0) return info;
        if (errno != EINTR) systemFailure("stat");
    }
    systemFailure("stat", EINTR);
    return info;
}
/**
 * Regular-file metadata authorization shares the type, real uid, exact six-hundred mode including special
 * bits, single link, and non-negative bounded size; the call entry must first fix its purpose quota. This
 * internal predicate reads no body, accepts no JavaScript number, and exports no file capability
 * independently. FIFO, directory, device, and symlink cannot be a regular log or vault member. The
 * single-link constraint prevents writing the same inode through another name outside the current
 * directory. A zero-byte file may exist, and Cookie's larger quota is passed only by the fixed-purpose
 * metadata path.
 */
inline void regularMetadata(const struct stat& info, size_t limit) {
    require(S_ISREG(info.st_mode) && info.st_uid == ::getuid() &&
        (info.st_mode & 07777) == 0600 && info.st_nlink == 1 && info.st_size >= 0 &&
        static_cast<uint64_t>(info.st_size) <= limit, "file.private");
}
/**
 * General file operations continue to require a positive value not exceeding the native two-megabyte hard
 * cap, then reuse the same regular private-file predicate; Cookie metadata's larger quota must not expand
 * the authorization scope or body allocation cap of read, configuration, vault, or general delete
 * interfaces.
 * The Cookie metadata call does not relax limit through this entry or read a larger file into memory.
 */
inline void regular(const struct stat& info, size_t limit) {
    require(limit >= 1 && limit <= maximumBytes, "read.limit");
    regularMetadata(info, limit);
}
/**
 * The ACL query wrapper calls only the public same-fd interface in production builds, and only the
 * standalone test target may choose missing attributes, a real empty ACL object, or a query error
 * representation; this behaviorally verifies that ENOENT belongs only to a missing ACL attribute and is
 * not mistaken by the business layer for a nonexistent file. acl_init(0) creates a real verifiable and
 * iterable empty ACL without forging iterator success rules. EACCES and an empty return without errno
 * must all preserve check failure. These representation choices are fully isolated by compile macros, and
 * production has no action branch or export. Tests always use a verified fixture member that really
 * exists and cannot pass through a missing file. A returned non-null ACL is still handled by the same
 * validation, bounded iteration, and release path below. A missing ACL attribute does not mean other
 * owners or wide Unix modes are allowed, and the ordinary metadata check precedes this query.
 * The public system query remains the default path for all unmatched test actions.
 */
inline acl_t queryAcl(int fd) {
#ifdef VERIQ_DARWIN_PRIVATE_TESTS
    const int action = testPoint("acl.get", fd);
    if (action == 5) { errno = ENOENT; return nullptr; }
    if (action == 6) return ::acl_init(0);
    if (action == 7) { errno = EACCES; return nullptr; }
    if (action == 8) { errno = 0; return nullptr; }
#else
    testPoint("acl.get", fd);
#endif
    return ::acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
}

/**
 * Darwin extended ACLs can grant access beyond the exact Unix private mode, so the final directory and
 * regular file must additionally verify ACL on the same fd; only absence, an empty list, or a complete
 * bounded all-DENY list is accepted, and any ALLOW, including inherited or inherit-only entries, is
 * rejected.
 * The query uses public acl_get_fd_np, does not reopen by path, resolve users/groups, or modify an
 * existing ACL. ENOENT on a verified fd means only that the FILESEC_ACL attribute is absent and is
 * consumed internally rather than becoming a missing credential file. Darwin's acl_get_entry returns zero
 * on success and negative one with EINVAL at the end, so the Linux one-and-zero rule cannot be copied.
 * acl_valid runs first, then at most ACL_MAX_ENTRIES entries are iterated, and unknown tag, query,
 * validation, and release errors all preserve failure. DENY can only tighten permissions; if it later
 * blocks a read/write, the real system failure is preserved and the ACL is not repaired or deleted.
 */
inline void verifyPrivateAcl(int fd) {
    errno = 0;
    acl_t acl = queryAcl(fd);
    /**
     * A missing ACL and a missing file are two different facts; the descriptor here is already held and
     * verified, so a null pointer accompanied by ENOENT is interpreted here only as a missing extended
     * ACL. Any other number keeps ACL check failure and cannot return undefined from a business read
     * interface. A valid empty ACL returns a non-null object, and the later iterator takes a separate
     * empty-list branch. This compatibility comes from the public implementation semantics of the Darwin
     * FILESEC_ACL attribute. An ACL query failure never leads to path stat or reopening the file. errno is
     * cleared before the call, and the error object does not carry a number left by an earlier system
     * operation. Test builds may inject an error at this query stage, while production has no
     * environment fault switch.
     */
    if (!acl) {
        if (errno == ENOENT) return;
        throw Failure("DARWIN_PRIVATE_ACL", "acl.get", errno);
    }
    struct Owner {
        /**
         * The ACL allocation object must be released with acl_free rather than standard free, and the
         * local owner ensures cleanup even when validation or iteration throws; the success branch
         * revokes value before explicit release, avoiding a second destruction release of the same memory
         * after release failure. ACL storage is only a metadata snapshot and contains no file body.
         * Failure cleanup does not modify the actual file's ACL or access mode. Explicit successful
         * release checks the return value and does not let destructor fallback impersonate success. The
         * local owner's lifetime is limited to one synchronous check. After release acl_entry_t is no
         * longer accessed, because entries borrow that ACL storage.
         */
        acl_t value;
        ~Owner() { if (value) ::acl_free(value); }
    } owner{acl};
    testPoint("acl.valid", fd);
    if (::acl_valid(acl) != 0) throw Failure("DARWIN_PRIVATE_ACL", "acl.valid", errno);
    for (size_t index = 0;; index++) {
        /**
         * Entry iteration follows Darwin's zero-means-success convention, and only negative one plus
         * EINVAL after acl_valid completes is treated as the end; having obtained the one hundred
         * twenty-ninth entry means the public hard cap was exceeded, and the truncated DENY subset is
         * rejected immediately rather than treated as the complete list.
         * FIRST and NEXT are chosen by the actual index and do not use Linux's boolean success
         * judgment. errno is cleared before each call, so a real success is not mistaken for list
         * termination by an old EINVAL. The first FIRST of an empty ACL returns the end, so no
         * uninitialized entry is read. The tag query happens on a successfully obtained and in-budget
         * entry. Principal UUID is not analyzed because any ALLOW is rejected under this policy.
         */
        acl_entry_t entry;
        testPoint("acl.entry", fd);
        errno = 0;
        const int result = ::acl_get_entry(acl, index == 0 ? ACL_FIRST_ENTRY : ACL_NEXT_ENTRY, &entry);
        if (result == -1 && errno == EINVAL) break;
        if (result != 0) throw Failure("DARWIN_PRIVATE_ACL", "acl.entry", errno);
        require(index < ACL_MAX_ENTRIES, "acl.limit");
        acl_tag_t tag;
        /**
         * A DENY entry can only tighten existing Unix permissions, so the normal system-inherited
         * deny-delete rule is allowed to remain; any ALLOW is rejected even if it points at the owner or
         * only serves descendant inheritance, preventing a newly created temporary secret member from
         * inheriting potential extra access. An unknown tag or tag-read failure cannot be skipped as an
         * unauthorized entry. This policy enumerates no users or groups and does not rely on a current
         * group-membership snapshot. Allowing DENY does not guarantee a later system call succeeds, and
         * a denied real operation still fails. There is no ACL rewrite, clear, or chmod repair path. The
         * same policy applies to directories, existing members, and newly created temporary and log
         * files.
         */
        testPoint("acl.tag", fd);
        if (::acl_get_tag_type(entry, &tag) != 0) throw Failure("DARWIN_PRIVATE_ACL", "acl.tag", errno);
        require(tag == ACL_EXTENDED_DENY, "acl.allow");
    }
    owner.value = nullptr;
    /**
     * Only after all entries finish checking is explicit acl_free performed and its return value checked,
     * and test injection also happens after the real release; a release error keeps a fixed ACL failure,
     * and reading cannot return successful content because an authorization-query resource release
     * failed. saved is captured before the test observation, preventing a callback-modified errno from
     * masking the original number. owner has already revoked the pointer, so the same object is not
     * released again during unwinding. This is not a file close and does not affect the real descriptor
     * held by the later File object. Failure neither repairs nor deletes the checked file, and original
     * bytes and metadata remain.
     * A later read operation still verifies the ACL completely again at the end of the read.
     */
    const int released = ::acl_free(acl);
    const int saved = errno;
    testPoint("acl.free", fd);
    if (released != 0) throw Failure("DARWIN_PRIVATE_ACL", "acl.free", saved);
}

/**
 * Durable commit calls public POSIX fsync phase by phase and continues only on an actual zero return;
 * EINVAL or an unsupported filesystem also preserves rejection. Bounded EINTR retry cannot treat test
 * injection or a real sustained interruption as a completed file or parent-directory flush. File and
 * directory flushes use their own fixed phases, so fault evidence can locate the position before or after
 * publication. F_FULLFSYNC is not used to replace directory flush, and no physical-media power-loss
 * guarantee is promised. Test actions affect this call point only in the standalone target, and the
 * production function calls the kernel directly.
 */
inline void sync(int fd, const char* phase) {
    for (unsigned attempt = 0; attempt < retryLimit; attempt++) {
        const int action = testPoint(phase, fd);
        if (action == 1) { errno = EINTR; }
        else if (::fsync(fd) == 0) return;
        if (errno != EINTR) systemFailure(phase);
    }
    systemFailure(phase, EINTR);
}

/**
 * Complete authorization metadata and modification time of the same descriptor are compared before and
 * after reading, without reopening by name; one extra byte after the original length is read to detect
 * growth, and a short read, truncation, or same-length modification cannot be returned as a stable
 * complete log. pread uses a fixed offset and does not advance the CLI's or parent's shared file cursor.
 * Allocation length is first bounded by the current caller quota and the two-megabyte hard cap, and a
 * negative number cannot become a huge unsigned length. Modification time uses Darwin nanosecond fields,
 * and unread atime does not participate in change detection.
 */
inline bool same(const struct stat& a, const struct stat& b) {
    return a.st_dev == b.st_dev && a.st_ino == b.st_ino && a.st_uid == b.st_uid &&
        a.st_mode == b.st_mode && a.st_nlink == b.st_nlink && a.st_size == b.st_size &&
        a.st_mtimespec.tv_sec == b.st_mtimespec.tv_sec &&
        a.st_mtimespec.tv_nsec == b.st_mtimespec.tv_nsec &&
        a.st_ctimespec.tv_sec == b.st_ctimespec.tv_sec &&
        a.st_ctimespec.tv_nsec == b.st_ctimespec.tv_nsec;
}
/**
 * Bounded reading checks metadata first, allocates the exact length, completes body and trailing-byte
 * checks on the original inode, and then rechecks changes; even if the name is replaced it keeps reading
 * the original descriptor, and any observed size, permission, link, or time change blocks a success
 * return. The progress loop accumulates short reads toward the fixed endpoint, and zero progress means
 * truncation rather than acceptable EOF. The extra-byte check after a successful read distinguishes
 * original-length EOF from sustained growth. Test observation points sit after real queries so actual
 * concurrent file changes can be verified.
 */
inline std::vector<uint8_t> read(int fd, size_t limit) {
    const auto before = metadata(fd);
    regular(before, limit);
    verifyPrivateAcl(fd);
    testPoint("read.after-stat", fd);
    std::vector<uint8_t> bytes(static_cast<size_t>(before.st_size));
    size_t offset = 0;
    unsigned interrupted = 0;
    while (offset < bytes.size()) {
        /**
         * The read loop always uses the verified original length as its endpoint, and a short operation
         * only reduces this round's request while accumulating actual progress; the consecutive
         * interruption count clears after a real read, while EINTR reaching the fixed threshold stays a
         * failure and does not keep occupying the host thread. count zero means EOF before the original
         * expected length, and a partial log cannot be delivered. action changes the request style only
         * in the standalone test target, while production requests the remaining bounded bytes each
         * time. offset serves both the Buffer position and the pread file position and does not rely on
         * a shared offset.
         */
        const int action = testPoint("read", fd);
        const size_t amount = action == 2 ? 1 : bytes.size() - offset;
        const ssize_t count = action == 1 ? (errno = EINTR, -1) :
            action == 3 ? 0 : ::pread(fd, bytes.data() + offset, amount, offset);
        if (count < 0 && errno == EINTR && ++interrupted < retryLimit) continue;
        if (count < 0) systemFailure("read");
        require(count > 0, "read.short");
        offset += static_cast<size_t>(count);
        interrupted = 0;
    }
    testPoint("read.after-bytes", fd);
    /**
     * A one-byte probe after the original length can find a file growing during the read, and the same
     * inode's complete authorization fields and nanosecond time are then checked again; both checks are
     * necessary, otherwise comparing length alone would accept a same-length overwrite or a new tail
     * appearing later. An empty file also performs trailing-byte and metadata rechecking and does not
     * bypass change checking through a special empty path. Tail reading still handles EINTR only within
     * the fixed count, and other errors keep the read.tail phase. Bytes are returned only after the tail
     * really reaches EOF and metadata matches.
     */
    uint8_t extra;
    ssize_t tail = -1;
    for (unsigned attempt = 0; attempt < retryLimit; attempt++) {
        tail = ::pread(fd, &extra, 1, offset);
        if (tail >= 0 || errno != EINTR) break;
    }
    if (tail < 0) systemFailure("read.tail");
    require(tail == 0 && same(before, metadata(fd)), "read.changed");
    verifyPrivateAcl(fd);
    return bytes;
}

/**
 * A regular-file object holds only a verified descriptor exclusively created by a private directory, and
 * the upper layer borrows the integer for the controlled CLI's explicit stdio mapping; the File object
 * must stay alive until actual exit and final log verification end, and a temporary EOF or timeout never
 * substitutes for the lifecycle. read always performs a positioned read on the original inode even if the
 * original path is later renamed or replaced. close is idempotent, has no caller-specified target integer,
 * and close responsibility is not transferred to C1.
 */
class File {
    Descriptor fd_;
public:
    /**
     * The file owner is constructed only after exclusive directory creation and required flush complete,
     * and receives a moved native resource rather than a raw number; the descriptor includes read/write
     * capability for the CLI single writer and upper-layer positional reading, and close responsibility
     * always follows this File object. Directory object termination does not affect this independent
     * owner. The finalizer is only resource fallback, and the host must still explicitly keep it alive
     * and close it.
     */
    explicit File(Descriptor&& fd) : fd_(std::move(fd)) {}
    /**
     * The file number is lent only to the fixed trusted upper layer for explicit stdio mapping, and
     * obtaining it does not transfer File ownership; after close the getter refuses, preventing a
     * possibly reused number from being handed to a future CLI as original log capability.
     * The Node stdio target slot differs from the parent number, and the caller must use the real target
     * slot to fill the marker.
     */
    int fd() const { return fd_.get(); }
    /**
     * Upper-layer reading always uses the same originally delivered inode and does not move the shared
     * offset, and necessary owner, mode, single-link, and length checks are re-executed every time; reading
     * a temporary EOF before the actual CLI exits is not promoted by this API to final stop proof.
     * The caller's C1 one-megabyte log quota should still be passed explicitly.
     */
    std::vector<uint8_t> read(size_t limit) { return VERIQ_DARWIN_NAMESPACE::read(fd_.get(), limit); }
    /**
     * Close only releases the raw descriptor currently owned by this File; repeated calls have no side
     * effect and do not restore integer state after an error. The host must call it after actual CLI exit
     * and final verification, and closing the upper fd cannot substitute for the child-exit fact.
     * C1 itself only borrows the number and does not perform this close for the upper layer.
     */
    void close() { fd_.close(); }
};
/**
 * Enumeration results preserve the bounded complete names and the fact that extra members were observed,
 * and an empty names array means an empty directory only when overflow is also absent; official callers
 * continue to check purpose syntax and must not treat truncation or unknown objects as complete trusted
 * history after filtering. names has at most the caller's limit items, and overflow records only the
 * existence of item limit plus one. Each result is produced by an independent cursor and shares no
 * previous scan position. The structure has no raw directory descriptor and cannot be used for arbitrary
 * filesystem authorization.
 */
struct Entries { std::vector<std::string> names; bool overflow = false; };

/**
 * A directory object obtains link-free directory descriptors from the root level by level, and ancestors
 * only need to be real directories while the final directory additionally checks the current uid and
 * exact seven-hundred permission; after acquisition all operations use that descriptor, so renaming a
 * parent path or replacing an old path with a link does not change the authorization anchor. create=false
 * never mkdirs, chmods, or cleans history; create=true also does not modify an existing object's mode. The
 * constructor receives only a natively verified Descriptor, and JavaScript has no integer adoption
 * entry.
 */
class Directory {
    Descriptor fd_;
    std::vector<Descriptor> cookieParents_;
    /**
     * Cookie-specific directory verification always uses the original held descriptor, and the final store
     * directory keeps the current uid and exact seven-hundred mode, while intermediate application
     * directories only allow modes without group or other write or special bits; both must continue
     * rejecting extended ACL grants rather than falling back to ordinary ancestor rules.
     * A file-path rename does not cause reopening; what is checked is the directory inode obtained by the
     * original traversal. This helper exports no directory number, creates no object, and repairs no mode
     * or ACL.
     */
    static void verifyCookieDirectory(int fd, bool final) {
        const auto info = metadata(fd);
        require(S_ISDIR(info.st_mode) && info.st_uid == ::getuid() &&
            (final ? (info.st_mode & 07777) == 0700 : (info.st_mode & 07022) == 0),
            final ? "directory.private" : "directory.safe");
        verifyPrivateAcl(fd);
    }
    /**
     * After each Cookie critical observation point returns, the same batch of key directory descriptors
     * is re-verified, and the retained application root and layout intermediate directories cannot be
     * forgotten just because the first check succeeded; the final directory is additionally rechecked
     * under the exact seven-hundred requirement, without re-walking the path or relaxing to the general
     * ancestor policy.
     * The retained set contains only the two or three intermediate directories of the bounded layout,
     * and higher system ancestors are not promoted to application-private directories. On verification
     * failure the original owner releases resources; Cookie is not deleted and execution does not
     * continue after automatically repairing permissions.
     */
    void verifyCookieDirectories() {
        for (const auto& parent : cookieParents_) verifyCookieDirectory(parent.get(), false);
        verifyCookieDirectory(fd_.get(), true);
    }
    /**
     * Cookie directory close accepts only the current raw owner and the bounded retained parent set;
     * every close is explicitly attempted and numeric ownership is revoked first, so one failure cannot
     * silently downgrade other required closes to destruction; after all attempts the first exception
     * is rethrown verbatim, preventing later cleanup from overriding the first real error.
     * When a partial layout is missing these owners are still on the traversal stack, and all close
     * results must be confirmed here before a successful return. A complete layout reuses the same
     * phase and order, and a post-publication error is still converted by the existing removed state
     * into commit uncertainty.
     */
    static void closeCookieOwners(Descriptor& current, std::vector<Descriptor>& parents) {
        std::exception_ptr first;
        const auto close = [&](Descriptor& owner, const char* phase) {
            try { owner.close(phase); }
            catch (...) { if (!first) first = std::current_exception(); }
        };
        close(current, "cookie.directory-close");
        for (auto parent = parents.rbegin(); parent != parents.rend(); ++parent)
            close(*parent, "cookie.parent-close");
        if (first) std::rethrow_exception(first);
    }
    /**
     * Before Cookie returns normally, the final directory and retained key intermediate directories
     * must be explicitly closed, releasing from the store directory toward the application root, and
     * each close revokes ownership first; any required close failure is reported to the outer layer as
     * the original error or commit uncertainty depending on whether unlink already ran, without
     * retrying numbers. The fixed helper attempts every still-held directory and then rethrows the
     * first error, and destruction only provides resource fallback for other exception paths. Missing
     * members also take the same required-close path, and a close failure cannot be hidden by false.
     */
    void closeCookieDirectories() {
        closeCookieOwners(fd_, cookieParents_);
    }
    /**
     * A member is opened relatively exactly once through the held directory descriptor; NOFOLLOW
     * rejects links and NONBLOCK avoids FIFO blocking, while CLOEXEC prevents leakage of handles not
     * explicitly mapped; obtaining a descriptor does not yet mean authorization succeeded, and the
     * caller must continue checking same-fd metadata and ACL.
     * Open failure preserves errno, and only a real ENOENT may be interpreted as a missing member.
     * Arguments first complete single-component validation and cannot leave the authorized directory
     * through a name. Verification failure releases the handle through RAII and does not repair the
     * original file metadata.
     */
    Descriptor member(const std::string& name) {
        component(name);
        return Descriptor(openAt(fd_.get(), name.c_str(), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC,
            0, "member.open"));
    }
    /**
     * After a general directory member is opened, it still passes the two-megabyte quota gate and
     * same-fd extended ACL verification; the internal member-open helper only removes duplicate safety
     * flags and does not hand an unauthorized descriptor to the host, and Cookie-specific metadata
     * does not change the existing purpose boundary here.
     * All existing read, remove, replace, and enumeration calls continue to use the original
     * regular-file quota.
     */
    Descriptor checked(const std::string& name, size_t limit) {
        auto file = member(name);
        regular(metadata(file.get()), limit);
        verifyPrivateAcl(file.get());
        return file;
    }
    /**
     * Before publication and deletion, check whether the same-name entry in the directory still has
     * the dev and ino of the held object, and fstatat explicitly does not follow links; a real
     * disappearance returns only an identity mismatch, other query errors preserve failure, and a
     * renamed unfamiliar object is never deleted or published. File content change is not name
     * identity, and the complete-read change check runs separately in read. This function opens no new
     * path and does not move the directory authorization anchor.
     */
    bool matches(const std::string& name, const struct stat& expected) {
        struct stat actual{};
        if (::fstatat(fd_.get(), name.c_str(), &actual, AT_SYMLINK_NOFOLLOW) != 0) {
            if (errno == ENOENT) return false;
            systemFailure("member.identity");
        }
        return actual.st_dev == expected.st_dev && actual.st_ino == expected.st_ino;
    }
    /**
     * Failure cleanup deletes only the unpublished inode exclusively created this time that still
     * matches the current name, and preserves a new object when identity changes; after cleanup
     * deletion the parent directory is also flushed, and a failure is reported by the caller as
     * uncertain without scanning or cleaning any old staging or historical member. This function never
     * accepts an object already published under an official name.
     * On mismatch it returns directly, avoiding treating another writer's new content as this run's
     * residue. A flush failure does not retry deletion through another ordinary path.
     */
    void cleanup(const std::string& name, const struct stat& owned) {
        if (!matches(name, owned)) return;
        if (::unlinkat(fd_.get(), name.c_str(), 0) != 0) systemFailure("temporary.cleanup");
        sync(fd_.get(), "temporary.cleanup-sync");
    }
public:
    /**
     * Internal directory construction only moves the descriptor completed by level-by-level
     * verification, and an incomplete path chain cannot construct this object from JavaScript; all
     * later operations run relative to this inode, and retaining the original path string is not an
     * authorization source or file-lookup fallback. A later parent-path rename does not change this
     * owner's identity.
     * Cookie additionally moves the raw owners of fixed-layout intermediate directories, while a
     * general directory call passes an empty set and keeps the original lifecycle.
     */
    Directory(Descriptor&& fd, std::vector<Descriptor>&& cookieParents)
        : fd_(std::move(fd)), cookieParents_(std::move(cookieParents)) {}
    /**
     * An absolute path is opened by openat from the root level by level and rejects any link; only
     * when create is true is a seven-hundred-mode mkdirat attempted, and EEXIST still requires a safe
     * reopen. If the final current uid and exact seven-hundred mode do not match, it fails without
     * repairing permissions or automatically resolving a system alias.
     * The root and system ancestors do not require a private uid or mode, otherwise a legal user
     * directory could not be traversed. Each level fstat confirms directory identity, with
     * O_DIRECTORY and NOFOLLOW constraining the actual open together. Only after closing the old parent
     * descriptor succeeds does it move to the next level, and a failure does not continue creating
     * descendants.
     * The whole path and each component have length limits, and parsing has no unbounded or recursive
     * traversal. Only when Cookie specifies safeFrom and create=false does a genuinely missing
     * directory, after confirming all obtained directories closed successfully, return nullptr; the
     * default general entry still throws the original exception.
     */
    static std::unique_ptr<Directory> open(const std::string& path, bool create,
            size_t safeFrom = std::string::npos) {
        require(!path.empty() && path[0] == '/' && path.size() <= 4096 &&
            path.find('\0') == std::string::npos && utf8(path), "directory.path");
        Descriptor parent(openAt(AT_FDCWD, "/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
            0, "directory.root"));
        require(S_ISDIR(metadata(parent.get()).st_mode), "directory.root-type");
        std::vector<Descriptor> cookieParents;
        size_t start = 1, index = 0;
        while (start < path.size()) {
            /**
             * Path parsing extracts only the next bounded component and validates the name before
             * touching the filesystem, rejecting internal double slashes or dot components; the
             * absolute root owner is retained until the next-level directory actually opens and checks
             * successfully, not relying on string concatenation to form a new authorization path. When
             * end is not found, substr automatically takes the remaining bounded path. start advances
             * only after a successful move to the next level, and user paths are not processed
             * recursively. A trailing single slash creates no extra empty directory, and the final
             * check still targets the same real directory.
             */
            const size_t end = path.find('/', start);
            const auto part = path.substr(start, end == std::string::npos ? end : end - start);
            component(part);
            if (create) {
                /**
                 * mkdirat is called only in explicit creation mode and requests seven-hundred permission
                 * at creation; EEXIST only permits continuing to the real open check and neither means
                 * the item is a directory nor that owner or permission is trusted, and an existing link
                 * is still rejected by the following openat.
                 * umask can only tighten the new object's mode, and a final exact-mode mismatch still
                 * fails. Creation interrupted repeatedly fails after the cap and returns no partially
                 * successful session.
                 * A read-only call never enters this branch and therefore modifies no historical
                 * directory.
                 */
                int result;
                unsigned attempts = 0;
                do { result = ::mkdirat(parent.get(), part.c_str(), 0700); }
                while (result != 0 && errno == EINTR && ++attempts < retryLimit);
                if (result != 0 && errno != EEXIST) systemFailure("directory.mkdir");
            }
            Descriptor next;
            try {
                next = Descriptor(openAt(parent.get(), part.c_str(),
                    O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0, "directory.open"));
            } catch (const Failure& error) {
                /**
                 * Only a Cookie read-only traversal allows a genuinely missing layout directory to
                 * return an empty owner; the original parent and retained set must not yet be expanded
                 * and all must have closed successfully; any close exception is preserved directly and
                 * ENOENT cannot be converted by the outer layer into a successful absence after
                 * destruction. safeFrom defaulting to npos or create being true keeps the original
                 * general exception behavior and adds no generic nullable-directory entry. The current
                 * parent may be an intermediate directory of an incomplete layout, so only the
                 * original owner is released here, without reopening by path or misusing the final
                 * seven-hundred mode.
                 */
                if (!create && safeFrom != std::string::npos && error.number == ENOENT &&
                    error.phase == "directory.open" && std::string(error.what()) == "ENOENT") {
                    closeCookieOwners(parent, cookieParents);
                    return nullptr;
                }
                throw;
            }
            const auto info = metadata(next.get());
            require(S_ISDIR(info.st_mode), "directory.type");
            /**
             * Cookie's application root and fixed-layout intermediate directories may retain Electron's
             * existing seven-hundred-fifty-five mode, but must be owned by the real uid with no group or
             * other write, special bit, or extended grant; higher ancestors keep the general no-link
             * directory policy, and the final directory is additionally checked under the exact
             * seven-hundred requirement. safeFrom is derived only from the complete Cookie suffix, and
             * existing public directory calls add no intermediate-directory requirement by default.
             * Nothing is created, chmod'd, or ACL-cleared here, and compatibility with read-only and
             * executable permissions does not mean granting other writers.
             */
            if (index >= safeFrom && end != std::string::npos) {
                verifyCookieDirectory(next.get(), false);
            }
            /**
             * After entering the Cookie critical directory, the original parent owner is moved into the
             * bounded retained set, ensuring later observation points can still check the same real
             * directory; higher ancestors and all general directory calls continue to close the old
             * parent descriptor explicitly immediately, not rebuilding this authorization by path
             * reopen. When safeFrom defaults to npos, index is never greater than it, so existing
             * general calls retain no extra directory. The parent owner moves only after the child
             * directory has opened and verified successfully, and RAII still cleans both sides on
             * allocation failure.
             */
            if (index > safeFrom) cookieParents.push_back(std::move(parent));
            else parent.close();
            parent = std::move(next);
            if (end == std::string::npos) break;
            start = end + 1;
            index++;
        }
        const auto info = metadata(parent.get());
        require(S_ISDIR(info.st_mode) && info.st_uid == ::getuid() &&
            (info.st_mode & 07777) == 0700, "directory.private");
        verifyPrivateAcl(parent.get());
        return std::make_unique<Directory>(std::move(parent), std::move(cookieParents));
    }
    /**
     * Directory reading holds a single member descriptor from check through complete bounded reading
     * and explicit close, without reopening by name; a successful read with a required close failure
     * still propagates the error, preventing the host from treating an incomplete resource operation
     * as a complete usable record observation. The return value is an independent byte vector, and
     * the file handle does not leak to a normal caller. Official-purpose JSON and UTF8 decoding remain
     * with existing TS consumers.
     */
    std::vector<uint8_t> read(const std::string& name, size_t limit) {
        auto file = checked(name, limit);
        auto bytes = VERIQ_DARWIN_NAMESPACE::read(file.get(), limit);
        file.close("read.close");
        return bytes;
    }

    /**
     * Each enumeration obtains an independent cursor by openat on the dot directory and cannot dup the
     * original descriptor to share an offset; at most limit plus one entry is observed to distinguish
     * empty from overflow, and every entry is checked with link-free fstatat without filtering errors by
     * name or type. A zero limit still observes the first entry, so an unknown member cannot thereby
     * manufacture an empty directory. A non-regular, wrong-uid, public-mode, or hard-linked entry fails
     * directly, preventing another object from hiding under an allowed name. Bounded names and overflow
     * are returned, and the business layer continues with its own syntax and four-thousand or
     * eight-thousand scan quota.
     */
    Entries entries(size_t limit, const std::string* after = nullptr) {
        std::set<std::string> page;
        require(limit <= maximumEntries, "entries.limit");
        Descriptor cursor(openAt(fd_.get(), ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
            0, "entries.open"));
        DIR* raw = ::fdopendir(cursor.get());
        if (!raw) systemFailure("entries.fdopendir");
        cursor.take();
        std::unique_ptr<DIR, decltype(&::closedir)> stream(raw, ::closedir);
        Entries result;
        for (;;) {
            /**
             * errno is cleared before readdir to distinguish a real end from a scan error, and only the
             * two fixed kernel dot entries are skipped; all other names continue through component and
             * fstatat checks, and directory growth is observed at most limit plus one without unbounded
             * collection. dirent.d_type is not used as regular-file proof, because a filesystem may
             * return unknown type. The independent DIR owns its own descriptor and offset, and the
             * original directory anchor does not participate in cursor advancement. A scan exception
             * closes the cursor through unique_ptr, and the success path additionally checks the closedir
             * return value.
             */
            errno = 0;
            const auto* entry = ::readdir(raw);
            if (!entry) {
                if (errno) systemFailure("entries.read");
                break;
            }
            const std::string name(entry->d_name);
            if (name == "." || name == "..") continue;
            component(name);
            if (after && name <= *after) continue;
            struct stat info{};
            if (::fstatat(fd_.get(), name.c_str(), &info, AT_SYMLINK_NOFOLLOW) != 0)
                systemFailure("entries.stat");
            regular(info, maximumBytes);
            auto observed = checked(name, maximumBytes);
            require(same(info, metadata(observed.get())), "entries.changed");
            observed.close("entries.member-close");
            /**
             * Current entry metadata is checked before deciding whether the quota is exceeded, ensuring
             * an extra abnormal item is not treated as an ignorable tail; on reaching limit only overflow
             * is set without pushing the extra name into the returned array, and the caller can still
             * determine that observation is incomplete. A zero limit marks non-empty immediately here,
             * while an empty directory naturally reaches the end. Kernel enumeration order is preserved,
             * and business tests cannot rely on sorting away unknown items. overflow is a failure fact,
             * and official Records and Vault each decide whether to reject or return false.
             */
            if (after) {
                page.insert(name);
                if (page.size() > limit) {
                    page.erase(std::prev(page.end()));
                    result.overflow = true;
                }
                continue;
            }
            if (result.names.size() == limit) { result.overflow = true; break; }
            result.names.push_back(name);
        }
        stream.release();
        if (::closedir(raw) != 0) systemFailure("entries.close");
        if (after) result.names.assign(page.begin(), page.end());
        return result;
    }

    /**
     * Exclusive creation returns only a regular private object whose file and parent directory have
     * been flushed; any pre-delivery failure cleans only the member still matching this run's inode. If
     * cleanup or a required close also fails, it reports commit uncertainty and cannot delete an
     * existing same-name member or claim successful delivery. The new file has O_RDWR to support the
     * owning CLI write and upper-layer positional read, and CLOEXEC forbids ordinary implicit
     * inheritance. O_EXCL rejects duplicate names, and an existing file is not truncated or
     * re-authorized by this call.
     */
    std::unique_ptr<File> createExclusive(const std::string& name) {
        component(name);
        Descriptor file(openAt(fd_.get(), name.c_str(),
            O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0600, "create.open"));
        const auto owned = metadata(file.get());
        try {
            regular(owned, maximumBytes);
            verifyPrivateAcl(file.get());
            sync(file.get(), "create.file-sync");
            /**
             * A new regular file completes both necessary file and parent-directory flushes before
             * delivery, and a parent-directory failure delivers no File the host could mistake for a
             * durable log; failure cleanup still targets only this exact inode and checks its own
             * directory flush. createExclusive has no overwrite path, and every same-name residue remains
             * an O_EXCL failure. The O_RDWR descriptor supports both CLI writing and upper-layer
             * positional reading. After delivery, Directory no longer manages this independent File
             * lifecycle.
             */
            sync(fd_.get(), "create.directory-sync");
            return std::make_unique<File>(std::move(file));
        } catch (...) {
            try { cleanup(name, owned); file.close(); }
            catch (const Failure& error) { throw Failure("COMMIT_UNCONFIRMED", error.phase, error.number); }
            throw;
        }
    }

    /**
     * Atomic replacement separately checks the existing member's small quota and the new body's
     * two-megabyte hard cap, then after completely writing an exclusive random temporary inode flushes
     * the file, publishes by renameat, and flushes the parent directory; any required close or flush
     * error after publication explicitly retains commit uncertainty. Before publication only this
     * inode is cleaned, and old staging or replaced temporary names are never mistakenly deleted.
     * After publication content is not rolled back, writes are not replayed, and an inode that has
     * become an official member is not deleted. Short writes and EINTR enter a bounded progress loop,
     * and zero writes or sustained interruption fail rather than busy-wait.
     */
    void replace(const std::string& name, const std::string& temporary,
            const uint8_t* bytes, size_t length, size_t existingLimit) {
        component(name);
        component(temporary);
        require(length <= maximumBytes && existingLimit >= 1 && existingLimit <= maximumBytes,
            "replace.limit");
        require(temporary.size() == 41 && temporary.front() == '.' && temporary.substr(37) == ".tmp" &&
            name != temporary, "replace.temporary");
        for (size_t i = 1; i < 37; i++) {
            const bool hyphen = i == 9 || i == 14 || i == 19 || i == 24;
            require(hyphen ? temporary[i] == '-' :
                ((temporary[i] >= '0' && temporary[i] <= '9') ||
                 (temporary[i] >= 'a' && temporary[i] <= 'f')), "replace.temporary");
        }
        /**
         * The existing target is first verified under the caller's smaller purpose quota and explicitly
         * closed, and only a real ENOENT permits first creation; any owner, type, mode, link, or length
         * error is preserved, and writing new content cannot incidentally repair an old out-of-bounds
         * member. This check does not expand the new-body hard cap and does not read the old file into
         * memory. A required close failure on the existing member happens before creating the temporary
         * file. Vault's small configuration quota is passed in separately through existingLimit.
         */
        try { auto old = checked(name, existingLimit); old.close(); }
        catch (const Failure& error) { if (std::string(error.what()) != "ENOENT") throw; }
        Descriptor file(openAt(fd_.get(), temporary.c_str(),
            O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0600, "replace.open"));
        const auto owned = metadata(file.get());
        bool published = false;
        try {
            regular(owned, maximumBytes);
            verifyPrivateAcl(file.get());
            size_t offset = 0;
            unsigned interrupted = 0;
            while (offset < length) {
                /**
                 * Writing happens only on this exclusive temporary inode, and the bounded short-write loop
                 * requires actual progress each round; a zero return fails immediately, EINTR retries
                 * only within the fixed cap, and any error has not yet modified the official target and
                 * is handled by exact-inode cleanup. Remaining bytes are computed as length minus offset,
                 * not by the filesystem-reported expanded write amount. The interruption count resets
                 * after each real progress, so a normal short write can still complete the full body.
                 * An empty body skips the write loop but still performs file flush and atomic
                 * publication.
                 */
                const int action = testPoint("replace.write", file.get());
                const size_t amount = action == 2 ? 1 : length - offset;
                const ssize_t count = action == 1 ? (errno = EINTR, -1) : action == 3 ? 0 :
                    ::write(file.get(), bytes + offset, amount);
                if (count < 0 && errno == EINTR && ++interrupted < retryLimit) continue;
                if (count < 0) systemFailure("replace.write");
                require(count > 0, "replace.write-zero");
                offset += static_cast<size_t>(count);
                interrupted = 0;
            }
            sync(file.get(), "replace.file-sync");
            /**
             * After body flush completes, the temporary name is confirmed again to still point at this
             * inode, and then only a same-directory renameat publishes it; published is set true only
             * after the kernel returns successfully, and a parent-directory flush or required-close
             * exception is uniformly converted to commit uncertainty without deleting the new content.
             * The old official content is preserved before failure, and after failure no rollback or
             * automatic republish is attempted. Publication is refused when a same-name temporary member
             * is replaced, and cleanup does not delete the substitute either. A kernel renameat failure
             * preserves the exact phase and errno.
             */
            require(matches(temporary, owned), "replace.identity");
            testPoint("replace.rename", file.get());
            if (::renameat(fd_.get(), temporary.c_str(), fd_.get(), name.c_str()) != 0)
                systemFailure("replace.rename");
            published = true;
            sync(fd_.get(), "replace.directory-sync");
            file.close("replace.close");
        } catch (const Failure& error) {
            if (published) throw Failure("COMMIT_UNCONFIRMED", error.phase, error.number);
            try { cleanup(temporary, owned); file.close(); }
            catch (const Failure& cleanupError) {
                throw Failure("COMMIT_UNCONFIRMED", cleanupError.phase, cleanupError.number);
            }
            throw;
        }
    }

    /**
     * Retirement first opens and verifies the private regular member, then unlinkat after comparing
     * same-name dev and ino, and finally flushes the parent directory; only a real open ENOENT is
     * interpreted by the upper layer as an idempotent absence, and a post-delete flush or required-close
     * error preserves uncertainty without rollback. Deletion affects only a single verified name, with
     * no recursion, permission repair, or physical body erasure. Check and operation are both relative
     * to the original directory descriptor, and a substitute directory on the old parent path does not
     * participate in authorization.
     */
    void archiveAttempt(const std::string& root, const std::string& name) {
        component(name);
        require(name.size() > 5 && name.substr(name.size()-5) == ".json", "archive.name");
        auto source = checked(name, 65536);
        auto parent = Directory::open(root, false);
        auto archive = Directory::open(root + "/settled-attempts", true);
        sync(parent->fd_.get(), "archive.parent-sync");
        require(matches(name, metadata(source.get())), "archive.identity");
        if (::renameatx_np(fd_.get(), name.c_str(), archive->fd_.get(), name.c_str(), RENAME_EXCL) != 0)
            systemFailure("archive.rename");
        sync(archive->fd_.get(), "archive.destination-sync");
        sync(fd_.get(), "archive.source-sync");
        source.close();
        archive->close();
        parent->close();
    }

    void remove(const std::string& name, size_t limit) {
        auto file = checked(name, limit);
        const auto owned = metadata(file.get());
        require(matches(name, owned), "remove.identity");
        bool removed = false;
        try {
            /**
             * Retirement calls relative-directory unlinkat after same-name inode comparison and marks
             * removed only on a successful return; a later parent-directory flush or close failure
             * cannot prove durable retirement, so uncertainty must be retained and an unreadable file
             * cannot be treated as completion.
             * A failure before deletion touches neither the original file bytes nor its name. After
             * deletion the old file is not recreated as rollback, because that would create another
             * inode. The target is a regular single member and no recursive-delete flag is passed.
             */
            testPoint("remove.unlink", file.get());
            if (::unlinkat(fd_.get(), name.c_str(), 0) != 0) systemFailure("remove.unlink");
            removed = true;
            sync(fd_.get(), "remove.directory-sync");
            file.close("remove.close");
        } catch (const Failure& error) {
            if (removed) throw Failure("COMMIT_UNCONFIRMED", error.phase, error.number);
            throw;
        }
    }
    /**
     * Cookie checks or retires bounded members only inside a verified layout directory, and the larger
     * quota is fixed for same-fd metadata without reading a body; after an observation point the
     * complete identity and authorization are rechecked, and a required directory flush after deletion
     * or a file/directory close error keeps COMMIT_UNCONFIRMED.
     * The name allowlist is first limited by the complete raw-path entry, and this internal method has
     * no corresponding directory-object JavaScript method. A genuinely missing member open ENOENT
     * may idempotently return false, but the held directories must first be explicitly closed with any
     * close failure preserved. Retirement is not physical erasure and promises no protection against
     * an arbitrary same-UID writer continuing concurrent modification after the final check.
     */
    bool cookie(const std::string& name, bool retire) {
        bool removed = false;
        try {
            testPoint("cookie.directory", fd_.get());
            Descriptor file;
            try { file = member(name); }
            catch (const Failure& error) {
                if (error.number != ENOENT || error.phase != "member.open" ||
                    std::string(error.what()) != "ENOENT") throw;
                verifyCookieDirectories();
                closeCookieDirectories();
                return false;
            }
            const auto before = metadata(file.get());
            regularMetadata(before, maximumCookieBytes);
            verifyPrivateAcl(file.get());
            testPoint("cookie.checked", file.get());
            /**
             * After each observation point returns, authorization metadata is re-fetched from the
             * original file descriptor and compared with the original snapshot, then the directory's
             * current same-name inode is checked, preventing a real rename or permission/size change
             * during scheduling from being overridden by an earlier check; reopening by full path is
             * never substituted for the same-fd check. Cookie allocates no body buffer, and change
             * detection includes size, mode, link count, and nanosecond time. A same-name absence is an
             * identity change and cannot be downgraded to an idempotent absence after the member has
             * already been opened.
             */
            const auto verify = [&]() {
                verifyCookieDirectories();
                const auto after = metadata(file.get());
                regularMetadata(after, maximumCookieBytes);
                verifyPrivateAcl(file.get());
                require(same(before, after) && matches(name, after), "cookie.identity");
            };
            verify();
            if (retire) {
                testPoint("cookie.unlink", file.get());
                verify();
                if (::unlinkat(fd_.get(), name.c_str(), 0) != 0) systemFailure("cookie.unlink");
                removed = true;
                sync(fd_.get(), "cookie.directory-sync");
            }
            file.close("cookie.close");
            closeCookieDirectories();
            return true;
        } catch (const Failure& error) {
            if (removed) throw Failure("COMMIT_UNCONFIRMED", error.phase, error.number);
            throw;
        }
    }
    /**
     * Directory termination closes only its own authorization anchor; it does not recursively delete
     * members or close an independent File already delivered. After the descriptor is revoked, member
     * operations uniformly reject, repeated close is idempotent, and a substitute directory is not
     * reopened by the original path to continue the session.
     * A close error remains observable and is not automatically retried against a possibly reused
     * integer.
     */
    void close() { fd_.close(); }
};

/**
 * A Cookie path must first fully validate all raw components and the four exact members of the two
 * known layouts, and only then may any directory open or absence classification occur; the
 * sixty-four-megabyte metadata capability cannot be used for a same-name file under an arbitrary
 * private directory, and no realpath normalization or permission repair is performed. The application
 * root occupies at least one real component, and Partitions/veriq-host and the optional Network keep
 * exact case. Only an empty owner, obtained after an internal Cookie traversal confirms a genuinely
 * missing directory and explicitly closes every obtained directory, may return false; close failures
 * and commit uncertainty are all preserved. Filenames, bodies, paths, and raw fds are never delivered
 * to the caller through this synchronous boolean interface.
 */
inline bool privateCookieFile(const std::string& path, bool retire) {
    require(!path.empty() && path[0] == '/' && path.size() <= 4096 &&
        path.back() != '/' && path.find('\0') == std::string::npos && utf8(path), "cookie.path");
    std::vector<std::string> parts;
    size_t start = 1;
    while (start < path.size()) {
        const size_t end = path.find('/', start);
        auto part = path.substr(start, end == std::string::npos ? end : end - start);
        component(part);
        parts.push_back(std::move(part));
        if (end == std::string::npos) break;
        start = end + 1;
    }
    const size_t count = parts.size();
    require(count >= 4, "cookie.layout");
    const auto& name = parts.back();
    require(name == "Cookies" || name == "Cookies-wal" || name == "Cookies-shm" ||
        name == "Cookies-journal", "cookie.member");
    const bool network = parts[count - 2] == "Network";
    require(count >= (network ? 5 : 4), "cookie.layout");
    const size_t host = count - (network ? 3 : 2);
    require(parts[host] == "veriq-host" && parts[host - 1] == "Partitions", "cookie.layout");
    auto directory = Directory::open(path.substr(0, path.rfind('/')), false, host - 2);
    if (!directory) return false;
    return directory->cookie(name, retire);
}
}
