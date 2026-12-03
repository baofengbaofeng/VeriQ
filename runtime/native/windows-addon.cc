/**
 * The Windows Node-API adapter exposes only local private pipes, current-user ACL, and exact process
 * identity operations. Blocking kernel I/O runs on worker threads, the close event cancels all
 * overlapped requests, and JavaScript callbacks are delivered through a thread-safe queue with a
 * bounded lifetime.
 */
#include "windows-common.h"
#include "windows-files.h"
#include "windows-journal-files.h"
#include "windows-retention-files.h"
#include <napi.h>
#include <atomic>
#include <memory>
#include <thread>
#include <mutex>
#include <deque>

using namespace veriq;
/**
 * Pipe diagnostics keep only the most recent sixty-four fixed-phase events and fixed error codes, and
 * system return codes are captured at the failing call. The diagnostic queue contains no endpoint,
 * nonce, SID, frame content, or dynamic exception text, is cleared after reading, and cannot affect
 * existing authorization checks and fail-closed paths.
 */
struct PipeDiagnostic { const char* phase; std::string code; DWORD win32; DWORD checks; };
static std::mutex diagnosticMutex;
static std::deque<PipeDiagnostic> diagnostics;
static void recordFailure(const char* phase, const char* code, DWORD win32 = 0, DWORD checks = 0) noexcept {
    try {
        PipeDiagnostic record{phase, code, win32, checks};
        std::lock_guard<std::mutex> lock(diagnosticMutex);
        if (diagnostics.size() == 64) diagnostics.pop_front();
        diagnostics.push_back(std::move(record));
    } catch (...) {}
}
static void recordFailure(const char* phase, const NativeFailure& error) noexcept {
    recordFailure(phase, error.what(), error.win32, error.checks);
}
static void recordPhase(const char* phase) noexcept {
    recordFailure(phase, "NATIVE_PIPE_PHASE");
}
static std::wstring pipeName(const std::string& name) {
    require(name.rfind("\\\\.\\pipe\\veriq-", 0) == 0 && name.size() <= 180 &&
        name.substr(15).find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-") == std::string::npos,
        "NATIVE_PIPE_NAME_INVALID");
    return wide(name);
}
static DWORD transfer(HANDLE pipe, HANDLE stopped, void* buffer, DWORD size, bool writing, DWORD timeout) {
    Handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    require(event.valid(), "NATIVE_IO_EVENT_FAILED");
    OVERLAPPED operation{}; operation.hEvent = event.value;
    DWORD count = 0;
    BOOL ok = writing ? WriteFile(pipe, buffer, size, &count, &operation) : ReadFile(pipe, buffer, size, &count,
        &operation);
    const DWORD submittedError = ok ? ERROR_SUCCESS : GetLastError();
    if (!ok && submittedError != ERROR_IO_PENDING) throw NativeFailure("NATIVE_PIPE_IO_FAILED", submittedError);
    if (!ok) {
        HANDLE waits[] = {stopped, event.value};
        DWORD waited = WaitForMultipleObjects(2, waits, FALSE, timeout);
        const DWORD waitError = waited == WAIT_FAILED ? GetLastError() : ERROR_SUCCESS;
        if (waited != WAIT_OBJECT_0 + 1) {
            CancelIoEx(pipe, &operation);
            GetOverlappedResult(pipe, &operation, &count, TRUE);
            throw NativeFailure(waited == WAIT_TIMEOUT ? "NATIVE_PIPE_TIMEOUT" : "NATIVE_PIPE_CLOSED", waitError);
        }
        requireWin32(GetOverlappedResult(pipe, &operation, &count, FALSE) != 0, "NATIVE_PIPE_IO_FAILED");
    }
    require(count > 0, "NATIVE_PIPE_EMPTY");
    return count;
}
static std::string readFrame(HANDLE pipe, HANDLE stopped, size_t limit, DWORD timeout) {
    std::string result;
    const auto deadline = GetTickCount64() + timeout;
    for (;;) {
        auto now = GetTickCount64();
        require(now < deadline, "NATIVE_PIPE_TIMEOUT");
        char bytes[4096];
        DWORD count = transfer(pipe, stopped, bytes, sizeof(bytes), false, static_cast<DWORD>(deadline - now));
        require(result.size() + count <= limit, "NATIVE_PIPE_LIMIT");
        result.append(bytes, count);
        const auto end = result.find('\n');
        if (end != std::string::npos) {
            require(end == result.size() - 1, "NATIVE_PIPE_FRAME_INVALID");
            wide(result);
            return result;
        }
    }
}
static void writeFrame(HANDLE pipe, HANDLE stopped, const std::string& bytes, DWORD timeout) {
    size_t offset = 0;
    const auto deadline = GetTickCount64() + timeout;
    while (offset < bytes.size()) {
        auto now = GetTickCount64();
        require(now < deadline, "NATIVE_PIPE_TIMEOUT");
        offset += transfer(pipe, stopped, const_cast<char*>(bytes.data() + offset),
            static_cast<DWORD>(bytes.size() - offset), true, static_cast<DWORD>(deadline - now));
    }
}
static void verifyPeer(HANDLE pipe, bool server) {
    ULONG pid = 0;
    requireWin32((server ? GetNamedPipeClientProcessId(pipe, &pid) : GetNamedPipeServerProcessId(pipe, &pid)) != 0,
        "NATIVE_PIPE_PEER_UNKNOWN");
    Handle peer(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid));
    requireWin32(peer.valid(), "NATIVE_PIPE_PEER_OPEN_FAILED");
    require(WaitForSingleObject(peer.value, 0) == WAIT_TIMEOUT && processSid(peer.value) == currentSid(),
        "NATIVE_PIPE_PEER_REJECTED");
    verifyPrivate(pipe);
}
/**
 * After writing completes, the pipe is kept until the client reads the complete response and closes
 * its own connection, using an existing bounded overlapped read to observe a real pipe break. A stop
 * event also cancels that operation even if it arrives before commit; extra request bytes and other
 * errors are rejected, and the code no longer relies on a single cancellation from a synchronous
 * flush thread.
 */
