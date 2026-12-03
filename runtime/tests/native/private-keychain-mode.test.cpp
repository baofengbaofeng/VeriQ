/**
 * This test directly exercises the real POSIX permission guard shared by the dedicated keychain fixture, observing
 * modification, rejection, and descriptor release through its own temporary directory; it does not call the Security
 * framework, and does not pass off Linux file behavior as any actual Mac keychain acceptance result.
 */
#include "private-keychain-mode.hpp"
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <vector>

using veriq::test::PrivateKeychainMode;
using veriq::test::PrivateModeFailure;
namespace {
/**
 * An assertion failure carries only the public source line number of the call site, default built-in parameters are
 * evaluated at the call site and do not re-evaluate the original boolean expression; the exception still derives from
 * the original runtime_error, existing catch semantics remain consistent, and it does not read errno or expose the
 * actual file attributes involved in the assertion.
 */
struct AssertionFailure : std::runtime_error {
    const int line;
    /**
     * Construction only stores the public line number passed at the assertion call site and keeps the original fixed
     * exception identifier; it neither concatenates the expression text nor queries the current file state. Upper-layer
     * diagnostics mark line numbers outside the bounded range as unknown, avoiding interpreting other integers as
     * source locations.
     */
    explicit AssertionFailure(int value) : std::runtime_error("GUARD_TEST_FAILED"), line(value) {}
};
void check(bool value, int line = __builtin_LINE()) { if (!value) throw AssertionFailure(line); }

/**
 * Each case owns only one newly created random directory and fixed test members, and on success individually removes
 * the objects already settled by this case; on an exception it preserves the scene without recursively guessing
 * deletions, so an unknown failure does not spread to other test directories or system account files.
 */
struct Area {
    std::string directory;
    explicit Area() {
        char pattern[] = "/tmp/veriq-private-mode-XXXXXX";
        const char *value = mkdtemp(pattern);
        check(value != nullptr);
        directory = value;
    }
    /**
     * Member paths are concatenated only from fixed names internal to the case, and neither the test nor the guard
     * under test accepts command-line paths or account selection; extra names are used only to create same-directory
     * hard links and deterministically ordered replacement objects, and must not point to existing external files.
     */
    std::string path(const char *name = "owned.keychain-db") const { return directory + "/" + name; }
    /**
     * A new file is first checked through the held descriptor for type, current owner, and single link, and only then
     * is the mode required by the case established; an SGID input must first belong to the primary group of the current
     * ordinary identity, and every mode is precisely rechecked after setting, so a successful fchmod return must not be
     * mistaken for special bits having been retained.
     */
    void file(mode_t mode, const char *name = "owned.keychain-db") {
        const int fd = open(path(name).c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
        check(fd >= 0);
        try {
            const uid_t owner = getuid();
            struct stat before {};
            check(fstat(fd, &before) == 0);
            check(S_ISREG(before.st_mode));
            check(before.st_uid == owner);
            check(before.st_nlink == 1);
            gid_t expectedGroup = before.st_gid;
            if ((mode & S_ISGID) != 0) {
                const gid_t primaryGroup = getgid();
                check(owner == geteuid());
                check(primaryGroup == getegid());
                /**
                 * Group adjustment is limited to the SGID test input newly created here, the target comes from the
                 * current primary group and the UID sentinel keeps the owner unchanged; fchown is not called when the
                 * original group already matches, and the adjustment must precede fchmod so an ownership operation
                 * does not clear the just-prepared special permission bits.
                 */
                if (before.st_gid != primaryGroup) check(fchown(fd, static_cast<uid_t>(-1), primaryGroup) == 0);
                struct stat grouped {};
                check(fstat(fd, &grouped) == 0);
                check(S_ISREG(grouped.st_mode));
                check(grouped.st_uid == owner);
                check(grouped.st_nlink == 1);
                check(grouped.st_dev == before.st_dev && grouped.st_ino == before.st_ino);
                check(grouped.st_gid == primaryGroup);
                expectedGroup = primaryGroup;
            }
            check(fchmod(fd, mode) == 0);
            struct stat after {};
            check(fstat(fd, &after) == 0);
            check(S_ISREG(after.st_mode));
            check(after.st_uid == owner);
            check(after.st_nlink == 1);
            check(after.st_dev == before.st_dev && after.st_ino == before.st_ino);
            check(after.st_gid == expectedGroup);
            check((after.st_mode & 07777) == mode);
        } catch (...) {
            /**
             * Any rejection during preparation first releases the opened descriptor once and then rethrows the
             * original exception, and the cleanup return value must not replace the primary failure; errno is
             * preserved at its value when entering cleanup, a close interruption is not retried, and the close check
             * on the success path is outside this catch scope.
             */
            const int saved = errno;
            (void)close(fd);
            errno = saved;
            throw;
        }
        check(close(fd) == 0);
    }
    /**
     * Attribute observation performs a non-following query against members the test itself already knows, and
     * assertions compare only in-memory mode and time fields; failure output keeps fixed English codes and does not
     * write paths, owner numbers, or other file identities to continuous integration logs.
     */
    struct stat info(const char *name = "owned.keychain-db") const {
        struct stat value {};
        check(lstat(path(name).c_str(), &value) == 0);
        return value;
    }
    /**
     * Successful cleanup performs a single deletion over the fixed member set from test construction and checks return
     * values, handling directory members with rmdir; this is not a recursive cleaner, and on an unknown object or
     * failure it immediately preserves the remaining scene and makes the whole test fail.
     */
    void finish() {
        for (const char *name : {"owned.keychain-db", "original", "alias"}) {
            struct stat value {};
            if (lstat(path(name).c_str(), &value) == 0) {
                check((S_ISDIR(value.st_mode) ? rmdir(path(name).c_str()) : unlink(path(name).c_str())) == 0);
            } else check(errno == ENOENT);
        }
        check(rmdir(directory.c_str()) == 0);
    }
};

/**
 * The rejection assertion accepts only the fixed failure type actually thrown by the guard and does not swallow test
 * assertions or standard library exceptions; therefore a case's success means the phase genuinely rejected, not that
 * an arbitrary error happened to interrupt a path or a simulated system call returned failure.
 */
void refused(const std::function<void()> &action, int expectedError = 0) {
    bool observed = false;
    try { action(); } catch (const PrivateModeFailure &failure) {
        observed = true;
        check(failure.error == expectedError);
    }
    check(observed);
}

/**
 * The descriptor snapshot uses real fcntl queries with a fixed upper bound and does not depend on the Linux proc
 * filesystem, and an empty slot only accepts EBADF; cases run in a standalone process with no background threads, and
 * new guard descriptors are allocated from the lowest empty slot and fall within this bounded observation window.
 */
std::vector<int> descriptors() {
    std::vector<int> result;
    for (int fd = 0; fd < 256; ++fd) {
        if (fcntl(fd, F_GETFD) >= 0) result.push_back(fd);
        else check(errno == EBADF);
    }
    check(result.size() < 128);
    return result;
}

/**
 * Positive cases verify one by one that the original owner bits are preserved unchanged and that group and other user
 * permissions are all removed; for private input they also compare modification times to prove chmod was not executed
 * again; the file is cleaned only after an explicit successful close, so this also covers the guard's single-close
 * behavior on the normal path.
 */
void validMode(mode_t initial) {
    Area area;
    area.file(initial);
    const auto before = area.info();
    const auto openBefore = descriptors();
    {
        PrivateKeychainMode guard(area.directory, getuid());
        guard.bindDirectory();
        guard.bindFile();
        guard.establishMode();
        guard.verifyIdentity();
        const auto after = area.info();
        check((after.st_mode & 07777) == (initial & 0700));
        if ((initial & 0077) == 0) {
#ifdef __APPLE__
            check(before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec
                && before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec);
#else
            check(before.st_ctim.tv_sec == after.st_ctim.tv_sec && before.st_ctim.tv_nsec == after.st_ctim.tv_nsec);
#endif
        }
        guard.close();
        check(descriptors() == openBefore);
    }
    check(descriptors() == openBefore);
    area.finish();
}

/**
 * Atypical members are constructed by this case with real file operations, the rejection occurs before opening or
 * modifying the target and the original mode is rechecked; symbolic links, FIFOs, directories, hard links, and special
 * permission bits each run independently, avoiding one early failure masking other branches.
 */
void invalidMember(int kind) {
    Area area;
    if (kind == 0) {
        area.file(0644, "original");
        check(symlink("original", area.path().c_str()) == 0);
    } else if (kind == 1) check(mkfifo(area.path().c_str(), 0600) == 0);
    else if (kind == 2) check(mkdir(area.path().c_str(), 0700) == 0);
    else {
        area.file(kind >= 4 ? static_cast<mode_t>(0644 | (kind == 4 ? S_ISUID : kind == 5 ? S_ISGID : S_ISVTX)) : 0644);
        if (kind == 3) check(link(area.path().c_str(), area.path("alias").c_str()) == 0);
    }
    const mode_t before = area.info().st_mode;
    const auto openBefore = descriptors();
    {
        PrivateKeychainMode guard(area.directory, getuid());
        guard.bindDirectory();
        refused([&] { guard.bindFile(); });
    }
    check(descriptors() == openBefore);
    check(area.info().st_mode == before);
    if (kind == 0) check((area.info("original").st_mode & 07777) == 0644);
    area.finish();
}

/**
 * The parent directory permissions and expected identity must satisfy the policy before file creation, and the test
 * uses a wrong expected UID to cover identity rejection without switching accounts; the permission case only changes
 * its own random directory and restores it after rejection, so known test objects can be cleaned up explicitly.
 */
void invalidParent(int kind) {
    Area area;
    const mode_t mode = kind == 0 ? 0755 : kind == 1 ? 01700 : 0700;
    check(chmod(area.directory.c_str(), mode) == 0);
    const auto openBefore = descriptors();
    {
        PrivateKeychainMode guard(area.directory, kind == 2 ? getuid() + 1 : getuid());
        refused([&] { guard.bindDirectory(); });
    }
    check(descriptors() == openBefore);
    struct stat value {};
    check(lstat(area.directory.c_str(), &value) == 0 && (value.st_mode & 07777) == mode);
    check(chmod(area.directory.c_str(), 0700) == 0);
    area.finish();
}

/**
 * The staged API lets the test replace named objects at deterministic boundaries without racing threads or sleep;
 * parent directory and member replacement after binding must both be rejected, a replacement occurring only after
 * modification also cannot pass identity verification, and the substitute file never receives permission changes from
 * the guard.
 */
void replacement(int kind) {
    Area area;
    area.file(0644);
    const std::string originalDirectory = area.directory + "-original";
    const auto openBefore = descriptors();
    {
        PrivateKeychainMode guard(area.directory, getuid());
        guard.bindDirectory();
        if (kind != 0) guard.bindFile();
        if (kind == 3) guard.establishMode();
        if (kind <= 1) {
            check(rename(area.directory.c_str(), originalDirectory.c_str()) == 0);
            check(mkdir(area.directory.c_str(), 0700) == 0);
            area.file(0660);
        } else {
            check(rename(area.path().c_str(), area.path("original").c_str()) == 0);
            area.file(0660);
        }
        if (kind == 0) refused([&] { guard.bindFile(); });
        else if (kind == 3) refused([&] { guard.verifyIdentity(); });
        else refused([&] { guard.establishMode(); });
        check((area.info().st_mode & 07777) == 0660);
        if (kind >= 2) check((area.info("original").st_mode & 07777) == (kind == 3 ? 0600 : 0644));
        else {
            struct stat value {};
            check(lstat((originalDirectory + "/owned.keychain-db").c_str(), &value) == 0 && (
                value.st_mode & 07777) == 0644);
        }
    }
    check(descriptors() == openBefore);
    area.finish();
    if (kind <= 1) {
        check(unlink((originalDirectory + "/owned.keychain-db").c_str()) == 0);
        check(rmdir(originalDirectory.c_str()) == 0);
    }
}

/**
 * Exception release cases unwind the stack while holding only the parent directory and while holding both the
 * directory and the file, and a genuinely missing member also checks the immediate ENOENT; a logical rejection must not
 * carry a previously residual errno, while the destructor must preserve the original error number from when exception
 * cleanup began.
 */
void exceptionCleanup(int kind) {
    Area area;
    if (kind != 2) area.file(0644);
    const auto before = descriptors();
    try {
        PrivateKeychainMode guard(area.directory, getuid());
        guard.bindDirectory();
        if (kind == 2) guard.bindFile();
        if (kind == 1) guard.bindFile();
        errno = EDOM;
        throw std::runtime_error("TEST_UNWIND");
    } catch (const PrivateModeFailure &failure) {
        check(kind == 2 && failure.error == ENOENT && errno == ENOENT);
    } catch (const std::runtime_error &) { check(kind != 2 && errno == EDOM); }
    check(descriptors() == before);
    area.finish();
}

/**
 * Failure output contains only the completed count, the fixed exception class, the public source line number of the
 * assertion, and the errno captured by the guard itself; other exceptions do not read a residual process error code.
 * This diagnostic does not infer the current case name or failing system call, and does not print exception text or any
 * temporary file metadata.
 */
enum class TestFailure { ASSERTION, GUARD, RUNTIME, STANDARD, UNKNOWN };
int failureDiagnostic(int completed, TestFailure kind, int error = -1, int line = -1) {
    const char *names[] = {"ASSERTION", "GUARD", "RUNTIME", "STANDARD", "UNKNOWN"};
    if (kind == TestFailure::ASSERTION && line > 0 && line <= 4095) {
        std::fprintf(stderr, "PRIVATE_MODE_GUARD_FAILED completed=%d class=%s errno=UNKNOWN line=%d\n", completed,
            names[static_cast<unsigned>(kind)], line);
    } else if (kind == TestFailure::GUARD && error >= 0 && error <= 4095) {
        std::fprintf(stderr, "PRIVATE_MODE_GUARD_FAILED completed=%d class=%s errno=%d line=UNKNOWN\n", completed,
            names[static_cast<unsigned>(kind)], error);
    } else {
        std::fprintf(stderr, "PRIVATE_MODE_GUARD_FAILED completed=%d class=%s errno=UNKNOWN line=UNKNOWN\n", completed,
            names[static_cast<unsigned>(kind)]);
    }
    return 1;
}
}

/**
 * The standalone entry executes a fixed finite case set and outputs only the pass count or a fixed failure code,
 * accepts no arguments, and starts no subprocesses; any unexpected exception immediately terminates the remaining cases
 * and preserves the current temporary objects, and continuous integration rejects treating a partial pass as acceptance
 * based on this.
 */
int main() {
    int passed = 0;
    try {
        for (mode_t mode : {0644, 0660, 0444, 0741, 0600}) { validMode(mode); ++passed; }
        for (int kind = 0; kind < 7; ++kind) { invalidMember(kind); ++passed; }
        for (int kind = 0; kind < 3; ++kind) { invalidParent(kind); ++passed; }
        for (int kind = 0; kind < 4; ++kind) { replacement(kind); ++passed; }
        for (int kind = 0; kind < 3; ++kind) { exceptionCleanup(kind); ++passed; }
        std::printf("PRIVATE_MODE_GUARD_PASS %d\n", passed);
        return 0;
    } catch (const AssertionFailure &failure) {
        return failureDiagnostic(passed, TestFailure::ASSERTION, -1, failure.line);
    } catch (const PrivateModeFailure &failure) {
        return failureDiagnostic(passed, TestFailure::GUARD, failure.error);
    } catch (const std::runtime_error &) {
        return failureDiagnostic(passed, TestFailure::RUNTIME);
    } catch (const std::exception &) {
        return failureDiagnostic(passed, TestFailure::STANDARD);
    } catch (...) {
        return failureDiagnostic(passed, TestFailure::UNKNOWN);
    }
}
