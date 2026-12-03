/**
 * The VeriQ Windows guardian emits READY only after assigning the suspended role Node to a
 * breakaway-forbidden Job; closing the control pipe terminates the whole Job, and the drain proof is
 * persisted only when the root process handle is signaled and the active process count is zero.
 */
#include "windows-common.h"
#include <atomic>
#include <mutex>
#include <thread>
#include <exception>
#include <iostream>

using namespace veriq;
static std::mutex outputMutex;
static void status(const std::string& record) {
    std::lock_guard<std::mutex> lock(outputMutex);
    writeAll(GetStdHandle(STD_OUTPUT_HANDLE), record + "\n");
}
static std::string hex(const char* bytes, DWORD count) {
    static const char alphabet[] = "0123456789abcdef";
    std::string result;
    result.reserve(count * 2);
    for (DWORD i = 0; i < count; ++i) {
        auto value = static_cast<unsigned char>(bytes[i]);
        result += alphabet[value >> 4]; result += alphabet[value & 15];
    }
    return result;
}
/**
 * A synchronous cancel may arrive before the target thread's next ReadFile, so cancel repeatedly
 * and wait for the real thread-handle signal instead of requesting once and joining forever. All
 * threads share the original Job drain deadline, and a thread's C++ object is reclaimed only after
 * its exit has been observed.
 */