static void awaitResponseClose(HANDLE pipe, HANDLE stopped) {
    char extra = 0;
    try {
        transfer(pipe, stopped, &extra, 1, false, 5000);
    } catch (const NativeFailure& error) {
        if (error.win32 == ERROR_BROKEN_PIPE && std::string(error.what()) == "NATIVE_PIPE_IO_FAILED") return;
        throw;
    }
    throw NativeFailure("NATIVE_PIPE_FRAME_INVALID");
}
struct Session {
    Handle pipe;
    Handle answered{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    std::mutex mutex;
    std::string request, response;
    std::atomic<bool> finished{false};
    explicit Session(HANDLE handle) : pipe(handle) { require(answered.valid(), "NATIVE_RESPONSE_EVENT_FAILED"); }
};
/**
 * The private server obtains the unique first instance at construction, and later listening handles
 * are created before the old instance is released, preventing an ownerless name window. Concurrent
 * connection count and callback queue both have fixed caps, completed threads are reclaimed one at a
 * time, and the thread-safe callback reference is released only after close.
 */
class PipeServer : public Napi::ObjectWrap<PipeServer> {
    Handle stopped{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    Napi::ThreadSafeFunction callback;
    bool callbackOwned = false;
    std::thread listener;
    struct Client { std::shared_ptr<Session> session; std::thread thread; };
    std::vector<Client> clients;
    std::atomic<unsigned> active{0};
    std::atomic<bool> closed{false};
    std::wstring name;
    Handle first;
    HANDLE create(bool initial) {
        PrivateSecurity security;
        HANDLE handle = CreateNamedPipeW(name.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED |
            (initial ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0), PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT |
                PIPE_REJECT_REMOTE_CLIENTS,
            32, 65536, 65536, 0, &security.attributes);
        requireWin32(handle != INVALID_HANDLE_VALUE, "NATIVE_PIPE_LISTEN_FAILED");
        return handle;
    }
    void serve(std::shared_ptr<Session> session) {
        const char* phase = "server.verifyPeer";
        try {
            recordPhase("server.session.started");
            verifyPeer(session->pipe.value, true);
            recordPhase("server.verifyPeer.complete");
            phase = "server.readFrame";
            session->request = readFrame(session->pipe.value, stopped.value, 65536, 5000);
            recordPhase("server.readFrame.complete");
            phase = "server.dispatch";
            auto* delivery = new std::shared_ptr<Session>(session);
            auto queued = callback.NonBlockingCall(delivery, [](Napi::Env env, Napi::Function receive,
                std::shared_ptr<Session>* value) {
                std::unique_ptr<std::shared_ptr<Session>> data(value);
                auto state = *data;
                if (!env || !receive || state->finished) return;
                auto reply = Napi::Function::New(env, [state](const Napi::CallbackInfo& info) {
                    try {
                        require(info.Length() == 1 && info[0].IsString(), "NATIVE_RESPONSE_INVALID");
                        auto response = info[0].As<Napi::String>().Utf8Value();
                        require(response.size() <= 32 * 1024 * 1024 && !response.empty() && response.back() == '\n',
                            "NATIVE_RESPONSE_LIMIT");
                        std::lock_guard<std::mutex> lock(state->mutex);
                        if (state->finished || !state->response.empty()) return;
                        state->response = std::move(response);
                        SetEvent(state->answered.value);
                    } catch (const std::exception& error) { Napi::Error::New(info.Env(),
                        error.what()).ThrowAsJavaScriptException(); }
                });
                receive.Call({Napi::String::New(env, state->request), reply});
            });
            if (queued != napi_ok) { delete delivery; throw NativeFailure("NATIVE_PIPE_CALLBACK_CLOSED"); }
            recordPhase("server.dispatch.queued");
            phase = "server.awaitResponse";
            HANDLE waits[] = {stopped.value, session->answered.value};
            require(WaitForMultipleObjects(2, waits, FALSE, 60000) == WAIT_OBJECT_0 + 1,
                "NATIVE_PIPE_RESPONSE_TIMEOUT");
            recordPhase("server.response.ready");
            std::string response;
            { std::lock_guard<std::mutex> lock(session->mutex); response = session->response; }
            phase = "server.writeFrame";
            writeFrame(session->pipe.value, stopped.value, response, 5000);
            recordPhase("server.writeFrame.complete");
            /**
             * The standalone test build may control session-thread scheduling after the actual
             * response enters the pipe, to observe the real window in which close cancellation precedes
             * the next system call. The official target does not define this macro, generates no test
             * call, and exposes no environment variable or ordinary export to enable it.
             */
#ifdef VERIQ_TEST_RESPONSE_WRITTEN
            VERIQ_TEST_RESPONSE_WRITTEN(name);
#endif
            phase = "server.awaitResponseClose";
            awaitResponseClose(session->pipe.value, stopped.value);
            recordPhase("server.awaitResponseClose.complete");
        } catch (const NativeFailure& error) { recordFailure(phase, error); }
        catch (const std::exception&) { recordFailure(phase, "NATIVE_UNEXPECTED_EXCEPTION"); }
        catch (...) { recordFailure(phase, "NATIVE_UNKNOWN_EXCEPTION"); }
        session->finished = true;
        CancelIoEx(session->pipe.value, nullptr);
        recordPhase("server.disconnect.begin");
        if (DisconnectNamedPipe(session->pipe.value)) recordPhase("server.disconnect.complete");
        else recordFailure("server.disconnect", "NATIVE_PIPE_DISCONNECT_FAILED", GetLastError());
        /**
         * JavaScript may retain an old reply function for a long time, so the session object's shared
         * reference cannot keep occupying the ended pipe instance. After holding the reply mutex it
         * releases the two real handles, ensuring earlier approved replies have finished and a late
         * reply cannot access reclaimed events.
         */
        {
            std::lock_guard<std::mutex> lock(session->mutex);
            Handle completedPipe(std::exchange(session->pipe.value, INVALID_HANDLE_VALUE));
            Handle completedAnswer(std::exchange(session->answered.value, INVALID_HANDLE_VALUE));
        }
        --active;
    }
    void accept() {
        const char* phase = "server.accept";
        try {
            Handle pipe(std::exchange(first.value, INVALID_HANDLE_VALUE));
            while (WaitForSingleObject(stopped.value, 0) == WAIT_TIMEOUT) {
                phase = "server.accept";
                Handle connected(CreateEventW(nullptr, TRUE, FALSE, nullptr));
                require(connected.valid(), "NATIVE_ACCEPT_EVENT_FAILED");
                OVERLAPPED operation{}; operation.hEvent = connected.value;
                BOOL ok = ConnectNamedPipe(pipe.value, &operation);
                DWORD error = ok ? ERROR_SUCCESS : GetLastError();
                if (!ok && error == ERROR_IO_PENDING) {
                    HANDLE waits[] = {stopped.value, connected.value};
                    DWORD result = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
                    DWORD count = 0;
                    if (result != WAIT_OBJECT_0 + 1) {
                        CancelIoEx(pipe.value, &operation);
                        GetOverlappedResult(pipe.value, &operation, &count, TRUE);
                        break;
                    }
                    requireWin32(GetOverlappedResult(pipe.value, &operation, &count, FALSE) != 0,
                        "NATIVE_ACCEPT_FAILED");
                } else if (!ok && error != ERROR_PIPE_CONNECTED) throw NativeFailure("NATIVE_ACCEPT_FAILED", error);
                recordPhase("server.accept.complete");
                for (auto entry = clients.begin(); entry != clients.end();) {
                    if (entry->session->finished) { entry->thread.join(); entry = clients.erase(entry); }
                    else ++entry;
                }
                if (active >= 31) { DisconnectNamedPipe(pipe.value); continue; }
                phase = "server.createNext";
                Handle next(create(false));
                recordPhase("server.createNext.complete");
                phase = "server.startSession";
                auto session = std::make_shared<Session>(std::exchange(pipe.value, INVALID_HANDLE_VALUE));
                ++active;
                clients.push_back({session, std::thread([this, session] { serve(session); })});
                pipe.value = std::exchange(next.value, INVALID_HANDLE_VALUE);
            }
        } catch (const NativeFailure& error) { recordFailure(phase, error); SetEvent(stopped.value); }
        catch (const std::exception&) { recordFailure(phase, "NATIVE_UNEXPECTED_EXCEPTION"); SetEvent(stopped.value); }
        catch (...) { recordFailure(phase, "NATIVE_UNKNOWN_EXCEPTION"); SetEvent(stopped.value); }
    }
    /**
     * Close covers both the normal instance and the failure state where the listening thread was not
     * yet constructed, ending an existing thread first and then releasing the actually obtained TSFN
     * reference and first-instance handle. The callback reference is aborted exactly once, a
     * never-allocated object does not call Abort, and partial construction does not defer resource
     * return to future GC.
     */
    void stop() {
        if (closed.exchange(true)) return;
        if (stopped.valid()) SetEvent(stopped.value);
        if (listener.joinable()) listener.join();
        for (auto& client : clients) if (client.thread.joinable()) {
            CancelSynchronousIo(client.thread.native_handle());
            client.thread.join();
        }
        if (callbackOwned) { callbackOwned = false; callback.Abort(); }
        Handle firstPipe(std::exchange(first.value, INVALID_HANDLE_VALUE));
        Handle stopEvent(std::exchange(stopped.value, INVALID_HANDLE_VALUE));
    }
public:
    /**
     * Before creating the listener, record the actually obtained pipe and thread-safe callback
     * ownership separately; thread construction failure must release them before throwing to
     * JavaScript. Official objects and test injection both go through the same exception cleanup
     * branch, so a not-yet-started thread is not mistaken for never-allocated resources.
     */
    explicit PipeServer(const Napi::CallbackInfo& info) : Napi::ObjectWrap<PipeServer>(info) {
        try {
            require(info.Length() == 2 && info[0].IsString() && info[1].IsFunction(),
                "NATIVE_SERVER_ARGUMENTS_INVALID");
            require(stopped.valid(), "NATIVE_STOP_EVENT_FAILED");
            name = pipeName(info[0].As<Napi::String>().Utf8Value());
            first.value = create(true);
            callback = Napi::ThreadSafeFunction::New(info.Env(), info[1].As<Napi::Function>(), "VeriQ private pipe", 32,
                1);
            callbackOwned = true;
            /**
             * Only the standalone test build injects a listening-thread construction failure after
             * real pipe and callback allocation; ordinary builds do not define this macro or generate
             * fault calls. This phase verifies partial-construction resource release and must not
             * become a runtime environment switch or official module export.
             */
#ifdef VERIQ_TEST_FAIL_PIPE_LISTENER
            VERIQ_TEST_FAIL_PIPE_LISTENER();
#endif
            listener = std::thread([this] { accept(); });
        } catch (const std::exception& error) { stop(); Napi::Error::New(info.Env(),
            error.what()).ThrowAsJavaScriptException(); }
    }
    /**
     * Destruction cannot infer from whether the listening thread is joinable that a TSFN or
     * first-instance pipe was previously allocated; both failed construction and explicitly closed
     * objects enter idempotent cleanup. Already-released handles and callback ownership markers
     * prevent duplicate close and duplicate abort.
     */
    ~PipeServer() { stop(); }
    Napi::Value close(const Napi::CallbackInfo& info) { stop(); return info.Env().Undefined(); }
    static Napi::Function definition(Napi::Env env) {
        return DefineClass(env, "PrivatePipeServer", {InstanceMethod("close", &PipeServer::close)});
    }
};
/**
 * Client requests execute in the Node worker pool and verify the server's real user identity and
 * protected ACL, using independent read/write deadlines and byte budgets. Only one request frame and
 * one response frame are passed; failure returns through Promise rejection without retrying a
 * business command or changing the connection target.
 */
class Request : public Napi::AsyncWorker {
    Napi::Promise::Deferred deferred;
    std::wstring name;
    std::string request, response;
public:
    Request(Napi::Env env, std::wstring path, std::string frame) : Napi::AsyncWorker(env),
        deferred(Napi::Promise::Deferred::New(env)), name(std::move(path)), request(std::move(frame)) {}
    Napi::Promise promise() { return deferred.Promise(); }
    void Execute() override {
        const char* phase = "client.connect";
        try {
            Handle stopped(CreateEventW(nullptr, TRUE, FALSE, nullptr));
            require(stopped.valid(), "NATIVE_STOP_EVENT_FAILED");
            Handle pipe(CreateFileW(name.c_str(), GENERIC_READ | GENERIC_WRITE | READ_CONTROL, 0, nullptr,
                OPEN_EXISTING, FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr));
            requireWin32(pipe.valid(), "NATIVE_PIPE_CONNECT_FAILED");
            recordPhase("client.connect.complete");
            phase = "client.verifyPeer";
            verifyPeer(pipe.value, false);
            recordPhase("client.verifyPeer.complete");
            phase = "client.writeFrame";
            writeFrame(pipe.value, stopped.value, request, 5000);
            recordPhase("client.writeFrame.complete");
            phase = "client.readFrame";
            response = readFrame(pipe.value, stopped.value, 32 * 1024 * 1024, 65000);
            recordPhase("client.readFrame.complete");
        } catch (const NativeFailure& error) { recordFailure(phase, error); SetError(error.what()); }
        catch (const std::exception& error) { recordFailure(phase, "NATIVE_UNEXPECTED_EXCEPTION");
            SetError(error.what()); }
    }
    void OnOK() override { deferred.Resolve(Napi::String::New(Env(), response)); }
    void OnError(const Napi::Error& error) override { deferred.Reject(error.Value()); }
};
static Napi::Value request(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 2 && info[0].IsString() && info[1].IsString(), "NATIVE_REQUEST_INVALID");
        auto name = pipeName(info[0].As<Napi::String>().Utf8Value());
        auto frame = info[1].As<Napi::String>().Utf8Value();
        require(frame.size() <= 65536 && !frame.empty() && frame.back() == '\n', "NATIVE_REQUEST_LIMIT");
        auto* operation = new Request(info.Env(), std::move(name), std::move(frame));
        auto promise = operation->promise(); operation->Queue(); return promise;
    } catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * Process queries keep the opened handle until SID, creation time, and signal state are read, and
 * return null only when the kernel explicitly reports that the PID does not exist. An uncertain state
 * such as access denial must throw and cannot be used to prove an unknown process exited or released
 * isolation capacity.
 */
static Napi::Value identity(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 1 && info[0].IsNumber(), "NATIVE_PID_INVALID");
        double number = info[0].As<Napi::Number>().DoubleValue();
        require(number >= 1 && number <= MAXDWORD && number == static_cast<DWORD>(number), "NATIVE_PID_INVALID");
        Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, static_cast<DWORD>(number)));
        if (!process.valid()) { require(GetLastError() == ERROR_INVALID_PARAMETER, "NATIVE_PROCESS_ACCESS_DENIED");
            return info.Env().Null(); }
        auto result = Napi::Object::New(info.Env());
        result.Set("sid", utf8(processSid(process.value)));
        result.Set("startTime", creationTime(process.value));
        result.Set("running", WaitForSingleObject(process.value, 0) == WAIT_TIMEOUT);
        return result;
    } catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * Resume-stop holds both the guardian and worker process handles, verifies the current SID and
 * complete creation times, then opens the private event bound to both plus the nonce. Independent real
 * fields cannot be spliced across Attempts; this interface only requests drainage by the existing Job
 * owner and provides no arbitrary PID termination or success receipt.
 */
