/**
 * Node-API adaptation wraps only bounded directories and regular-file owners and exports no interface
 * for constructing arbitrary integer descriptors; synchronous failures become fixed English codes,
 * phases, and errno, and Buffer bodies and configuration paths never enter exception messages.
 * The native owner is stored inside ObjectWrap, and File's fd getter lends only the currently live
 * descriptor.
 * The official module has no fault-scheduling export, and the standalone test target adds test
 * capability through its own initializer.
 */
#include <napi.h>
#include <cmath>
#include "private-files.h"
#include "retention-files.h"

namespace veriq::VERIQ_DARWIN_NAMESPACE {
/**
 * Every boundary call explicitly captures native failures, preventing system exceptions from crossing
 * the Node-API ABI or splicing secrets into messages; an unknown C++ exception uses the same internal
 * error code, while a JavaScript test-callback exception is preserved verbatim to expose assertion
 * failures.
 * The only source of code being ENOENT is the actual errno; absence is never guessed from a string
 * path or error message.
 * phase takes only fixed literals from the implementation and contains no member name.
 */
template<class Call> Napi::Value boundary(Napi::Env env, Call call) {
    try { return call(); }
    catch (const Failure& failure) {
        auto error = Napi::Error::New(env, failure.what());
        error.Set("code", failure.what());
        error.Set("phase", failure.phase);
        error.Set("errno", Napi::Number::New(env, failure.number));
        error.ThrowAsJavaScriptException();
    } catch (const Napi::Error& error) { error.ThrowAsJavaScriptException(); }
    catch (...) {
        auto error = Napi::Error::New(env, "DARWIN_PRIVATE_INTERNAL");
        error.Set("code", "DARWIN_PRIVATE_INTERNAL");
        error.ThrowAsJavaScriptException();
    }
    return env.Undefined();
}

/**
 * JavaScript strings reject isolated surrogate code units before UTF8 conversion, preventing Node's
 * replacement character from making the passed name differ from the actually located name; valid
 * supplementary-plane code points still travel in their original encoding, and component byte limits
 * remain checked by the POSIX layer.
 * Every public member argument must be a real string, and no user-defined toString is executed.
 * An invalid-Unicode error points only at the argument phase and does not leak the original string.
 */
std::string text(const Napi::Value& value) {
    require(value.IsString(), "argument.string");
    const auto string = value.As<Napi::String>();
    const auto units = string.Utf16Value();
    for (size_t i = 0; i < units.size(); i++) {
        if (units[i] >= 0xd800 && units[i] <= 0xdbff) {
            require(i + 1 < units.size() && units[i + 1] >= 0xdc00 && units[i + 1] <= 0xdfff,
                "argument.unicode");
            i++;
        } else require(units[i] < 0xdc00 || units[i] > 0xdfff, "argument.unicode");
    }
    return string.Utf8Value();
}
/**
 * A numeric quota first requires a real Number, then checks finite, integer, and the bounds of the
 * current API, preventing NaN or infinity from bypassing bounds when converted to size_t; the enum
 * allows only a zero quota, while file reading still requires a positive value under the two-megabyte
 * hard cap.
 * valueOf is not executed, so a caller's custom object cannot re-enter file operations during checking.
 * maximum comes from a fixed native constant, not from JavaScript.
 * Conversion happens after the complete range check, so negative numbers and fractions cannot truncate
 * into another valid value.
 * A value beyond the safe integer is already outside this API's maximum quota and is rejected.
 * Input errors uniformly locate argument.limit, and no body or path enters the error message.
 */
size_t limit(const Napi::Value& value, size_t maximum, size_t minimum = 1) {
    require(value.IsNumber(), "argument.limit");
    const double number = value.As<Napi::Number>().DoubleValue();
    require(std::isfinite(number) && number >= minimum && number <= maximum &&
        std::floor(number) == number, "argument.limit");
    return static_cast<size_t>(number);
}

/**
 * The internal transfer token uses a Node-API External carrying an exclusive native object, and
 * JavaScript cannot forge the token with an integer; the External finalizer owns the sole remaining
 * owner when construction throws, and after successful construction the object has moved into the
 * corresponding ObjectWrap.
 * Constructor references are created by this module initialization and cleaned up at environment end,
 * not occupying another addon's environment instance data.
 * Neither class is a module export; even a constructor obtained by reflection must still pass the
 * unforgeable internal token.
 */
template<class Core> using Transfer = std::unique_ptr<Core>;
struct Constructors {
    Napi::FunctionReference directory;
    Napi::FunctionReference file;
};
/**
 * The handoff token is first held by a scoped unique_ptr containing the already moved real resource,
 * and temporary ownership is released only after External creation succeeds and the finalizer is
 * registered; if allocation or Node-API fails during unwinding, Transfer and its File/Directory can
 * still be destroyed, leaving no orphan fd held by a raw pointer.
 * If make_unique allocation fails, the input value still owns the resource; after success the outer
 * pointer owns the inner Transfer.
 * Before External::New throws, the scoped owner is always responsible for actual resource cleanup.
 * Between New success and release there is no throwing operation, and the External handle stays alive
 * in the current call scope.
 * After release the finalizer exclusively owns Transfer cleanup, and a later ObjectWrap construction
 * failure still keeps this fallback.
 * File and Directory both call this helper, so the two paths no longer maintain inconsistent raw
 * allocation orders.
 * The fault observation point is compiled only into the standalone target, simulating failure at the
 * same handoff stage without real memory pressure.
 */
template<class Core> Napi::External<Transfer<Core>> transferToken(Napi::Env env,
        std::unique_ptr<Core> value, [[maybe_unused]] const char* phase) {
    auto transfer = std::make_unique<Transfer<Core>>(std::move(value));
#ifdef VERIQ_DARWIN_PRIVATE_TESTS
    testPoint(phase, -1);
#endif
    auto token = Napi::External<Transfer<Core>>::New(env, transfer.get(),
        [](Napi::Env, Transfer<Core>* owned) { delete owned; });
    transfer.release();
    return token;
}

/**
 * Wrapping a file owner first completes the safe External handoff through the scoped token helper, then
 * moves into ObjectWrap through the internal constructor, and either stage's exception still has a
 * clear resource owner; JavaScript never obtains the External, so it cannot rebuild an authorization
 * object from an existing number.
 * constructor is the real class function kept inside the current module, and an external same-name
 * property cannot replace it.
 * After successful construction transfer is empty, and final External release does not close the file
 * again.
 * If construction fails transfer still holds the resource, and the finalizer only performs fallback
 * release.
 * The file object itself is the parent keep-alive unit and cannot be replaced by the fd getter's return
 * value.
 * Returning Object does not reopen the file by its original path or duplicate the descriptor.
 */
template<class Core> Napi::Object wrap(Napi::Env env, Napi::FunctionReference& constructor,
        std::unique_ptr<Core> value) {
    auto token = transferToken(env, std::move(value), "token.file-before-external");
    return constructor.New({token});
}

/**
 * Regular-file wrapping retains strong ownership of the native File; get fd only reads a live object and
 * never transfers or copies close responsibility. C2 must keep this object alive until the actual CLI
 * exits and final verification ends, and must not merely save the number returned by this getter.
 * Reading returns an independent Buffer, so no dangling memory remains after the native temporary
 * vector leaves.
 * close idempotence is implemented by revoking state at the lower layer; the wrapper adds no retry that
 * could wrongly close a reused fd.
 */
class FileWrap : public Napi::ObjectWrap<FileWrap> {
    std::unique_ptr<File> value_;
public:
    /**
     * The file constructor accepts only the unique External transfer token created natively, and a
     * reflective call without a token throws a standard JavaScript type error; this validation does not
     * let a custom Failure cross the construction callback or produce an operable empty file object.
     * The native pointer is obtained only from this module's internal token and accepts no Number,
     * Buffer, or object property.
     * After moving the token the original is empty, so two close owners cannot be produced.
     * The type-error message is fixed and dumps no passed object.
     * A failed object is not delivered to a normal caller and has no numeric fd fallback.
     */
    explicit FileWrap(const Napi::CallbackInfo& info) : Napi::ObjectWrap<FileWrap>(info) {
        if (info.Length() != 1 || !info[0].IsExternal()) {
            Napi::TypeError::New(info.Env(), "DARWIN_PRIVATE_CONSTRUCTOR").ThrowAsJavaScriptException();
            return;
        }
        value_ = std::move(*info[0].As<Napi::External<Transfer<File>>>().Data());
        if (!value_) Napi::TypeError::New(info.Env(), "DARWIN_PRIVATE_CONSTRUCTOR").ThrowAsJavaScriptException();
    }
    /**
     * The fd getter returns only the number still held by the current native file owner, and access after
     * close is explicitly rejected by the lower layer; reading the number neither transfers close
     * responsibility nor keeps garbage-collection alive, and future C2 must separately keep a strong
     * reference to this File object.
     * Borrowing serves only Node's explicit stdio array and provides no arbitrary system-call dispatch.
     * The Number return type is enough to preserve a native file-descriptor integer exactly.
     * A lower-layer getter failure returns to JavaScript through the unified error boundary.
     * It does not read a path or query a seemingly identical fd from another module.
     */
    Napi::Value fd(const Napi::CallbackInfo& info) {
        return boundary(info.Env(), [&]() -> Napi::Value {
            return Napi::Number::New(info.Env(), value_->fd());
        });
    }
    /**
     * File.read accepts only one bounded quota and performs a positioned read of complete bytes on the
     * original inode, copying the result into an independent Node Buffer; the shared offset advanced by
     * the CLI does not affect this operation, and a temporary EOF is not treated by the wrapper as
     * process exit or SEAL proof.
     * limit passes Number and integer checks before entering the lower layer.
     * The lower layer rechecks file identity, length, and before/after metadata changes.
     * After Copy completes the native vector may be destroyed, leaving no dangling Buffer.
     * The public method accepts no caller-provided integer file descriptor.
     */
    Napi::Value read(const Napi::CallbackInfo& info) {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 1, "file.read.arguments");
            const auto bytes = value_->read(limit(info[0], maximumBytes));
            return Napi::Buffer<uint8_t>::Copy(info.Env(), bytes.data(), bytes.size());
        });
    }
    /**
     * File.close rejects extra arguments and closes only the file object owned by the current ObjectWrap;
     * repeated calls still delegate to idempotent revocation at the lower layer; system errors stay
     * visible and the JavaScript layer never automatically retries the number that may already be
     * reused.
     * close does not mean the CLI has ended; lifecycle order is still controlled by the host.
     * This method closes no directory object or other created log.
     * Returning undefined is produced only when the lower layer did not fail.
     * While the object stays alive, a getter cannot retrieve the closed number again.
     */
    Napi::Value close(const Napi::CallbackInfo& info) {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 0, "file.close.arguments");
            value_->close();
            return info.Env().Undefined();
        });
    }
    /**
     * The file class registers only a read-only fd accessor and the two bounded methods read/close, and
     * the constructor stays in an internal module reference rather than a public export; a function
     * obtained by reflection still passes the External token check and cannot construct an arbitrary
     * integer authorization object.
     * No fd setter, seek, arbitrary write, or adopt interface is provided.
     * The native File keeps exclusive close responsibility.
     * All methods receive a real instance through ObjectWrap, not a user-specified handle.
     */
    static Napi::Function define(Napi::Env env) {
        return DefineClass(env, "PrivateFile", {
            InstanceAccessor("fd", &FileWrap::fd, nullptr),
            InstanceMethod("read", &FileWrap::read), InstanceMethod("close", &FileWrap::close),
        });
    }
};