static bool finishThread(std::thread& thread, ULONGLONG deadline) {
    const HANDLE handle = thread.native_handle();
    for (;;) {
        const DWORD state = WaitForSingleObject(handle, 0);
        if (state == WAIT_OBJECT_0) { thread.join(); return true; }
        const auto now = GetTickCount64();
        if (state != WAIT_TIMEOUT || now >= deadline) return false;
        CancelSynchronousIo(handle);
        const auto remaining = deadline - now;
        const DWORD waited = WaitForSingleObject(handle, static_cast<DWORD>(remaining < 20 ? remaining : 20));
        if (waited == WAIT_OBJECT_0) { thread.join(); return true; }
        if (waited != WAIT_TIMEOUT) return false;
    }
}
int wmain(int argc, wchar_t** argv) {
    try {
        require(argc >= 4, "GUARDIAN_ARGUMENTS_INVALID");
        const std::wstring proofPath = argv[1], nonce = argv[2], executable = argv[3];
        require(nonce.size() == 36 && nonce.find_first_not_of(L"0123456789abcdef-") == std::wstring::npos,
            "GUARDIAN_NONCE_INVALID");
        const std::string token = utf8(nonce), sid = utf8(currentSid());
        PrivateSecurity security, inherited(true);
        Handle job(CreateJobObjectW(&security.attributes, nullptr));
        require(job.valid(), "GUARDIAN_JOB_FAILED");
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        require(SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) != 0,
            "GUARDIAN_JOB_LIMIT_FAILED");
        Handle completion(CreateIoCompletionPort(INVALID_HANDLE_VALUE, nullptr, 0, 1));
        require(completion.valid(), "GUARDIAN_COMPLETION_FAILED");
        JOBOBJECT_ASSOCIATE_COMPLETION_PORT association{job.value, completion.value};
        require(SetInformationJobObject(job.value, JobObjectAssociateCompletionPortInformation, &association,
            sizeof(association)) != 0, "GUARDIAN_COMPLETION_FAILED");
        HANDLE readOutput = nullptr, writeOutput = nullptr, readInput = nullptr, writeInput = nullptr;
        require(CreatePipe(&readOutput, &writeOutput, &inherited.attributes, 0) != 0, "GUARDIAN_OUTPUT_FAILED");
        Handle outputRead(readOutput), outputWrite(writeOutput);
        require(CreatePipe(&readInput, &writeInput, &inherited.attributes, 0) != 0, "GUARDIAN_INPUT_FAILED");
        Handle inputRead(readInput), inputWrite(writeInput);
        require(SetHandleInformation(outputRead.value, HANDLE_FLAG_INHERIT, 0) && SetHandleInformation(inputWrite.value,
            HANDLE_FLAG_INHERIT, 0), "GUARDIAN_HANDLE_FLAGS_FAILED");
        SIZE_T attributeBytes = 0;
        InitializeProcThreadAttributeList(nullptr, 1, 0, &attributeBytes);
        std::vector<BYTE> attributes(attributeBytes);
        auto* list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributes.data());
        require(InitializeProcThreadAttributeList(list, 1, 0, &attributeBytes) != 0, "GUARDIAN_ATTRIBUTES_FAILED");
        HANDLE handles[] = {inputRead.value, outputWrite.value};
        require(UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof(handles), nullptr,
            nullptr) != 0, "GUARDIAN_HANDLE_LIST_FAILED");
        STARTUPINFOEXW startup{};
        startup.StartupInfo.cb = sizeof(startup);
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = inputRead.value;
        startup.StartupInfo.hStdOutput = outputWrite.value;
        startup.StartupInfo.hStdError = outputWrite.value;
        startup.lpAttributeList = list;
        std::wstring command = quote(executable);
        for (int i = 4; i < argc; ++i) command += L" " + quote(argv[i]);
        require(command.size() < 32767, "GUARDIAN_COMMAND_LIMIT");
        PROCESS_INFORMATION created{};
        BOOL ok = CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE,
            CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
            nullptr, nullptr, &startup.StartupInfo, &created);
        DeleteProcThreadAttributeList(list);
        require(ok != 0, "GUARDIAN_CREATE_FAILED");
        Handle worker(created.hProcess), workerThread(created.hThread);
        if (!AssignProcessToJobObject(job.value, worker.value)) {
            TerminateProcess(worker.value, 127);
            WaitForSingleObject(worker.value, 5000);
            throw std::runtime_error("GUARDIAN_ASSIGN_FAILED");
        }
        CloseHandle(std::exchange(outputWrite.value, INVALID_HANDLE_VALUE));
        CloseHandle(std::exchange(inputRead.value, INVALID_HANDLE_VALUE));
        const auto workerTime = creationTime(worker.value), guardianTime = creationTime(GetCurrentProcess());
        /**
         * Only after the worker process is suspended, belongs to the Job, and both process identities
         * are readable does it create the stop event bound to this complete relation and prepare
         * READY. A creation failure terminates the not-yet-released worker via Job handle closure and
         * leaves no event that another Attempt nonce could cross-hit.
         */
        const auto eventName = stopEventName(nonce, GetCurrentProcessId(), guardianTime, created.dwProcessId,
            workerTime);
        Handle stop(CreateEventW(&security.attributes, TRUE, FALSE, eventName.c_str()));
        require(stop.valid() && GetLastError() != ERROR_ALREADY_EXISTS, "GUARDIAN_STOP_EVENT_FAILED");
        const std::string identity = "\"nonce\":\"" + token + "\",\"sid\":\"" + sid + "\",\"workerPid\":" +
            std::to_string(created.dwProcessId) +
            ",\"workerStartTime\":\"" + workerTime + "\",\"guardianPid\":" + std::to_string(GetCurrentProcessId()) +
                ",\"guardianStartTime\":\"" + guardianTime + "\"";
        status("{\"type\":\"READY\"," + identity + "}");
        std::atomic<bool> closed{false};
        std::thread control([&] {
            try {
                std::string line;
                bool resumed = false, sentStart = false;
                char byte = 0;
                DWORD count = 0;
                while (!closed && ReadFile(GetStdHandle(STD_INPUT_HANDLE), &byte, 1, &count, nullptr) && count) {
                    if (byte != '\n') { require(line.size() < 128, "GUARDIAN_CONTROL_LIMIT"); line += byte; continue; }
                    if (line == "START " + token && !resumed) {
                        require(ResumeThread(workerThread.value) != static_cast<DWORD>(-1), "GUARDIAN_RESUME_FAILED");
                        resumed = true;
                    } else if (line == "BUSINESS_START " + token && resumed && !sentStart) {
                        writeAll(inputWrite.value, "START " + token + "\n"); sentStart = true;
                    } else if (line == "STOP " + token) break;
                    else throw std::runtime_error("GUARDIAN_CONTROL_INVALID");
                    line.clear();
                }
            } catch (...) {}
            SetEvent(stop.value);
        });
        std::thread output([&] {
            try {
                char buffer[4096]; DWORD count = 0; size_t total = 0;
                while (ReadFile(outputRead.value, buffer, sizeof(buffer), &count, nullptr) && count) {
                    total += count;
                    require(total <= 65536, "GUARDIAN_OUTPUT_LIMIT");
                    status("{\"type\":\"OUTPUT\",\"nonce\":\"" + token + "\",\"hex\":\"" + hex(buffer, count) + "\"}");
                }
            } catch (...) { SetEvent(stop.value); }
        });
        HANDLE waits[] = {stop.value, worker.value};
        WaitForMultipleObjects(2, waits, FALSE, INFINITE);
        const bool terminated = TerminateJobObject(job.value, 137) != 0;
        bool drained = false;
        const ULONGLONG deadline = GetTickCount64() + 5000;
        while (GetTickCount64() < deadline) {
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
            if (QueryInformationJobObject(job.value, JobObjectBasicAccountingInformation, &accounting,
                sizeof(accounting), nullptr) &&
                accounting.ActiveProcesses == 0 && WaitForSingleObject(worker.value, 0) == WAIT_OBJECT_0) {
                    drained = true; break; }
            DWORD message = 0; ULONG_PTR key = 0; LPOVERLAPPED overlap = nullptr;
            GetQueuedCompletionStatus(completion.value, &message, &key, &overlap, 50);
        }
        closed = true;
        /**
         * If the process's thread exit still cannot be proven within the deadline, write no DRAINED,
         * terminate only the guardian itself, and let its own Job handle close under the existing
         * policy. The host keeps the unknown-capacity isolation, distinguishing abnormal exit from a
         * genuine drain completion; timer expiry must never be forged into success.
         */
        if (!finishThread(control, deadline) || !finishThread(output, deadline)) {
            TerminateProcess(GetCurrentProcess(), 125);
            std::terminate();
        }
        if (!terminated || !drained) return 125;
        DWORD exitCode = 0;
        require(GetExitCodeProcess(worker.value, &exitCode) != 0, "GUARDIAN_EXIT_FAILED");
        const std::string proof = "{\"version\":1,\"state\":\"DRAINED\"," + identity + "}";
        const std::wstring temporary = proofPath + L"." + nonce + L".tmp";
        Handle file(CreateFileW(temporary.c_str(), GENERIC_WRITE, 0, &security.attributes, CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL, nullptr));
        require(file.valid(), "GUARDIAN_PROOF_CREATE_FAILED");
        writeAll(file.value, proof);
        require(FlushFileBuffers(file.value) != 0, "GUARDIAN_PROOF_FLUSH_FAILED");
        CloseHandle(std::exchange(file.value, INVALID_HANDLE_VALUE));
        require(MoveFileExW(temporary.c_str(), proofPath.c_str(), MOVEFILE_WRITE_THROUGH) != 0,
            "GUARDIAN_PROOF_COMMIT_FAILED");
        status("{\"type\":\"EXIT\",\"nonce\":\"" + token + "\",\"code\":" + std::to_string(exitCode) + "}");
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << std::endl;
        return 126;
    }
}