static Napi::Value signalStop(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 5 && info[0].IsString() && info[1].IsNumber() && info[2].IsString() &&
            info[3].IsNumber() && info[4].IsString(), "NATIVE_STOP_INVALID");
        auto nonce = info[0].As<Napi::String>().Utf8Value();
        require(nonce.size() == 36 && nonce.find_first_not_of("0123456789abcdef-") == std::string::npos,
            "NATIVE_NONCE_INVALID");
        const auto guardianNumber = info[1].As<Napi::Number>().DoubleValue(),
            workerNumber = info[3].As<Napi::Number>().DoubleValue();
        require(guardianNumber >= 1 && guardianNumber <= MAXDWORD &&
            guardianNumber == static_cast<DWORD>(guardianNumber) &&
            workerNumber >= 1 && workerNumber <= MAXDWORD && workerNumber == static_cast<DWORD>(workerNumber),
                "NATIVE_PID_INVALID");
        const auto pid = static_cast<DWORD>(guardianNumber), workerPid = static_cast<DWORD>(workerNumber);
        Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid));
        Handle worker(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, workerPid));
        const auto guardianTime = info[2].As<Napi::String>().Utf8Value(),
            workerTime = info[4].As<Napi::String>().Utf8Value();
        const auto sid = currentSid();
        require(process.valid() && worker.valid() && processSid(process.value) == sid &&
            processSid(worker.value) == sid &&
            creationTime(process.value) == guardianTime && creationTime(worker.value) == workerTime &&
            WaitForSingleObject(process.value, 0) == WAIT_TIMEOUT, "NATIVE_STOP_IDENTITY_CHANGED");
        const auto eventName = stopEventName(wide(nonce), pid, guardianTime, workerPid, workerTime);
        Handle event(OpenEventW(EVENT_MODIFY_STATE | READ_CONTROL, FALSE, eventName.c_str()));
        require(event.valid(), "NATIVE_STOP_EVENT_UNAVAILABLE");
        verifyPrivate(event.value, SE_KERNEL_OBJECT);
        require(SetEvent(event.value) != 0, "NATIVE_STOP_FAILED");
        return info.Env().Undefined();
    } catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * The private-file interface maps only an explicit absence to Node's ENOENT for first configuration
 * creation. ACL, reparse, and commit uncertainty keep their own fixed error codes; the error object
 * carries no configuration content or path and never disguises failure as empty data.
 */
