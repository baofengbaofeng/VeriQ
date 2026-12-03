/**
 * This test compilation unit pauses the session thread after the real response write, observing the window where close
 * performs a real cancel on the same thread while no synchronous I/O exists yet; it retains the production read/write
 * and close algorithms, and the production addon contains no wrapper or test event and is not claimed to be
 * byte-identical to the other binary.
 */
#include "windows-schedule.h"
#include <napi.h>
#include <atomic>
#include <memory>
#include <thread>
#include <mutex>
#include <deque>

namespace veriq_test {
/**
 * The three private events serve only a single response session of one independent Agent, and the real thread identity
 * is saved together with the published state; a random nonce after the fixed endpoint prefix binds the test
 * controller, and capability is not obtained from the global environment nor are arbitrary event names exposed.
 */
struct ResponseSchedule {
    veriq::Handle ready, missed, release;
    DWORD threadId = GetCurrentThreadId();
    explicit ResponseSchedule(const std::wstring& nonce) : ready(scheduleEvent(nonce, L"response-ready")),
        missed(scheduleEvent(nonce, L"close-missed")), release(scheduleEvent(nonce, L"response-release")) {}
};
static std::atomic<ResponseSchedule*> responseSchedule{nullptr};
/**
 * This gate is entered only after the original algorithm completes the real response write, and test state lives until
 * module unload to cover close-thread observation; failure to receive an explicit release within five seconds must
 * fail, and a timeout is not treated as a reproduced cancellation window or a substitute for the next real system
 * call.
 */
static void responseWritten(const std::wstring& name) {
    const std::wstring prefix = L"\\\\.\\pipe\\veriq-close-";
    veriq::require(name.rfind(prefix, 0) == 0, "NATIVE_TEST_ENDPOINT_INVALID");
    static ResponseSchedule state(name.substr(prefix.size()));
    ResponseSchedule* expected = nullptr;
    veriq::require(responseSchedule.compare_exchange_strong(expected, &state), "NATIVE_TEST_SESSION_REPEATED");
    veriq::require(SetEvent(state.ready.value) != 0, "NATIVE_TEST_READY_FAILED");
    veriq::require(WaitForSingleObject(state.release.value, 5000) == WAIT_OBJECT_0,
        "NATIVE_TEST_RESPONSE_GATE_TIMEOUT");
}
/**
 * The wrapper always calls the real cancel interface and records the stage only when the target is exactly the paused
 * response thread and the kernel returns ERROR_NOT_FOUND; it then restores the original error code, without forging
 * cancellation success or allowing another thread or another failure to satisfy the test precondition.
 */
static BOOL cancelSynchronousIo(HANDLE thread) {
    const BOOL result = ::CancelSynchronousIo(thread);
    const DWORD error = GetLastError();
    auto* state = responseSchedule.load();
    if (state && !result && error == ERROR_NOT_FOUND && GetThreadId(thread) == state->threadId)
        veriq::require(SetEvent(state->missed.value) != 0, "NATIVE_TEST_CANCEL_OBSERVATION_FAILED");
    SetLastError(error);
    return result;
}
}

#define VERIQ_TEST_RESPONSE_WRITTEN veriq_test::responseWritten
#define CancelSynchronousIo veriq_test::cancelSynchronousIo
#include "../../native/windows-addon.cc"
#undef CancelSynchronousIo
#undef VERIQ_TEST_RESPONSE_WRITTEN
