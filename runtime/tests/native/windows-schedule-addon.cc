/**
 * This standalone test addon only provides private event waits for fixed phases and read-gate or response-gate release,
 * and does not modify the official addon's exports or state; the wait runs on a Node worker thread and must fail after
 * five seconds, and test scheduling must not block JavaScript cleanup timers or fake a successful phase.
 */
#include "windows-schedule.h"
#include <napi.h>
#include <memory>

/**
 * The wait object independently holds this test event until the actual system wait completes, and success must come
 * from the event being signaled rather than a Promise timer; close or timeout both return as an exception, the event
 * handle is released with the object, and no shared global state is kept across tests.
 */
class WaitPhase : public Napi::AsyncWorker {
    Napi::Promise::Deferred deferred;
    veriq::Handle event;
public:
    /**
     * At construction, first acquire the fixed test event by the current SID and random nonce, then create the sole
     * handle owner for the wait task; any permission or event-name error fails before queueing, and must not switch to
     * a publicly named object or an alternative notification that succeeds unconditionally.
     */
    WaitPhase(Napi::Env env, const std::wstring& nonce, const std::wstring& phase) : Napi::AsyncWorker(env),
        deferred(Napi::Promise::Deferred::New(env)), event(veriq_test::scheduleEvent(nonce, phase)) {}
    /**
     * The returned Promise is completed only by the result of this actual event wait, and the caller drives controlled
     * reads from it rather than guessing thread position through arbitrary delays; the HANDLE is not exposed here, and
     * JavaScript may not choose an arbitrary process or event name.
     */
    Napi::Promise promise() { return deferred.Promise(); }
    /**
     * The background wait keeps the existing five-second test cleanup budget and records a fixed error when the actual
     * kernel has not signaled the phase; no retries are added and no deadline is extended, to avoid misreporting a run
     * that never triggered the cancellation window as successful native behavior evidence.
     */
    void Execute() override {
        const DWORD result = WaitForSingleObject(event.value, 5000);
        if (result == WAIT_TIMEOUT) SetError("NATIVE_TEST_PHASE_TIMEOUT");
        else if (result != WAIT_OBJECT_0) SetError("NATIVE_TEST_PHASE_WAIT_FAILED");
    }
    /**
     * The phase-completion notification is fulfilled only after Execute has confirmed the target event is signaled, and
     * the return value contains no test nonce, SID, or underlying handle; the business side must still independently
     * verify the real stop receipt and matching disk drain proof, and scheduling success is not a substitute.
     */
    void OnOK() override { deferred.Resolve(Env().Undefined()); }
    /**
     * When the native phase does not receive the real event signal, reject the original Promise and preserve the error
     * for the test aggregator, and must not silently swallow the wait failure; subsequent cleanup is still completed
     * by the test restoring the original log and closing the control flow it actually owns, and unknown states retain
     * evidence.
     */
    void OnError(const Napi::Error& error) override { deferred.Reject(error.Value()); }
};
/**
 * The test wait entry accepts only fixed event phases and this UUID, and argument validation and the private ACL
 * complete at the real native boundary; the official addon has no such function at all, so a test call failure rejects
 * the current operation without changing the guardian's production protocol.
 */
static Napi::Value waitPhase(const Napi::CallbackInfo& info) {
    try {
        veriq::require(info.Length() == 2 && info[0].IsString() && info[1].IsString(), "NATIVE_TEST_WAIT_INVALID");
        auto operation = std::make_unique<WaitPhase>(info.Env(), veriq::wide(info[0].As<Napi::String>().Utf8Value()),
            veriq::wide(info[1].As<Napi::String>().Utf8Value()));
        auto promise = operation->promise();
        operation->Queue();
        operation.release();
        return promise;
    } catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * Read-gate release only sets the fixed private test event with the same random nonce, and after the call closes the
 * local handle while the guardian retains the waiting end; repeated cleanup release terminates no process, and cannot
 * be treated as drain proof or used to skip original-log identity verification.
 */
static Napi::Value releaseRead(const Napi::CallbackInfo& info) {
    try {
        veriq::require(info.Length() == 1 && info[0].IsString(), "NATIVE_TEST_RELEASE_INVALID");
        auto event = veriq_test::scheduleEvent(veriq::wide(info[0].As<Napi::String>().Utf8Value()), L"read-release");
        veriq::require(SetEvent(event.value) != 0, "NATIVE_TEST_RELEASE_FAILED");
        return info.Env().Undefined();
    } catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * The response gate is released only by the test controller holding that random nonce, and setting the event itself
 * does not close client or server resources; cleanup must still independently confirm the actual file descriptor close
 * and host exit, and repeated release cannot replace completion proof for any product resource.
 */
static Napi::Value releaseResponse(const Napi::CallbackInfo& info) {
    try {
        veriq::require(info.Length() == 1 && info[0].IsString(), "NATIVE_TEST_RELEASE_INVALID");
        auto event = veriq_test::scheduleEvent(veriq::wide(info[0].As<Napi::String>().Utf8Value()),
            L"response-release");
        veriq::require(SetEvent(event.value) != 0, "NATIVE_TEST_RELEASE_FAILED");
        return info.Env().Undefined();
    } catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * Module registration occurs only in the explicitly built test addon, and exports are limited to waiting for fixed
 * phases and releasing the fixed read gate or response gate; the normal product module is still built independently
 * from the original windows-addon source, and scheduling control must not be enabled just because a test file was
 * installed.
 */
static Napi::Object initialize(Napi::Env env, Napi::Object exports) {
    exports.Set("waitPhase", Napi::Function::New(env, waitPhase));
    exports.Set("releaseRead", Napi::Function::New(env, releaseRead));
    exports.Set("releaseResponse", Napi::Function::New(env, releaseResponse));
    return exports;
}
NODE_API_MODULE(veriq_test_schedule, initialize)