static Napi::Value fileFailure(const Napi::CallbackInfo& info, const NativeFailure& failure) {
    auto error = Napi::Error::New(info.Env(), failure.what());
    if (std::string(failure.what()) == "NATIVE_PATH_UNAVAILABLE" &&
        (failure.win32 == ERROR_FILE_NOT_FOUND || failure.win32 == ERROR_PATH_NOT_FOUND)) error.Set("code", "ENOENT");
    error.Set("win32", static_cast<double>(failure.win32));
    error.ThrowAsJavaScriptException();
    return info.Env().Undefined();
}
/**
 * The SQLite factory delivers only two closures sharing one real ancestor-chain owner, and JavaScript
 * cannot obtain a HANDLE or perform arbitrary relative file operations. Native validation, close, and
 * argument rejection use the existing fixed error mapping and never fall back to ordinary Node file
 * access on load failure.
 */
static Napi::Value openPrivateSqliteDirectory(const Napi::CallbackInfo& info) {
    try {
        require((info.Length() == 2 || (info.Length() == 3 && info[2].IsBoolean())) && info[0].IsString() &&
            info[1].IsString(), "NATIVE_SQLITE_ARGUMENTS_INVALID");
        auto session = std::make_shared<PrivateSqliteDirectory>(wide(info[0].As<Napi::String>().Utf8Value()),
            wide(info[1].As<Napi::String>().Utf8Value()), info.Length() == 2 || info[2].As<Napi::Boolean>().Value());
        auto result = Napi::Object::New(info.Env());
        result.Set("validate", Napi::Function::New(info.Env(), [session](const Napi::CallbackInfo& call) -> Napi::Value
            {
            try { require(call.Length() == 0, "NATIVE_SQLITE_ARGUMENTS_INVALID"); session->validate();
                return call.Env().Undefined(); }
            catch (const NativeFailure& error) { return fileFailure(call, error); }
            catch (...) { Napi::Error::New(call.Env(), "NATIVE_SQLITE_INTERNAL").ThrowAsJavaScriptException();
                return call.Env().Undefined(); }
        }));
        result.Set("close", Napi::Function::New(info.Env(), [session](const Napi::CallbackInfo& call) -> Napi::Value {
            try { require(call.Length() == 0, "NATIVE_SQLITE_ARGUMENTS_INVALID"); session->close();
                return call.Env().Undefined(); }
            catch (const NativeFailure& error) { return fileFailure(call, error); }
            catch (...) { Napi::Error::New(call.Env(), "NATIVE_SQLITE_INTERNAL").ThrowAsJavaScriptException();
                return call.Env().Undefined(); }
        }));
        return result;
    } catch (const NativeFailure& error) { return fileFailure(info, error); }
    catch (const std::exception&) { Napi::Error::New(info.Env(), "NATIVE_SQLITE_INTERNAL").ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * The retention manifest is first parsed under fixed count, string, and integer quotas and then handed
 * to the dedicated native path. Digests and bodies enter only system streaming verification, never
 * diagnostic output; ordinary configuration, Cookie, and vault interfaces do not gain quota from these
 * bounded retirement entries.
 */
static RetentionFile retentionFile(const Napi::Value& value) {
    require(value.IsObject() && !value.IsArray(), "NATIVE_RETENTION_ARGUMENTS_INVALID");
    const auto item = value.As<Napi::Object>();
    require(item.Get("path").IsString() && item.Get("sha256").IsString() && item.Get("sizeBytes").IsNumber(),
        "NATIVE_RETENTION_ARGUMENTS_INVALID");
    const double size = item.Get("sizeBytes").As<Napi::Number>().DoubleValue();
    require(size >= 0 && size <= 32 * 1024 * 1024 && size == static_cast<unsigned long long>(size),
        "NATIVE_RETENTION_ARGUMENTS_INVALID");
    const auto digest = item.Get("sha256").As<Napi::String>().Utf8Value();
    require(digest.size() == 64 && digest.find_first_not_of("0123456789abcdef") == std::string::npos,
        "NATIVE_RETENTION_ARGUMENTS_INVALID");
    return {wide(item.Get("path").As<Napi::String>().Utf8Value()), static_cast<unsigned long long>(size), digest};
}
/**
 * Raw evidence retirement accepts only a known report descriptor and fixed-suffix path, and an
 * absence is still reported as a real native ENOENT. Other ACL, digest, length, or close failures are
 * never turned into success, and no all-descendant stop or physical-erasure promise is made.
 */
static Napi::Value retireEvidence(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 2 && info[0].IsString(), "NATIVE_RETENTION_ARGUMENTS_INVALID");
        retirePrivateEvidence(wide(info[0].As<Napi::String>().Utf8Value()), retentionFile(info[1]));
        return info.Env().Undefined();
    } catch (const NativeFailure& error) { return fileFailure(info, error); }
    catch (...) { Napi::Error::New(info.Env(), "NATIVE_RETENTION_INTERNAL").ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * The cache entry accepts only one VeriQ bundles root, one UUID with its deterministic retirement
 * name, and a manifest of at most four thousand ninety-eight digests, and actual recursion strictly
 * rejects extra members. It exports no arbitrary delete handle or permission-modification method;
 * the caller must still hold profile ownership and the SQLite idle boundary.
 */
static Napi::Value retireInventory(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 4 && info[0].IsString() && info[1].IsString() && info[2].IsString() &&
            info[3].IsArray(), "NATIVE_RETENTION_ARGUMENTS_INVALID");
        const auto items = info[3].As<Napi::Array>(); require(items.Length() <= 4098,
            "NATIVE_RETENTION_INVENTORY_LIMIT");
        std::vector<RetentionFile> files;
        for (uint32_t index = 0; index < items.Length(); index++) files.push_back(retentionFile(items.Get(index)));
        retirePrivateInventory(wide(info[0].As<Napi::String>().Utf8Value()),
            wide(info[1].As<Napi::String>().Utf8Value()),
            wide(info[2].As<Napi::String>().Utf8Value()), files);
        return info.Env().Undefined();
    } catch (const NativeFailure& error) { return fileFailure(info, error); }
    catch (...) { Napi::Error::New(info.Env(), "NATIVE_RETENTION_INTERNAL").ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * The file ACL entry applies only to objects owned by the current user with no reparse point anywhere
 * in the ancestor chain, installing private inheritable directory permissions at creation. An existing
 * public object stays rejected; the initialization path cannot quietly tighten a historically public
 * configuration and call it a legitimate migration.
 */
static Napi::Value privatePath(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 2 && info[0].IsString() && info[1].IsBoolean(), "NATIVE_PATH_INVALID");
        ensurePrivatePath(wide(info[0].As<Napi::String>().Utf8Value()), info[1].As<Napi::Boolean>());
        return info.Env().Undefined();
    } catch (const NativeFailure& error) { return fileFailure(info, error); }
    catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * A new private file stays exclusive at creation with the current user's DACL, and writes and flushes
 * happen on the verified real handle. The ordinary interface does not overwrite an existing member;
 * configuration replacement uses the separate bounded entry below and cannot rely on re-validating a
 * path and handing it back to JavaScript to reopen.
 */
static Napi::Value writePrivate(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 2 && info[0].IsString() && info[1].IsString(), "NATIVE_FILE_ARGUMENTS_INVALID");
        createPrivateFile(wide(info[0].As<Napi::String>().Utf8Value()), info[1].As<Napi::String>().Utf8Value());
        return info.Env().Undefined();
    } catch (const NativeFailure& error) { return fileFailure(info, error); }
    catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * Private reading returns at most a one-MiB raw Buffer, and the directory, file ACL, and byte size are
 * all checked on this actual handle. JSON parsing remains the configuration layer's responsibility;
 * no arbitrary handle, unbounded file read, or path fallback after a permission error is offered.
 */