/**
 * The private-directory wrapper verifies argument count and bounded quotas item by item, and member
 * purpose syntax remains with the upper Records/VaultFiles; native code recognizes only bounded
 * components and metadata and authorizes no process conclusion from JSON content or stop state.
 * entries exposes names and overflow and never silently filters unknown members.
 * replace's existingLimit and the new Buffer's two-megabyte cap are separate, avoiding expanded
 * authorization for an existing small configuration.
 * The returned File uses an independent ObjectWrap lifetime and does not depend on the directory
 * object staying alive.
 */
class DirectoryWrap : public Napi::ObjectWrap<DirectoryWrap> {
    std::unique_ptr<Directory> value_;
    Napi::FunctionReference fileConstructor_;
public:
    /**
     * The directory constructor accepts only the internal Directory transfer token and the current
     * module's File constructor reference, and neither parameter is exposed through a public open
     * function; an ordinary JavaScript reflective construction fails with a type error and creates no
     * path-fallback empty session.
     * The File constructor reference binds this module and occupies no other addon's environment
     * instance data slot.
     * After the directory pointer moves, only this ObjectWrap manages closing.
     * The object stores no user-supplied raw integer or environment configuration path.
     * The public open function has already performed the complete real directory-chain check.
     */
    explicit DirectoryWrap(const Napi::CallbackInfo& info) : Napi::ObjectWrap<DirectoryWrap>(info) {
        if (info.Length() != 2 || !info[0].IsExternal() || !info[1].IsFunction()) {
            Napi::TypeError::New(info.Env(), "DARWIN_PRIVATE_CONSTRUCTOR").ThrowAsJavaScriptException();
            return;
        }
        value_ = std::move(*info[0].As<Napi::External<Transfer<Directory>>>().Data());
        fileConstructor_ = Napi::Persistent(info[1].As<Napi::Function>());
        if (!value_) Napi::TypeError::New(info.Env(), "DARWIN_PRIVATE_CONSTRUCTOR").ThrowAsJavaScriptException();
    }
    /**
     * Directory read requires exactly two arguments, name and quota; native code checks a single
     * component, then opens a real file inside the held directory and reads it with bounds; the returned
     * Buffer is still parsed for purpose by the business layer, and the wrapper relaxes no permission or
     * stop semantics based on JSON state.
     * Strings first reject isolated surrogate code units, then limit component length by UTF8 bytes.
     * The Number quota is bounded by the two-megabyte cap, and official consumers continue to pass
     * smaller limits.
     * Returned content copies out of the native temporary vector and leaks no native file descriptor.
     * Absence and other errors keep different codes through the same boundary.
     */
    Napi::Value read(const Napi::CallbackInfo& info) {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 2, "directory.read.arguments");
            const auto bytes = value_->read(text(info[0]), limit(info[1], maximumBytes));
            return Napi::Buffer<uint8_t>::Copy(info.Env(), bytes.data(), bytes.size());
        });
    }
    /**
     * The enumeration wrapper allows only safe integers from zero to eight thousand one hundred
     * ninety-two, and native code observes at most one extra entry and preserves overflow; it returns the
     * complete bounded name array without sorting truncation, and TS can still reject unknown members
     * or identify dedicated staging.
     * A zero-quota empty array must be judged together with overflow and cannot alone mean the directory
     * is empty.
     * Each scan uses an independent native cursor, and an earlier empty call does not affect the result.
     * The Napi array length comes from the natively bounded vector, not from unbounded directory
     * growth.
     * An entry metadata failure is thrown directly, producing no partial success list.
     */
    Napi::Value entries(const Napi::CallbackInfo& info) {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 1 || info.Length() == 2, "directory.entries.arguments");
            const auto after = info.Length() == 2 ? text(info[1]) : "";
            const auto result = value_->entries(limit(info[0], maximumEntries, 0),
                info.Length() == 2 ? &after : nullptr);
            auto entries = Napi::Array::New(info.Env(), result.names.size());
            for (size_t i = 0; i < result.names.size(); i++) entries.Set(i, result.names[i]);
            auto object = Napi::Object::New(info.Env());
            object.Set("names", entries);
            object.Set("overflow", result.overflow);
            return object;
        });
    }
    /**
     * Exclusive creation accepts only one bounded member name, and only after native same-inode
     * verification plus file and parent-directory flush does it wrap and return a File; a duplicate-name
     * error is not converted into reading the existing member, and the caller cannot supply a raw number
     * or creation mode to expand authorization.
     * File uses the constructor reference retained internally by this directory, and the production and
     * test modules can load together.
     * The file owner lives independently of the directory, and directory close does not replace
     * File.close.
     * An exception before return is still handled by native cleanup rules for the exact owned inode.
     * An ordinary implicit fork gains no inheritable write capability from this method.
     */
    Napi::Value createExclusive(const Napi::CallbackInfo& info) {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 1, "directory.create.arguments");
            return wrap(info.Env(), fileConstructor_,
                value_->createExclusive(text(info[0])));
        });
    }
    /**
     * The replacement wrapper requires four arguments, the official name, random temporary name, real
     * Buffer, and existing-member quota, and the lower layer additionally checks the new body's
     * two-megabyte cap; no implicit string conversion or callback writing is accepted, so after commit
     * uncertainty there is no business side effect that could be replayed automatically.
     * The Buffer is borrowed only during the synchronous native call, and the method retains no dangling
     * data pointer.
     * existingLimit keeps the purpose's small quota and is not merged with the new body length.
     * COMMIT_UNCONFIRMED after native publication is preserved verbatim through boundary.
     * File flush and parent-directory flush are both prerequisites for a successful return.
     */
    Napi::Value replace(const Napi::CallbackInfo& info) {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 4 && info[2].IsBuffer(), "directory.replace.arguments");
            const auto bytes = info[2].As<Napi::Buffer<uint8_t>>();
            value_->replace(text(info[0]), text(info[1]), bytes.Data(), bytes.Length(),
                limit(info[3], maximumBytes));
            return info.Env().Undefined();
        });
    }
    /**
     * The delete wrapper accepts only a name and the existing-member quota, and native code retires the
     * same-name inode inside the held directory and flushes the parent; a real absence preserves ENOENT
     * for idempotent business handling, and permission, type, or post-publication flush errors are never
     * converted to an empty result.
     * limit is range-checked before entering metadata decisions, and a negative number cannot bypass the
     * size bound.
     * The method performs no recursion, supports no wildcard, and has no path downgrade branch.
     * Returning undefined requires all necessary lower-layer operations to succeed.
     * Retirement does not equal physical-media secret erasure.
     */
    Napi::Value archiveAttempt(const Napi::CallbackInfo& info) {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 2, "directory.archive.arguments");
            value_->archiveAttempt(text(info[0]), text(info[1]));
            return info.Env().Undefined();
        });
    }
    Napi::Value remove(const Napi::CallbackInfo& info) {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 2, "directory.remove.arguments");
            value_->remove(text(info[0]), limit(info[1], maximumBytes));
            return info.Env().Undefined();
        });
    }
    /**
     * Directory close rejects arguments and revokes only the current authorization anchor; an already
     * delivered regular File is still closed by its own object. A repeated operation does not re-resolve
     * the original directory path, so after an old name is replaced it also gains no new permission on
     * another directory.
     * A close error passes verbatim through the unified boundary, and the caller's finally can actually
     * observe failure.
     * Directory historical members are not cleaned up by releasing the handle.
     * The method does not terminate the CLI or generate a controlled stop proof.
     */
    Napi::Value close(const Napi::CallbackInfo& info) {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 0, "directory.close.arguments");
            value_->close();
            return info.Env().Undefined();
        });
    }
    /**
     * The directory class registers only bounded member operations and an explicit close method, and only
     * the open function exported by the module can create an authorization instance; it exposes no
     * lower-level directory number, generic POSIX dispatch, or arbitrary path access, and business
     * purpose is still limited by official TS consumers.
     * The method list is fixed, and the test target adds fault functions at module level without
     * modifying these capabilities.
     * Native member reads and writes are always anchored to the same directory inode.
     * The constructor token check also applies to a class function obtained by reflection.
     */
    static Napi::Function define(Napi::Env env) {
        return DefineClass(env, "PrivateDirectory", {
            InstanceMethod("read", &DirectoryWrap::read), InstanceMethod("entries", &DirectoryWrap::entries),
            InstanceMethod("createExclusive", &DirectoryWrap::createExclusive),
            InstanceMethod("archiveAttempt", &DirectoryWrap::archiveAttempt),
            InstanceMethod("replace", &DirectoryWrap::replace), InstanceMethod("remove", &DirectoryWrap::remove),
            InstanceMethod("close", &DirectoryWrap::close),
        });
    }
};

