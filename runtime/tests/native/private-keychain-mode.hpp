/**
 * This guard is used only for newly created dedicated test keychains, tightening fixed member permissions while holding
 * directory and file descriptors and verifying named identity; it does not handle production storage, ACLs, or bypass
 * files, nor does it claim that repeated POSIX observations can defend against concurrent replacement by the same UID.
 */
#pragma once
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <cerrno>
#include <stdexcept>
#include <string>
#include <utility>

namespace veriq::test {
/**
 * The failure object stores only the errno read immediately after the failing system call, and a pure policy exclusion
 * uses zero to indicate no system error; the fixed exception text carries no path, mode, or identity, so the controller
 * can pass a non-zero number to existing bounded diagnostics without leaking file information.
 */
struct PrivateModeFailure : std::runtime_error {
    const int error;
    /**
     * The constructor receives the error number already saved at the call site, and the standard exception text is
     * always a fixed English identifier; even if construction requires allocating memory, it does not re-read a
     * possibly changed errno or write a number left over from the previous successful call into this failure.
     */
    explicit PrivateModeFailure(int value) : std::runtime_error("PRIVATE_KEYCHAIN_MODE_REFUSED"), error(value) {}
};

/**
 * The staged object separates directory binding, file binding, permission establishment, and final identity
 * verification so the real controller can call them after existing creation and path validation; the fixed member name
 * does not come from the request, and the expected UID is read from the controller's native identity and held constant.
 */
class PrivateKeychainMode {
    /**
     * Descriptors are held only inside the guard and are not copyable, and a slot never re-adopts the same number after
     * being taken; destructor release and explicit successful close share a single consume operation, so a retry after
     * an interrupted close cannot mistakenly close another object that later reused the number.
     */
    class Descriptor {
        int value = -1;
    public:
        /**
         * An empty descriptor starts from an invalid slot, and the binding function hands over the actual number only
         * after the system open succeeds; default construction performs no file operation, so a subsequent
         * construction exception cannot produce a resource whose ownership was never registered or that the outer
         * layer must guess how to release.
         */
        Descriptor() = default;
        Descriptor(const Descriptor &) = delete;
        Descriptor &operator=(const Descriptor &) = delete;
        /**
         * During exception unwinding, only make a best effort to close the one descriptor it still holds, preserve the
         * errno from before entering the destructor, and throw no new exception; an earlier attribute or permission
         * rejection therefore remains the primary error, and a close failure does not replace it or induce reuse of the
         * same number.
         */
        ~Descriptor() noexcept {
            const int saved = errno;
            (void)closeOnce();
            errno = saved;
        }
        /**
         * get returns only the current internal slot for fixed system calls, does not transfer close responsibility,
         * and does not let the caller specify an arbitrary number; the object stays valid in the phase machine until
         * the final close, so attribute queries always target the same held object bound earlier.
         */
        int get() const noexcept { return value; }
        /**
         * take is called exactly once by the binding phase that completes the open checks, and the phase machine
         * prevents repeated binding from overwriting a still-valid slot; the assignment itself throws no exception,
         * ensuring there is no extra operation between a successful open and the resource entering scoped ownership
         * that could lose the descriptor.
         */
        void take(int fd) noexcept { value = fd; }
        /**
         * The single close invalidates the slot before entering the kernel, and the caller decides whether the return
         * value and immediate errno are used to reject the success path; even if EINTR makes the system close state
         * uncertain, it never retries or lets the destructor close again a number that may have been reused.
         */
        int closeOnce() noexcept {
            const int fd = value;
            value = -1;
            return fd >= 0 ? ::close(fd) : 0;
        }
    };
    Descriptor directoryFd, fileFd;
    const std::string directory;
    const uid_t owner;
    struct stat boundDirectory {}, boundFile {};
    mode_t target = 0;
    int phase = 0;
    static constexpr const char *member = "owned.keychain-db";