static Napi::Value readPrivateFile(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 2 && info[0].IsString() && info[1].IsNumber(), "NATIVE_FILE_ARGUMENTS_INVALID");
        const double limit = info[1].As<Napi::Number>().DoubleValue();
        require(limit >= 0 && limit <= 1024 * 1024 && limit == static_cast<size_t>(limit), "NATIVE_FILE_LIMIT");
        const auto bytes = readPrivateBytes(wide(info[0].As<Napi::String>().Utf8Value()), static_cast<size_t>(limit));
        return Napi::Buffer<char>::Copy(info.Env(), bytes.data(), bytes.size());
    } catch (const NativeFailure& error) { return fileFailure(info, error); }
    catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * The replacement entry accepts only a private directory, official member name, host random temporary
 * name, and bounded body, and the native layer holding the handles performs atomic commit. A flush
 * failure after commit explicitly throws an uncertainty error; the upper layer must not re-run the
 * update callback or claim the original value rolled back.
 */
static Napi::Value replacePrivate(const Napi::CallbackInfo& info) {
    try {
        require((info.Length() == 4 || (info.Length() == 5 && info[4].IsBoolean())) && info[0].IsString() &&
            info[1].IsString() && info[2].IsString() && info[3].IsString(), "NATIVE_FILE_ARGUMENTS_INVALID");
        replacePrivateFile(wide(info[0].As<Napi::String>().Utf8Value()), wide(info[1].As<Napi::String>().Utf8Value()),
            wide(info[2].As<Napi::String>().Utf8Value()), info[3].As<Napi::String>().Utf8Value(), info.Length() == 5 &&
                info[4].As<Napi::Boolean>().Value());
        return info.Env().Undefined();
    } catch (const NativeFailure& error) { return fileFailure(info, error); }
    catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * Private file retirement accepts only one regular member that passed the parent-chain and ACL checks,
 * and the actual deletion is performed by the already-held file handle. Only an explicit system
 * absence maps to ENOENT; access denial is not treated as success, and no physical-erasure or
 * power-loss directory persistence is promised.
 */
static Napi::Value removePrivate(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 1 && info[0].IsString(), "NATIVE_FILE_ARGUMENTS_INVALID");
        removePrivateFile(wide(info[0].As<Napi::String>().Utf8Value()));
        return info.Env().Undefined();
    } catch (const NativeFailure& error) { return fileFailure(info, error); }
    catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * The vault extension allows only fixed-manifest, recovery-log, and random-record members, with a
 * two-megabyte maximum carrying the authentication encoding overhead of the existing one-megabyte
 * business payload. The general configuration entry keeps its one-megabyte limit, and ownership,
 * parent chain, real handle, and atomic-commit rules are fully reused without relaxation.
 */