/**
 * The retention-manifest parameters contain only bounded relative names, exact sizes, and SHA256; a
 * size of zero allows empty evidence with a maximum of thirty-two MiB. The system streaming digest
 * returns no body and does not expand the general private-file object's two-megabyte read cap, and the
 * total inventory is checked again by the native retirement logic.
 */
RetentionFile retentionFile(const Napi::Value& value) {
    require(value.IsObject() && !value.IsArray(), "retention.argument");
    const auto item = value.As<Napi::Object>();
    const auto digest = text(item.Get("sha256"));
    require(digest.size() == 64 && digest.find_first_not_of("0123456789abcdef") == std::string::npos,
        "retention.digest");
    return {text(item.Get("path")), limit(item.Get("sizeBytes"), 32 * 1024 * 1024, 0), digest};
}
/**
 * The module entry creates only the current environment's class references and exports the directory
 * open and bounded Cookie metadata functions; the production target has no arbitrary descriptor
 * adoption, scheduling switch, or test export, and falls back to no JavaScript path access when public
 * POSIX capability is missing.
 * The build target requires Node-API nine, and each architecture compiles and loads its own
 * architecture's Mach-O.
 * The initialization function probes no Chrome, Keychain, or execution readiness and changes no
 * platform gate.
 */
Napi::Object initialize(Napi::Env env, Napi::Object exports) {
    /**
     * This module's own constructor references are released uniformly by the environment cleanup hook,
     * avoiding production and standalone test addons overwriting each other's Node environment instance
     * data when loaded together; the open function carries its own pointer, and the directory object
     * separately keeps a strong File constructor reference.
     * Workers initialize their own references in independent environments and do not use napi_value
     * across environments.
     * cleanup runs before environment destruction, and FunctionReference is not deferred to process
     * static destruction.
     * Exported functions save only fixed implementation state and read no configuration path or
     * environment fault switch.
     * The Directory transfer token is still managed by a finalizer-bearing External for exceptional
     * resources.
     * Native directory opening happens before constructing the wrapper, and a failure returns no empty
     * capability object.
     * Constructor-reference cleanup affects only module metadata and produces no file-commit success
     * fact.
     */
    auto* constructors = new Constructors();
    env.AddCleanupHook([](Constructors* owned) { delete owned; }, constructors);
    constructors->file = Napi::Persistent(FileWrap::define(env));
    constructors->directory = Napi::Persistent(DirectoryWrap::define(env));
    exports.Set("openPrivateDirectory", Napi::Function::New(env,
        [](const Napi::CallbackInfo& info) -> Napi::Value {
            return boundary(info.Env(), [&]() -> Napi::Value {
                require(info.Length() == 2 && info[1].IsBoolean(), "directory.open.arguments");
                auto* constructors = static_cast<Constructors*>(info.Data());
                auto token = transferToken(info.Env(),
                    Directory::open(text(info[0]), info[1].As<Napi::Boolean>().Value()),
                    "token.directory-before-external");
                return constructors->directory.New({token, constructors->file.Value()});
            });
        }, "openPrivateDirectory", constructors));
    /**
     * The Cookie interface requires a real string and an explicit retirement boolean argument; the lower
     * layer handles only the four members of the two fixed partition layouts and checks metadata only,
     * reading no body. Failure reuses the existing stable native error boundary and adds no host
     * loading, system credential access, or production-ready entry.
     * The sixty-four-megabyte quota is fixed on the dedicated metadata path, while general file
     * read/write and delete remain bounded by two megabytes.
     * The returned boolean only describes whether a verified member was encountered this time, and
     * commit uncertainty cannot become absence.
     */
    exports.Set("privateCookieFile", Napi::Function::New(env,
        [](const Napi::CallbackInfo& info) -> Napi::Value {
            return boundary(info.Env(), [&]() -> Napi::Value {
                require(info.Length() == 2 && info[1].IsBoolean(), "cookie.arguments");
                return Napi::Boolean::New(info.Env(), privateCookieFile(text(info[0]),
                    info[1].As<Napi::Boolean>().Value()));
            });
        }, "privateCookieFile"));
    /**
     * The two retention entries execute only finite objects already selected by the trusted host, and
     * path purpose, single link, owner, ACL, digest, and budget are still verified natively; the cache
     * is isolated before changing a read-only directory, and unknown members or flush/close failure keep
     * a recoverable error without exporting generic filesystem IPC.
     */
    exports.Set("retirePrivateEvidence", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 2, "retention.evidence-arguments");
            retirePrivateEvidence(text(info[0]), retentionFile(info[1]));
            return info.Env().Undefined();
        });
    }));
    exports.Set("retirePrivateInventory", Napi::Function::New(env, [](const Napi::CallbackInfo& info) -> Napi::Value {
        return boundary(info.Env(), [&]() -> Napi::Value {
            require(info.Length() == 4 && info[3].IsArray(), "retention.cache-arguments");
            const auto items = info[3].As<Napi::Array>(); require(items.Length() <= 4098, "retention.inventory-count");
            std::vector<RetentionFile> files;
            for (uint32_t index = 0; index < items.Length(); index++) files.push_back(retentionFile(items.Get(index)));
            retirePrivateInventory(text(info[0]), text(info[1]), text(info[2]), files);
            return info.Env().Undefined();
        });
    }));
    return exports;
}
}
#ifndef VERIQ_DARWIN_PRIVATE_TESTS
Napi::Object initializePrivateFiles(Napi::Env env, Napi::Object exports) {
    return veriq::darwin::initialize(env, exports);
}
NODE_API_MODULE(veriq_private_files, initializePrivateFiles)
#endif
