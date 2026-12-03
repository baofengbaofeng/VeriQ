/**
 * This header is used only by native test targets that are disabled by default; test events follow the real
 * current-user SID private ACL and a random nonce. Neither the production guardian nor the addon includes this file,
 * and the tests do not depend on global environment switches or add scheduling authority to ordinary product
 * interfaces.
 */
#pragma once
#include "../../native/windows-common.h"

namespace veriq_test {
/**
 * Each test stage allows only a fixed name bound to this run's random nonce and re-verifies the real private ACL after
 * creation or opening; handle ownership is held by RAII, and another user's object or an event preempted into
 * non-private state cannot be used for the scheduling handshake.
 */
inline veriq::Handle scheduleEvent(const std::wstring& nonce, const std::wstring& phase) {
    veriq::require(nonce.size() == 36 && nonce.find_first_not_of(L"0123456789abcdef-") == std::wstring::npos,
        "NATIVE_TEST_NONCE_INVALID");
    veriq::require(phase == L"read-ready" || phase == L"cancel-missed" || phase == L"read-release" ||
        phase == L"response-ready" || phase == L"close-missed"
            || phase == L"response-release", "NATIVE_TEST_PHASE_INVALID");
    veriq::PrivateSecurity security;
    const auto name = L"Local\\VeriQ-test-schedule-" + nonce + L"-" + phase;
    veriq::Handle event(CreateEventW(&security.attributes, TRUE, FALSE, name.c_str()));
    veriq::require(event.valid(), "NATIVE_TEST_EVENT_FAILED");
    veriq::verifyPrivate(event.value, SE_KERNEL_OBJECT);
    return event;
}
}