static void vaultMember(const std::wstring& path) {
    const FilePath parsed(path);
    require(parsed.parts.size() >= 2 && parsed.parts[parsed.parts.size() - 2] == L"vault", "NATIVE_VAULT_PATH_INVALID");
    const auto& name = parsed.parts.back();
    const bool record = name.size() == 48 && name.substr(0, 7) == L"record-" && name.substr(43) == L".json" &&
        name.substr(7, 36).find_first_not_of(L"0123456789abcdef-") == std::wstring::npos;
    require(record || name == L"profile.json" || name == L"profile-next.json" || name == L"transaction.json" ||
        name == L"migration.json" || name == L"initialization.json" || name == L"deletion.json",
        "NATIVE_VAULT_PATH_INVALID");
}
/**
 * Vault reading is fixed at a two-megabyte cap and returns bytes actually read through the same
 * handle; the caller cannot pass a larger quota or another purpose name. Ordinary configuration reading
 * and its existing tests keep the original entry, so envelope encoding growth does not expand general
 * file authorization.
 */
static Napi::Value readVaultFile(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 1 && info[0].IsString(), "NATIVE_FILE_ARGUMENTS_INVALID");
        const auto path = wide(info[0].As<Napi::String>().Utf8Value());
        vaultMember(path);
        const auto bytes = readPrivateBytes(path, 2 * 1024 * 1024, 2 * 1024 * 1024);
        return Napi::Buffer<char>::Copy(info.Env(), bytes.data(), bytes.size());
    } catch (const NativeFailure& error) { return fileFailure(info, error); }
    catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * Vault publishing only increases capacity for fixed-purpose ciphertext and adds no path fallback,
 * arbitrary native operation, or extra permission; the same parent directory and source handle perform
 * flush and rename, and the existing commit-uncertainty error is preserved verbatim for the upper
 * bounded recovery log.
 */