    static void require(bool valid) { if (!valid) throw PrivateModeFailure(0); }
    static void checked(int result) {
        if (result < 0) { const int error = errno; throw PrivateModeFailure(error); }
    }
    static bool identity(const struct stat &left, const struct stat &right) {
        return left.st_dev == right.st_dev && left.st_ino == right.st_ino;
    }
    void privateDirectory(const struct stat &value) const {
        require(S_ISDIR(value.st_mode) && value.st_uid == owner && (value.st_mode & 07777) == 0700);
    }
    void regularFile(const struct stat &value) const {
        require(S_ISREG(value.st_mode) && value.st_uid == owner && value.st_nlink == 1 && !(value.st_mode & 07000));
    }
    void sameFile(const struct stat &value, mode_t mode) const {
        regularFile(value);
        require(identity(value, boundFile) && (value.st_mode & 07777) == mode);
    }
    /**
     * Every directory recheck queries both the already-held descriptor and the original name without following the
     * final link, and both must still be the bound private directory; it does not repair permissions or substitute
     * paths, and any identity or permission change observed rejects subsequent file operations.
     */
    void verifyDirectory() const {
        struct stat held {}, named {};
        checked(fstat(directoryFd.get(), &held));
        privateDirectory(held);
        require(identity(held, boundDirectory));
        checked(lstat(directory.c_str(), &named));
        privateDirectory(named);
        require(identity(named, boundDirectory));
    }
    /**
     * The file recheck observes the held object and the fixed name under the directory descriptor separately, comparing
     * single link, type, owner, identity, and complete permission bits; timestamps do not participate in identity
     * equality judgment, because a legitimate fchmod inherently changes file metadata times.
     */
    void verifyFile(mode_t mode) const {
        struct stat held {}, named {};
        checked(fstat(fileFd.get(), &held));
        sameFile(held, mode);
        checked(fstatat(directoryFd.get(), member, &named, AT_SYMLINK_NOFOLLOW));
        sameFile(named, mode);
    }
public:
    /**
     * Construction only stores the directory already generated by the controller and the expected UID taken from the
     * current native identity, and performs no file operation or accepts member selection; directory opening is
     * deferred to the explicit diagnostic phase, keeping construction failure and system call failure in their
     * respective original exception propagation boundaries.
     */
    PrivateKeychainMode(std::string path, uid_t expectedOwner) : directory(std::move(path)), owner(expectedOwner) {}
    PrivateKeychainMode(const PrivateKeychainMode &) = delete;
    PrivateKeychainMode &operator=(const PrivateKeychainMode &) = delete;

    /**
     * Directory binding occurs after mkdtemp and before Security creation, and nofollow and directory flags prevent
     * accepting a final symbolic link or regular file; the obtained descriptor immediately enters scoped ownership, and
     * any subsequent attribute rejection triggers a single close during exception unwinding.
     */
    void bindDirectory() {
        require(phase == 0);
        const int fd = open(directory.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        checked(fd);
        directoryFd.take(fd);
        checked(fstat(fd, &boundDirectory));
        privateDirectory(boundDirectory);
        verifyDirectory();
        phase = 1;
    }
    /**
     * File binding is called only after the original creation succeeds and exact path validation succeeds; it first
     * checks the non-followed entry under the directory anchor and then opens it read-only. The nonblocking flag
     * prevents blocking when replaced by a FIFO, and the identity and permissions after opening must exactly match the
     * earlier entry.
     */
    void bindFile() {
        require(phase == 1);
        verifyDirectory();
        checked(fstatat(directoryFd.get(), member, &boundFile, AT_SYMLINK_NOFOLLOW));
        regularFile(boundFile);
        const int fd = openat(directoryFd.get(), member, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
        checked(fd);
        fileFd.take(fd);
        verifyFile(boundFile.st_mode & 07777);
        target = boundFile.st_mode & 0700;
        phase = 2;
    }
    /**
     * Permission establishment immediately follows the re-verification of the parent directory and member, and performs
     * fchmod exactly once on the already-held file descriptor; the target takes the observed owner bits and only
     * removes group and other user permissions, an already-private file is left unchanged, and failure does not fall
     * back to path chmod or retry.
     */
    void establishMode() {
        require(phase == 2);
        verifyDirectory();
        verifyFile(boundFile.st_mode & 07777);
        if ((boundFile.st_mode & 0077) != 0) checked(fchmod(fileFd.get(), target));
        phase = 3;
    }
    /**
     * After modification, recheck the held file, the fixed member in the directory, and the original parent directory
     * name, and permissions must exactly equal the target rather than only checking the private bits; passing still
     * requires the controller to execute the existing independent lstat short-circuit chain, and this guard cannot
     * replace that final postcondition.
     */
    void verifyIdentity() {
        require(phase == 3);
        verifyFile(target);
        verifyDirectory();
        phase = 4;
    }
    /**
     * The normal path explicitly closes both descriptors after the controller's final attribute check, and any close
     * error causes creation to be rejected while preserving the first immediate errno; the slot is invalidated before
     * close to forbid EINTR retry or repeated close, and destructor on the exception path does not overwrite an
     * existing primary error.
     */
    void close() {
        require(phase == 4);
        int error = 0;
        if (fileFd.closeOnce() < 0) error = errno;
        if (directoryFd.closeOnce() < 0 && error == 0) error = errno;
        phase = 5;
        if (error != 0) { errno = error; throw PrivateModeFailure(error); }
    }
};
}
