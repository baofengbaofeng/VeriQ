/**
 * The test compilation unit pauses the next control ReadFile only after the real START has been read, retaining the
 * production guardian's original loop algorithm and calling real Win32 APIs; it differs from the production binary,
 * and the formal target will not include these wrappers or test events.
 */
#include "windows-schedule.h"
#include <atomic>
#include <mutex>
#include <thread>
#include <iostream>

namespace veriq_test {
/**
 * Scheduling state belongs only to one independent test guardian, the control thread separately records read commands,
 * and the main thread reads only the atomic thread identity; the three private events respectively prove arrival before
 * the read, a real cancel miss, and explicit release, and a delay or timeout is not treated as having passed the target
 * window.
 */
struct Schedule {
    std::string token, line;
    veriq::Handle ready, missed, release;
    std::atomic<DWORD> controlId{0};
    bool armed = false, gated = false;
    /**
     * The three stage handles are created with a private ACL before entering the original production entry, and the
     * nonce comes from that formal startup argument and stays constant; the state object lives until the production
     * entry returns, so the control thread and cancellation observation never reference a destroyed test event.
     */
    explicit Schedule(const std::wstring& nonce) : token(veriq::utf8(nonce)), ready(scheduleEvent(nonce,
        L"read-ready")),
        missed(scheduleEvent(nonce, L"cancel-missed")), release(scheduleEvent(nonce, L"read-release")) {}
};
static Schedule* schedule = nullptr;
/**
 * The wrapper runs only after the original while loop's closed check, and blocks the next real control read only after
 * the complete START command has actually been read; after the bounded test gate releases it still calls the native
 * ReadFile, and it must not return forged bytes or skip real EOF and drain behavior.
 */
static BOOL readFile(HANDLE handle, LPVOID buffer, DWORD size, LPDWORD count, LPOVERLAPPED overlap) {
    if (handle != GetStdHandle(STD_INPUT_HANDLE)) return ::ReadFile(handle, buffer, size, count, overlap);
    schedule->controlId = GetCurrentThreadId();
    if (schedule->armed && !schedule->gated) {
        schedule->gated = true;
        veriq::require(SetEvent(schedule->ready.value) != 0, "NATIVE_TEST_READY_FAILED");
        veriq::require(WaitForSingleObject(schedule->release.value, 5000) == WAIT_OBJECT_0,
            "NATIVE_TEST_READ_GATE_TIMEOUT");
    }
    const BOOL result = ::ReadFile(handle, buffer, size, count, overlap);
    const DWORD error = GetLastError();
    if (result && count && *count == 1) {
        const auto byte = *static_cast<char*>(buffer);
        if (byte == '\n') {
            if (schedule->line == "START " + schedule->token) schedule->armed = true;
            schedule->line.clear();
        } else {
            veriq::require(schedule->line.size() < 128, "NATIVE_TEST_CONTROL_LIMIT");
            schedule->line += byte;
        }
    }
    SetLastError(error);
    return result;
}
/**
 * The cancel wrapper observes only ERROR_NOT_FOUND returned by the real API for the recorded control thread, and
 * another thread or a successful cancel cannot satisfy the test handshake; after the extra event operation it restores
 * the original thread error code so the production algorithm sees the genuine system return rather than a forged test
 * result.
 */
static BOOL cancelSynchronousIo(HANDLE thread) {
    const BOOL result = ::CancelSynchronousIo(thread);
    const DWORD error = GetLastError();
    if (!result && error == ERROR_NOT_FOUND && GetThreadId(thread) == schedule->controlId)
        veriq::require(SetEvent(schedule->missed.value) != 0, "NATIVE_TEST_CANCEL_OBSERVATION_FAILED");
    SetLastError(error);
    return result;
}
}

#define ReadFile veriq_test::readFile
#define CancelSynchronousIo veriq_test::cancelSynchronousIo
#define wmain scheduledGuardianMain
#include "../../native/windows-guardian.cc"
#undef wmain
#undef CancelSynchronousIo
#undef ReadFile

/**
 * The test entry creates this run's scheduling state only from the nonce argument already present in the formal startup
 * protocol, then calls the entry generated from the same guardian source; it reads no environment authorization switch,
 * all test events close with that process's real thread end, and an exception still surfaces through a failure exit
 * code.
 */
int wmain(int argc, wchar_t** argv) {
    try {
        veriq::require(argc >= 4, "NATIVE_TEST_ARGUMENTS_INVALID");
        veriq_test::Schedule state(argv[2]);
        veriq_test::schedule = &state;
        return scheduledGuardianMain(argc, argv);
    } catch (const std::exception& error) {
        std::cerr << error.what() << std::endl;
        return 126;
    }
}