static Napi::Value replaceVaultFile(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 4 && info[0].IsString() && info[1].IsString() && info[2].IsString() &&
            info[3].IsString(), "NATIVE_FILE_ARGUMENTS_INVALID");
        const auto directory = wide(info[0].As<Napi::String>().Utf8Value());
        const auto name = wide(info[1].As<Napi::String>().Utf8Value());
        vaultMember(directory + L"\\" + name);
        replacePrivateFile(directory, name, wide(info[2].As<Napi::String>().Utf8Value()),
            info[3].As<Napi::String>().Utf8Value(), false, 2 * 1024 * 1024);
        return info.Env().Undefined();
    } catch (const NativeFailure& error) { return fileFailure(info, error); }
    catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * Vault record retirement keeps the fixed name and two-megabyte limit and sets the delete flag inside
 * the verified parent chain and file handle. An unknown failure cannot become absence, and it never
 * falls back to Node path deletion to bypass the existing strict ownership check.
 */
static Napi::Value removeVaultFile(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 1 && info[0].IsString(), "NATIVE_FILE_ARGUMENTS_INVALID");
        const auto path = wide(info[0].As<Napi::String>().Utf8Value());
        vaultMember(path);
        removePrivateFile(path, 2 * 1024 * 1024);
        return info.Env().Undefined();
    } catch (const NativeFailure& error) { return fileFailure(info, error); }
    catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * The Cookie retirement entry accepts only the four database members in the two known layouts of this
 * application's fixed partition, and the sixty-four-megabyte cap serves metadata verification only and
 * reads no secrets. The parent chain, real file handle, strict current owner, and no-reparse rules are
 * all retained, and an unknown error is never converted to absence.
 */
