/**
 * This test compilation unit, disabled by default, injects a standard thread-construction exception after the real
 * first-instance pipe and TSFN have been allocated, to observe real resource cleanup; it is not evidence of natural
 * system resource exhaustion, the production addon build does not define this macro, and there is no runtime fault
 * switch or extra export.
 */
#include <system_error>

/**
 * The fault is located precisely in the window where the listener thread has not been created but the callback
 * already exists, and its exception type matches a standard thread-resource-unavailable failure; a fixed marker only
 * lets the test confirm that this path was actually reached, without forging a HANDLE, success receipt, callback
 * release, or normal process exit.
 */
static void failPipeListener() {
    throw std::system_error(std::make_error_code(std::errc::resource_unavailable_try_again),
        "NATIVE_TEST_THREAD_CREATION_FAILURE");
}
#define VERIQ_TEST_FAIL_PIPE_LISTENER failPipeListener
#include "../../native/windows-addon.cc"
#undef VERIQ_TEST_FAIL_PIPE_LISTENER
