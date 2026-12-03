/**
 * This standalone test addon reuses the official file implementation and enables bounded phase scheduling only in this
 * compile target; production artifacts contain no fault state or exports. Error actions occur before the real system
 * call, while close actions occur after the real close to check descriptor revocation semantics.
 * An observation callback can create real truncation, growth, or name replacement during reads of an already-open
 * inode.
 * Each callback executes only once, and test assertion exceptions propagate unchanged rather than being treated as
 * system success.
 * The module path lives in native-tests, and the official development loader does not look for this file.
 * The same gyp graph can explicitly build the test target, and the default official build does not generate it.
 * Test teardown releases the callback reference, avoiding retention of the next fixture's secrets or directory state.
 */
#define VERIQ_DARWIN_PRIVATE_TESTS 1
#include "../../native/darwin/addon.cc"

namespace veriq::VERIQ_DARWIN_NAMESPACE {
/**
 * Scheduling state belongs only to the Node environment of the current thread of the standalone test module and reads
 * no product environment variables; the repeat count has a fixed upper bound, supporting termination assertions for
 * persistent EINTR without creating a permanent busy wait in the test.
 * The callback's persistent reference is released before environment cleanup and is not reused across threads.
 * reset is called in every finally, so faults do not leak into the next normal behavior sample.
 */
struct Schedule {
    std::string phase;
    int action = 0;
    size_t remaining = 0;
    std::string hookPhase;
    Napi::FunctionReference hook;
};
thread_local Schedule* schedule = nullptr;
int testPoint(const char* phase, int fd) {
    /**
     * The observation callback is taken out only once at a matching phase and its persistent reference is revoked
     * first, so synchronous file modifications inside the callback cannot trigger it again; the supplied number is
     * only for the test to check the currently held object, and the official API still has no path that adopts a
     * caller number.
     * Clearing hookPhase happens before the callback, allowing the callback to explicitly schedule another, different
     * phase.
     * Callback exceptions are test errors, and the unified boundary preserves the original JavaScript error object.
     * When no hook matches, no extra file is opened, written, or queried.
     */
    if (schedule->hookPhase == phase && !schedule->hook.IsEmpty()) {
        auto callback = schedule->hook.Value();
        schedule->hook.Reset();
        schedule->hookPhase.clear();
        callback.Call({Napi::Number::New(callback.Env(), fd)});
    }
    if (schedule->phase != phase || schedule->remaining == 0) return 0;
    /**
     * The bounded fault count decrements before triggering, and after a single EINTR it automatically returns to the
     * real kernel call, with sixty-four consecutive occurrences verifying bounded retry termination; the error action
     * throws EIO at the current fixed phase, and must not fake ENOENT to bypass official missing semantics.
     * short and zero are handled by the official read/write loop, preserving the real-progress or zero-progress
     * judgment.
     * The close phase is called after the real close and still verifies the already-revoked descriptor state.
     * A non-matching phase consumes no fault count at all, making it easy to pinpoint before and after publication.
     */
    schedule->remaining--;
    if (schedule->action == 4) throw Failure("DARWIN_PRIVATE_IO", phase, EIO);
    return schedule->action;
}
}

/**
 * The test entry adds an explicit scheduling function alongside the same official API, and only the standalone
 * native-tests artifact can load these exports; argument errors still follow the unified fixed error boundary, and
 * scheduling does not gain permission through global configuration or the production loading path.
 * error, eintr, short, and zero cover the system failure, interruption, short operation, and zero-progress branches
 * respectively.
 * hook is used only for real file changes, and does not fake fstat results or modify official validation code.
 */
Napi::Object initializePrivateFileFaults(Napi::Env env, Napi::Object exports) {
    using namespace veriq::VERIQ_DARWIN_NAMESPACE;
    schedule = new Schedule();
    env.AddCleanupHook([](Schedule* owned) { delete owned; schedule = nullptr; }, schedule);
    initialize(env, exports);
    /**
     * setFault is exported only by the standalone test module and requires the three explicit parameters phase, action,
     * and count, with a count of at most one hundred twenty-eight; the test checks through actual behavior whether each
     * phase preserves old content or leaves new content indeterminate, rather than reading source strings to judge
     * branch existence.
     * phase length is bounded, and action maps to only four fixed enumerations.
     * An invalid action opens no production backdoor, because that code is not compiled into the production module.
     * Each setting replaces the previous fault plan and does not accumulate a scheduling queue while running the
     * product.
     * After the count reaches zero, real system operations continue to be used.
     */
    exports.Set("setFault", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 3, "test.fault.arguments");
            const auto phase = text(info[0]), action = text(info[1]);
            require(phase.size() <= 80, "test.fault.phase");
            schedule->phase = phase;
            schedule->action = action == "eintr" ? 1 : action == "short" ? 2 :
                action == "zero" ? 3 : action == "error" ? 4 : action == "acl-absent" ? 5 :
                action == "acl-empty" ? 6 : action == "acl-denied" ? 7 : action == "acl-unknown" ? 8 : 0;
            require(schedule->action != 0, "test.fault.action");
            schedule->remaining = limit(info[2], 128);
            return info.Env().Undefined();
        });
    }));
    /**
     * setHook executes one synchronous JavaScript callback at the two observation points of official reads, using real
     * file operations to create growth, truncation, or name replacement; the test does not modify the fstat return
     * value, nor treat simulated success as evidence that native read/write has completed.
     * The callback is invoked only after native code holds the file under test, so path and inode anchoring behavior
     * can be distinguished.
     * The persistent reference belongs only to the current test environment, and resetting releases the previous
     * callback.
     * finally calls resetFaults, and an exception does not affect subsequent tests.
     * An independent assertion on the production export list ensures this capability does not exist.
     */
    exports.Set("setHook", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 2 && info[1].IsFunction(), "test.hook.arguments");
            schedule->hookPhase = text(info[0]);
            require(schedule->hookPhase.size() <= 80, "test.hook.phase");
            schedule->hook = Napi::Persistent(info[1].As<Napi::Function>());
            return info.Env().Undefined();
        });
    }));
    /**
     * Cleanup explicitly revokes the phase, count, and observation callback reference so that standalone tests have no
     * implicit fault inheritance; this method does not modify the filesystem or swallow the previous assertion error,
     * and resource cleanup continues to be handled by each fixture's finally.
     * Every test that uses scheduling calls it in finally, including expected failures and unexpected exceptions.
     * Releasing the callback prevents it from keeping the temporary directory or file owner alive.
     * Returning undefined only describes that scheduling has been cleared and does not represent any file commit.
     */
    exports.Set("resetFaults", Napi::Function::New(env, [](const Napi::CallbackInfo& info) {
        schedule->phase.clear();
        schedule->remaining = 0;
        schedule->hookPhase.clear();
        schedule->hook.Reset();
        return info.Env().Undefined();
    }));
    return exports;
}
NODE_API_MODULE(veriq_private_files_fault, initializePrivateFileFaults)