static Napi::Value privateCookieFile(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 2 && info[0].IsString() && info[1].IsBoolean(), "NATIVE_FILE_ARGUMENTS_INVALID");
        const FilePath path(wide(info[0].As<Napi::String>().Utf8Value()));
        const size_t count = path.parts.size();
        require(count >= 3, "NATIVE_COOKIE_MEMBER_INVALID");
        const auto& name = path.parts.back();
        require(name == L"Cookies" || name == L"Cookies-wal" || name == L"Cookies-shm" || name == L"Cookies-journal",
            "NATIVE_COOKIE_MEMBER_INVALID");
        const size_t partition = path.parts[count - 2] == L"Network" ? count - 3 : count - 2;
        require(partition >= 1 && path.parts[partition] == L"veriq-host" && path.parts[partition - 1] == L"Partitions",
            "NATIVE_COOKIE_MEMBER_INVALID");
        const bool retire = info[1].As<Napi::Boolean>().Value();
        DirectoryChain parent(path, count - 1);
        parent.verifyPrivateDirectory();
        auto file = relativeFile(parent.handle(), name, READ_CONTROL | FILE_READ_ATTRIBUTES | (retire ? DELETE : 0),
            FILE_OPEN, FILE_NON_DIRECTORY_FILE, 0);
        verifyPrivateChild(file.value, parent);
        parent.validate();
        LARGE_INTEGER size{};
        requireWin32(GetFileSizeEx(file.value, &size) != 0, "NATIVE_COOKIE_METADATA_FAILED");
        require(size.QuadPart >= 0 && size.QuadPart <= 64LL * 1024 * 1024, "NATIVE_FILE_LIMIT");
        if (retire) {
            FILE_DISPOSITION_INFO remove{TRUE};
            requireWin32(SetFileInformationByHandle(file.value, FileDispositionInfo, &remove, sizeof(remove)) != 0,
                "NATIVE_COOKIE_RETIRE_FAILED");
            const HANDLE removed = std::exchange(file.value, INVALID_HANDLE_VALUE);
            requireWin32(CloseHandle(removed) != 0, "NATIVE_COOKIE_RETIRE_UNCONFIRMED");
        }
        return Napi::Boolean::New(info.Env(), true);
    } catch (const NativeFailure& error) {
        if (error.win32 == ERROR_FILE_NOT_FOUND || error.win32 == ERROR_PATH_NOT_FOUND) return
            Napi::Boolean::New(info.Env(), false);
        return fileFailure(info, error);
    } catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
/**
 * Diagnostic reading returns only the current process's recently bounded fixed error records and
 * clears the buffer, accepting no file path or filter expression. Tests collect these records after
 * resources close to locate the native phase; original client assertions and cleanup exceptions remain
 * independently preserved and cannot be replaced by diagnostics.
 */
static Napi::Value takePipeDiagnostics(const Napi::CallbackInfo& info) {
    try {
        require(info.Length() == 0, "NATIVE_DIAGNOSTIC_ARGUMENTS_INVALID");
        std::deque<PipeDiagnostic> records;
        { std::lock_guard<std::mutex> lock(diagnosticMutex); records.swap(diagnostics); }
        auto result = Napi::Array::New(info.Env(), records.size());
        uint32_t index = 0;
        for (const auto& record : records) {
            auto value = Napi::Object::New(info.Env());
            value.Set("phase", record.phase);
            value.Set("code", record.code);
            value.Set("win32", record.win32);
            value.Set("checks", record.checks);
            result.Set(index++, value);
        }
        return result;
    } catch (const std::exception& error) { Napi::Error::New(info.Env(), error.what()).ThrowAsJavaScriptException();
        return info.Env().Undefined(); }
}
static Napi::Object initialize(Napi::Env env, Napi::Object exports) {
    try {
        exports.Set("PrivatePipeServer", PipeServer::definition(env));
        exports.Set("request", Napi::Function::New(env, request));
        exports.Set("identity", Napi::Function::New(env, identity));
        exports.Set("signalStop", Napi::Function::New(env, signalStop));
        exports.Set("retirePrivateEvidence", Napi::Function::New(env, retireEvidence));
        exports.Set("retirePrivateInventory", Napi::Function::New(env, retireInventory));
        exports.Set("openPrivateSqliteDirectory", Napi::Function::New(env, openPrivateSqliteDirectory));
        exports.Set("privatePath", Napi::Function::New(env, privatePath));
        exports.Set("writePrivate", Napi::Function::New(env, writePrivate));
        exports.Set("readPrivateFile", Napi::Function::New(env, readPrivateFile));
        exports.Set("readVaultFile", Napi::Function::New(env, readVaultFile));
        exports.Set("replaceVaultFile", Napi::Function::New(env, replaceVaultFile));
        exports.Set("removeVaultFile", Napi::Function::New(env, removeVaultFile));
        exports.Set("replacePrivate", Napi::Function::New(env, replacePrivate));
        exports.Set("removePrivate", Napi::Function::New(env, removePrivate));
        exports.Set("privateCookieFile", Napi::Function::New(env, privateCookieFile));
        exports.Set("takePipeDiagnostics", Napi::Function::New(env, takePipeDiagnostics));
        exports.Set("sid", Napi::String::New(env, utf8(currentSid())));
    } catch (const std::exception& error) { Napi::Error::New(env, error.what()).ThrowAsJavaScriptException(); }
    return exports;
}
NODE_API_MODULE(veriq_native, initialize)
