/**
 * Darwin file fundamentals first observe normal private file behavior through existing official consumers, and the test
 * does not import an unimplemented native adapter or build script; the temporary root's system alias is resolved only
 * by test preparation, and product directory access must still reject links on its own. Both consumers use the public
 * construction entry, avoiding reading files the test itself created directly and missing a platform dispatch gap.
 * Synthetic records have no credentials, stop proof, or distribution capability, and success only means that bounded
 * file operations can connect to an existing business interface. The same file runs on both architectures of a real
 * Mac, with test names and assertions kept consistent to compare results before and after implementation. Running on
 * Linux can only check test preparation and compatibility with existing paths, and cannot serve as Darwin failure or
 * pass evidence. Imports all point to currently existing source, so first-round failures do not come from an
 * unimplemented addon or build entry.
 */
import { requirePresent } from "@veriq/contracts/required";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
    mkdtemp,
    realpath,
    rm,
    writeFile,
    mkdir,
    chmod,
    symlink,
    link,
    rename,
    readFile,
    stat,
    readdir,
} from "node:fs/promises";
import {
    readFileSync,
    writeFileSync,
    renameSync,
    truncateSync,
    appendFileSync,
    openSync,
    closeSync,
    fstatSync,
    writeSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProcessRecords } from "../../src/execution/records.ts";
import { VaultFiles } from "../../src/credentials/files.ts";
import { darwinNative, type DarwinNative, type DarwinPrivateDirectory } from "../../src/native/darwin.ts";

/**
 * The macOS temporary directory may be exposed through a system alias, so first resolve the host temporary root and
 * then create this run's unique seven-hundred-permission directory; cleanup touches only the test directory returned by
 * mkdtemp, does not delete existing history, and does not pre-relax permissions or simulate file operations for
 * official consumers. realpath applies only to the temporary root provided by the operating system, and the official
 * interface never receives an authorization example accessed through an alias. The random directory created by mkdtemp
 * belongs to the current process user, satisfying the final private directory condition required by the read-only
 * record class. Any assertion or consumer error in the callback still enters finally, so a real RED leaves no visible
 * state for the next round. Each test creates its own directory, vault writes do not affect record enumeration, and
 * concurrency order is not used as a pass condition. The fixture performs no chmod or privileged operations; normal
 * samples carry the required access mode from creation.
 */
async function fixture(run: (directory: string) => Promise<void>): Promise<void> {
    const directory = await mkdtemp(join(await realpath(tmpdir()), "veriq-darwin-private-"));
    try {
        await run(directory);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

/**
 * The normal path of read-only history must actually return a usable session rather than interpreting a missing
 * directory capability as a missing record; the current macOS lacks the Linux proc filesystem, so this assertion will
 * preserve the actual failure of that gap, while the subsequent read proof uses the official record class. Records are
 * named according to the official Attempt member syntax, and the bounded text is a six-hundred-mode regular file owned
 * by the current user. open returning undefined is a failure here because the test previously created a definitely
 * existing private directory. This assertion makes the current Mac's capability gap appear as a product behavior
 * failure, not treating a missing record as expected success. names must return the unique regular member completely,
 * with a limit of exactly one, and cannot be replaced by filtering or reading only the directory path. read uses the
 * official sixty-five-thousand-five-hundred-thirty-six-byte limit and compares the parsed result, covering actual byte
 * reading and JSON decoding. The session is always closed after successful construction; a read or enumeration
 * assertion failure also cannot let the directory descriptor rely on garbage collection for release. Normal content has
 * no STOPPED state, so this basic test does not provide authorization for any process stop or history migration.
 */
test("ProcessRecords opens an existing private directory and reads its normal record", async () =>
    fixture(async (directory) => {
        const value = { state: "ALLOCATED", attemptId: "mac-normal" };
        await writeFile(join(directory, "mac-normal.json"), JSON.stringify(value), { mode: 0o600 });
        const records = await ProcessRecords.open(directory);
        assert.ok(records, "Existing private records directory must open successfully");
        try {
            assert.deepEqual(await records.names(1), ["mac-normal.json"]);
            assert.deepEqual(await records.read("mac-normal.json", 65536), value);
        } finally {
            await records.close();
        }
    }));

/**
 * Extended boundaries run only on actual Darwin, and an explicit Linux skip only indicates the platform is not
 * applicable and does not count as Mac pass evidence; the official loader still loads this architecture's artifact by
 * its fixed development location, and the test does not substitute the Linux filesystem for Mac native semantics. The
 * first two existing consumer cases continue to run across POSIX, keeping the same assertions for RED and GREEN. Each
 * subsequent case independently creates a real private directory and does not reuse permissions or file state left by
 * previous tests. The fault module is in a separate test output and is loaded together with the official module to
 * check export isolation. All synthetic content is public, with no real credentials or Chrome control endpoints.
 */
const mac = { skip: process.platform !== "darwin" };
const bytesLimit = 2 * 1024 * 1024;
/**
 * The fault interface only describes the three control functions appended by the standalone test module, and inherited
 * file operations still come from the official bounded interface consistent with production; the type is not passed to
 * the product loader, and business consumers are not allowed to obtain scheduling capability through environment
 * variables. phase corresponds to a fixed observation point beside a system call, and action selects only a bounded
 * error or progress mode. count is limited by the standalone native module's upper bound, and persistent interruption
 * cannot become an infinite test loop. setHook is used for real file changes to an already-open object and does not
 * accept forged metadata results. resetFaults is responsible for revoking function references and the remaining count,
 * and resource close is still the owner's responsibility. All tests obtain this narrower additional test type from an
 * explicit native-tests path.
 */
interface FaultNative extends DarwinNative {
    setFault(phase: string, action: string, count: number): void;
    setHook(phase: string, callback: (fd: number) => void): void;
    resetFaults(): void;
}

/**
 * The native fixture always first obtains an authorized object through the official directory open entry, then hands
 * the real object to behavior assertions; finally closes only this directory and leaves own files to the outer cleanup,
 * without bypassing any native identity check through a forged FileHandle or integer adoption. When the test calls
 * read, entries, replace, and remove, it still executes the same core code as production. Directory close occurs before
 * file cleanup, and rm success is not treated as native close proof. The standalone fault target uses the same helper
 * to keep ordinary open and subsequent operation order consistent. The native parameter allows only these two explicit
 * module objects and does not select a substitute implementation from environment variables. finally still propagates
 * close errors and does not use cleanup success to hide a necessary close failure. The inner callback may be
 * synchronous or asynchronous, and the native API itself still keeps synchronous bounded operations.
 */
async function nativeFixture(
    run: (directory: string, session: DarwinPrivateDirectory) => Promise<void> | void,
    native: DarwinNative = darwinNative(),
): Promise<void> {
    await fixture(async (directory) => {
        const session = native.openPrivateDirectory(directory, false);
        try {
            await run(directory, session);
        } finally {
            session.close();
        }
    });
}

/**
 * The error assertion checks a fixed English code and optional phase, ensuring the rejection comes from the expected
 * file boundary rather than a missing module, arbitrary exception, or test preparation error; a mismatch lets node:test
 * retain the original failure instead of swallowing the error into a missing or zero-byte result. The system permission
 * negative case additionally asserts it is not ENOENT, because a genuine rejection cannot become a credential absence.
 * The function records no text or paths and returns only type and field check results to assert. Codes and phases come
 * from native structured exceptions, not source file strings as behavior evidence. When phase is unspecified only the
 * code is compared, for scenarios where the kernel permits multiple exact rejection locations. Returning false makes
 * assert report a mismatch rather than accepting another class of error as expected.
 */
function failure(code: string, phase?: string): (error: unknown) => boolean {
    return (error) =>
        error instanceof Error &&
        (error as NodeJS.ErrnoException).code === code &&
        (phase === undefined || (error as Error & { phase: string }).phase === phase);
}

/**
 * The standalone fault module can only be loaded from this repository's explicit native-tests artifact location, and
 * the test always revokes scheduling in finally to avoid affecting the next normal assertion; it is a different binary
 * from the official module, and official consumers have no entry point to switch to the test artifact via environment
 * variable or at runtime. reset precedes directory close, preventing expected faults from continuing to pollute the
 * fixture's necessary resource release. Both modules use real POSIX and the same core implementation, without an
 * in-memory filesystem substitute. This function is not called on Linux, so lacking the Darwin Mach-O is not recorded
 * as a product RED.
 */
async function faultFixture(
    run: (directory: string, session: DarwinPrivateDirectory, native: FaultNative) => Promise<void> | void,
): Promise<void> {
    const native = createRequire(import.meta.url)(
        "../../build/native-tests/veriq_private_files_fault.node",
    ) as FaultNative;
    try {
        await nativeFixture(async (directory, session) => {
            try {
                await run(directory, session, native);
            } finally {
                native.resetFaults();
            }
        }, native);
    } finally {
        native.resetFaults();
    }
}

/**
 * Links and non-regular objects are verified with real filesystem members for NOFOLLOW, NONBLOCK, and single-link
 * constraints, and a legitimate directory name cannot authorize a FIFO or subdirectory; each negative case
 * independently removes its object, so later assertions do not unexpectedly hit another rejection branch due to earlier
 * residue. Reading a symbolic link must fail without returning the target's public synthetic content. A synchronous
 * read of a FIFO must not wait for another writing process, and type verification rejects immediately after opening.
 * The hard link uses the same current-user file, and exact six-hundred mode is still not enough to bypass the
 * single-link requirement. All members are created inside this run's unique fixture and do not touch system directories
 * or device nodes. After a second hard link is created, source changes from a legitimate sample to clearly invalid, and
 * the rejection reason is fixed as file.private. The directory and FIFO names contain no separators, so failure does
 * not occur early in the name check. Finally, enumerating the same anomalous directory must not produce a seemingly
 * normal set by filtering out non-regular items. The symbolic link points only to a file inside the fixture, and the
 * link must be rejected even if the target itself is private.
 */
test("native members reject links, hardlinks, directories and FIFOs", mac, async () =>
    nativeFixture(async (directory, session) => {
        await writeFile(join(directory, "source"), "public", { mode: 0o600 });
        await symlink("source", join(directory, "symbolic"));
        assert.throws(() => session.read("symbolic", 64));
        await link(join(directory, "source"), join(directory, "hard"));
        assert.throws(() => session.read("source", 64), failure("DARWIN_PRIVATE_INVALID", "file.private"));
        await mkdir(join(directory, "directory"), { mode: 0o700 });
        assert.throws(() => session.read("directory", 64), failure("DARWIN_PRIVATE_INVALID", "file.private"));
        execFileSync("mkfifo", [join(directory, "fifo")]);
        assert.throws(() => session.read("fifo", 64), failure("DARWIN_PRIVATE_INVALID", "file.private"));
        assert.throws(() => session.entries(8192));
    }),
);

/**
 * Directory ancestors, the final directory link, and overly wide permissions are verified with real objects to reject
 * read-only opening without repair, and legitimate creation occurs only with explicit create=true; the test harness has
 * already resolved the system temporary root, so rejection does not come from Mac's legitimate system tmp alias. Linked
 * ancestors and a linked final directory separately cover step-by-step openat rather than only checking the final path
 * string. A missing directory in read-only mode remains absent and must not be turned into success through mkdir.
 * Original wide permissions remain after failure, preventing initialization from quietly tightening old data. After
 * successfully creating multiple levels of directories, the actual mode is checked, proving the creation path really
 * connects to the native implementation. target is first created with the correct mode, so the link negative case does
 * not depend on a final directory permission error. The wide-mode negative case occurs at a direct real path, and the
 * rejection must be located at directory.private. missing remains uncreated after read-only failure, confirmed through
 * actual readdir. The subsequent explicit creation session is closed independently and does not reuse the descriptor
 * state of the previous failure.
 */
test("native directory traversal rejects links and never repairs read-only paths", mac, async () =>
    fixture(async (directory) => {
        const native = darwinNative(),
            target = join(directory, "target"),
            alias = join(directory, "alias");
        await mkdir(target, { mode: 0o700 });
        await symlink(target, alias);
        assert.throws(() => native.openPrivateDirectory(alias, false));
        assert.throws(() => native.openPrivateDirectory(join(alias, "child"), true));
        await chmod(target, 0o755);
        assert.throws(
            () => native.openPrivateDirectory(target, false),
            failure("DARWIN_PRIVATE_INVALID", "directory.private"),
        );
        assert.equal((await stat(target)).mode & 0o777, 0o755);
        const missing = join(directory, "missing");
        assert.throws(() => native.openPrivateDirectory(missing, false), failure("ENOENT"));
        assert.equal((await readdir(directory)).includes("missing"), false);
        const created = native.openPrivateDirectory(join(missing, "nested"), true);
        try {
            assert.equal((await stat(join(missing, "nested"))).mode & 0o777, 0o700);
        } finally {
            created.close();
        }
    }),
);

/**
 * Finite-argument negative cases run on a genuinely opened private directory, so failures must come from name or quota
 * checks rather than a missing addon; the UTF8 quota is computed in bytes, and an isolated surrogate code unit also
 * cannot be replaced by Node with another legitimate file name and continue access. The component rejects zero bytes,
 * both separator classes, dot directories, and names exceeding two hundred fifty-five bytes. The read limit must be
 * positive, and enumeration may be zero but not negative, fractional, or non-finite. The same valid session can then
 * still create and read normal files, and argument rejection does not corrupt its state. The official addon's export
 * list also proves there is no fault scheduling or raw descriptor adoption interface. The UTF8 counterexample in the
 * string argument is exactly over the byte limit, and character count cannot replace the byte check. The numeric array
 * contains NaN and Infinity, and a simple size comparison is insufficient to safely convert these values. Valid members
 * are created only after all argument errors, showing the error did not silently close the current directory. The
 * public export comparison does not inspect source text but observes the actually loaded binary object.
 */
test("native component and numeric limits are finite and production exports stay narrow", mac, async () =>
    nativeFixture((directory, session) => {
        assert.deepEqual(Object.keys(darwinNative()), [
            "openPrivateDirectory",
            "privateCookieFile",
            "retirePrivateEvidence",
            "retirePrivateInventory",
        ]);
        for (const name of ["", ".", "..", "a/b", "a\\b", "a\0b", "x".repeat(256), "é".repeat(128)])
            assert.throws(() => session.read(name, 64), failure("DARWIN_PRIVATE_INVALID", "name"));
        assert.throws(() => session.read("\ud800", 64), failure("DARWIN_PRIVATE_INVALID", "argument.unicode"));
        for (const limit of [-1, 0.5, NaN, Infinity, 8193, Number.MAX_SAFE_INTEGER])
            assert.throws(() => session.entries(limit), failure("DARWIN_PRIVATE_INVALID", "argument.limit"));
        for (const limit of [0, -1, 0.5, NaN, Infinity, bytesLimit + 1])
            assert.throws(() => session.read("valid", limit), failure("DARWIN_PRIVATE_INVALID", "argument.limit"));
        writeFileSync(join(directory, "valid"), "ok", { mode: 0o600 });
        assert.equal(session.read("valid", 2).toString(), "ok");
    }),
);

/**
 * After the directory is held, parent path renaming and old-path link replacement cannot redirect reads/writes to
 * another directory, and the test places same-named, different-content entries to observe actual anchoring; new
 * publication and deletion only affect the original inode, and the substitute directory's content and member set remain
 * unchanged. The anchor that needs renaming is a subdirectory inside the fixture, and cleanup is still limited to the
 * outer unique root. Reading an existing member, replacing new content, and retiring a member all use the same native
 * session. realpath is not called on production input; the old-path symlink is only an attacked name rather than a new
 * authorization. The substitute directory keeps its own public synthetic content, avoiding missing a wrong write
 * location by only checking the call's return value. moved and other are two real directories, so the same string path
 * cannot accidentally return the same content. After replace, the physical members of moved are read directly to verify
 * where publication actually occurred. After remove, the complete moved name set is compared, not relying only on a
 * read-missing error. other's same-named content stays as substitute throughout all operations, proving the anchor did
 * not drift.
 */
test("held directory operations survive parent rename and old-path link substitution", mac, async () =>
    fixture(async (directory) => {
        const anchor = join(directory, "anchor"),
            moved = join(directory, "moved"),
            other = join(directory, "other");
        await mkdir(anchor, { mode: 0o700 });
        await mkdir(other, { mode: 0o700 });
        await writeFile(join(anchor, "value"), "original", { mode: 0o600 });
        await writeFile(join(other, "value"), "substitute", { mode: 0o600 });
        const session = darwinNative().openPrivateDirectory(anchor, false);
        try {
            await rename(anchor, moved);
            await symlink(other, anchor);
            assert.equal(session.read("value", 64).toString(), "original");
            session.replace("value", `.${randomUUID()}.tmp`, Buffer.from("updated"), 64);
            assert.equal(await readFile(join(moved, "value"), "utf8"), "updated");
            session.remove("value", 64);
            assert.deepEqual(await readdir(moved), []);
            assert.equal(await readFile(join(other, "value"), "utf8"), "substitute");
        } finally {
            session.close();
        }
    }),
);

/**
 * Enumeration from zero quota to the actual boundary repeatedly observes the same directory, proving the cursor is
 * independent and one member beyond the quota produces an explicit overflow; upper-layer empty and containsOnly must
 * also see unknown regular members, and must not get a wrong empty result because a previous scan advanced a shared
 * offset. Name sorting is used only to compare the complete set, not to truncate or filter unknown items. The three
 * regular members have the correct mode, and the negative case comes only from the scan quota rather than another
 * metadata rejection. The subsequent complete scan with a quota of eight thousand one hundred ninety-two must not be
 * affected by the previous overflow. Vault's unknown temporary name keeps false and is not treated as an official list
 * allowed for recovery. After entries(2) stops early, entries(3) must still observe all members, directly covering the
 * independent cursor requirement. entries(0)'s names are intentionally empty, and overflow is the non-empty fact. The
 * maximum allowed quota of eight thousand one hundred ninety-two is also executed in an actual session, distinct from
 * only validating invalid numbers. Vault opens a separate official session to verify that this business consumer
 * likewise connects to native enumeration rather than a path fallback.
 */
test("bounded enumeration observes limit plus one and uses independent cursors", mac, async () =>
    nativeFixture(async (directory, session) => {
        for (const name of ["a", "b", "c"]) await writeFile(join(directory, name), name, { mode: 0o600 });
        assert.deepEqual(session.entries(0), { names: [], overflow: true });
        assert.equal(session.entries(2).overflow, true);
        assert.deepEqual(session.entries(3).names.sort(), ["a", "b", "c"]);
        assert.deepEqual(session.entries(8192).names.sort(), ["a", "b", "c"]);
        const files = await VaultFiles.acquire(directory);
        try {
            assert.equal(await files.empty(), false);
            assert.equal(await files.containsOnly(["profile.json"]), false);
        } finally {
            await files.close();
        }
    }),
);

/**
 * The log FD is exclusively created by the real native layer and explicitly mapped to child slot four, and after the
 * child writes and fsyncs, the parent still locates and reads from the original inode; another unmapped child checks
 * dev/ino, proving the parent number is not silently inherited as the same log capability. Node's child slot four need
 * not equal the parent number, and the test only uses the stdio array to establish the mapping explicitly. The File
 * strong reference persists through the synchronous child's real exit and the final read, without relying on garbage
 * collection or a temporary EOF. The shared write offset has advanced, and the parent read must still return the
 * complete opening content. Recreating a log with the same name must yield EEXIST, and the original bytes and original
 * File are not overwritten. The child uses only public synthetic content and does not run the C1 protocol or Chrome.
 * The child exit status is asserted together with stderr, and a Node command preparation error cannot impersonate a
 * non-inheritable FD. The unmapped check allows that number to be reused by another file inside the child, but forbids
 * the same dev/ino. The parent reads the text again by physical file and cross-checks it against the positioned
 * File.read result. finally explicitly closes the owner even when any child assertion fails.
 */
test("exclusive regular FD reaches only explicitly mapped CLI and remains parent-owned", mac, async () =>
    nativeFixture((directory, session) => {
        const file = session.createExclusive("cli.log");
        try {
            const info = fstatSync(file.fd);
            assert.equal(info.isFile(), true);
            assert.equal(info.mode & 0o777, 0o600);
            assert.equal(info.uid, requirePresent(process.getuid)());
            assert.equal(info.nlink, 1);
            assert.throws(() => session.createExclusive("cli.log"), failure("DARWIN_PRIVATE_IO", "create.open"));
            const child = spawnSync(
                process.execPath,
                ["-e", 'const fs=require("node:fs");fs.writeSync(4,"public-cli-log");fs.fsyncSync(4);'],
                {
                    stdio: ["ignore", "pipe", "pipe", "ignore", file.fd],
                    encoding: "utf8",
                },
            );
            assert.equal(child.status, 0, child.stderr);
            assert.equal(file.read(1024 * 1024).toString(), "public-cli-log");
            const identity = JSON.stringify({ dev: info.dev, ino: info.ino, fd: file.fd });
            const unrelated = spawnSync(
                process.execPath,
                [
                    "-e",
                    'const fs=require("node:fs"),v=JSON.parse(process.argv[1]);try{const s=fs.fstatSync(v.fd);pr' +
                        'ocess.exit(s.dev===v.dev&&s.ino===v.ino?1:0);}catch(e){if(e.code!=="EBADF")throw e;}',
                    identity,
                ],
                { encoding: "utf8" },
            );
            assert.equal(unrelated.status, 0, unrelated.stderr);
            assert.equal(readFileSync(join(directory, "cli.log"), "utf8"), "public-cli-log");
        } finally {
            file.close();
        }
    }),
);

/**
 * The close responsibility of a delivered File is independent of the directory session, and after the directory closes
 * and the original log is renamed, the parent must still read from the same inode; the new file swapped in under the
 * old name must keep different content, and File.read must not reopen a substitute log by path. A
 * two-hundred-fifty-five-byte ASCII name covers the positive single-component boundary allowed natively. The File
 * strong reference is kept throughout observation, and closing the directory does not depend on GC to decide log
 * survival. The original inode is still single-linked after renaming, without bypassing the nlink requirement.
 * Subsequent reads on an already-closed Directory must explicitly reject and must not automatically restore path
 * authorization. The outer fixture closes the directory one last time, incidentally covering idempotent close. retained
 * and substitute are written to two different inodes, so comparison can detect reopening by the old path. The parent
 * writes using the originally delivered File.fd without reacquiring path authorization. Both files ultimately reside in
 * the same unique fixture, and renaming does not broaden the cleanup scope. File.close executes regardless of which
 * assertion fails midway, avoiding leaking the borrowed original number.
 */
test("a delivered file survives directory close and keeps its inode after name replacement", mac, async () =>
    nativeFixture((directory, session) => {
        const name = "x".repeat(255),
            file = session.createExclusive(name);
        try {
            renameSync(join(directory, name), join(directory, "saved-original"));
            writeFileSync(join(directory, name), "substitute", { mode: 0o600 });
            session.close();
            writeSync(file.fd, "retained");
            assert.equal(file.read(64).toString(), "retained");
            assert.equal(readFileSync(join(directory, name), "utf8"), "substitute");
            assert.throws(() => session.read(name, 64), failure("DARWIN_PRIVATE_INVALID", "descriptor.closed"));
        } finally {
            file.close();
        }
    }),
);

/**
 * Repeated close must not touch the new file even after the kernel has reused the same number, and the standalone fault
 * target also verifies state revocation before a close error; the test synchronously opens the lowest free descriptor
 * to ensure reuse rather than merely asserting that the second close threw no exception. The first close fault occurs
 * after the real kernel close, and the fd getter must still reject. The later-opened file is closed by Node itself and
 * cannot be handed to the old native object. Write and fstat verify the new file is really alive, avoiding missing a
 * mistaken close by looking only at return codes. The fault plan is cleared in finally, and directory teardown does not
 * inherit the expected close error. A new file allocated by the kernel at the lowest free number must actually reuse
 * the old value, avoiding a test that never reaches the reuse scenario. The getter fails immediately after the fault,
 * proving object state revocation precedes reporting the error to the host. The new file's size of ten bytes comes only
 * from writing through the still-open substitute descriptor. Node closeSync only closes the new owner it created itself
 * and does not use the original object for cleanup.
 */
test("close revokes ownership before errors and repeated close preserves a reused descriptor", mac, async () =>
    faultFixture((directory, session, native) => {
        const file = session.createExclusive("first");
        const original = file.fd;
        native.setFault("close", "error", 1);
        assert.throws(() => file.close(), failure("DARWIN_PRIVATE_IO", "close"));
        assert.throws(() => file.fd, failure("DARWIN_PRIVATE_INVALID", "descriptor.closed"));
        const replacement = openSync(join(directory, "reused"), "wx+", 0o600);
        try {
            assert.equal(replacement, original);
            file.close();
            writeSync(replacement, "still-open");
            assert.equal(fstatSync(replacement).size, 10);
        } finally {
            closeSync(replacement);
            file.close();
        }
    }),
);

/**
 * Official Records retain the dedicated staging syntax and original scan quota, and an incomplete temporary text only
 * checks private metadata without parsing state; default names still reject staging, and unknown controlled-stop names
 * and invalid UTF8/JSON also cannot become trusted history. The one-hundred-forty-two-byte staging formed by the
 * longest one-hundred-character Attempt must remain compatible. Temporary members count toward the same scan quota as
 * official records, not computed after filtering. interrupted locates only that Attempt and does not accept a STOPPED
 * declaration in the temporary text. Official reading uses the fixed sixty-five-thousand-five-hundred-thirty-six-byte
 * limit. After all failures the original bytes are retained, and the observation process does not delete history or
 * repair permissions. The default names entry rejects staging, asserted separately from journalNames' dedicated
 * acceptance entry. When the same scan quota allows only one, the official and temporary items must produce an
 * over-limit. An orphan controlled-stop name is explicitly not in B's history allowlist. An incomplete temporary JSON
 * still retains its original bytes, and successfully recognizing interrupted does not mean parsing or authorizing it.
 */
test("formal Records preserves staging limits, strict parsing and unknown-history rejection", mac, async () =>
    fixture(async (directory) => {
        const id = "a".repeat(100),
            staging = `${id}.json.${randomUUID()}`;
        await writeFile(join(directory, staging), '{"state":', { mode: 0o600 });
        await writeFile(join(directory, "normal.json"), '{"state":"ALLOCATED"}', {
            mode: 0o600,
        });
        const records = await ProcessRecords.open(directory);
        assert.ok(records);
        try {
            await assert.rejects(records.names(2), /PROCESS_RECORD_NAME_INVALID/);
            await assert.rejects(records.journalNames(1), /PROCESS_RECORD_LIMIT_OR_TYPE/);
            const observed = await records.journalNames(2);
            assert.deepEqual(observed.names, ["normal.json"]);
            assert.deepEqual([...observed.interrupted], [id]);
            await writeFile(join(directory, "bad.json"), Buffer.from([0xff]), { mode: 0o600 });
            await assert.rejects(records.read("bad.json", 65536));
            await writeFile(join(directory, "unknown.controlled-stop.json"), "{}", {
                mode: 0o600,
            });
            await assert.rejects(records.names(8192), /PROCESS_RECORD_NAME_INVALID/);
            assert.equal(await readFile(join(directory, staging), "utf8"), '{"state":');
        } finally {
            await records.close();
        }
    }),
);

/**
 * Vault's original tiered read quota is verified through official consumers, and an existing small member exceeding the
 * boundary cannot become readable due to the native two-megabyte capability; native replace separately proves the
 * existing quota does not wrongly restrict new content, and the two parameter concepts must remain independent.
 * device's sixty-five-thousand-five-hundred-thirty-six and local-secrets' one megabyte cover smaller quotas
 * respectively. profile's two-megabyte hard limit is checked on both the read and new-write sides. Removing a genuinely
 * nonexistent member remains idempotent, and other read errors cannot map to undefined. An unknown temporary regular
 * member makes containsOnly return false, and the empty-directory judgment likewise retains the non-empty fact. The
 * large Buffer is used only for this fixture and is deleted by finally when the test completes, leaving no local cache.
 * Each over-limit member is read and then removed before preparing the next use, preventing earlier residue from
 * changing the subsequent rejection reason. The combination of a small original value with existingLimit512 and a
 * two-megabyte new text directly verifies parameter separation. Replacing an already-written large member with the
 * existing 65536 quota must be rejected, and must not opportunistically repair an over-limit old file. The unknown
 * temporary member only affects containsOnly and is not placed in the vault's official purpose allowlist.
 */
test("formal Vault preserves layered limits and native replacement separates existing limit", mac, async () =>
    nativeFixture(async (directory, session) => {
        const files = await VaultFiles.acquire(directory);
        try {
            for (const [name, size] of [
                ["device.json", 65537],
                ["local-secrets.json", 1024 * 1024 + 1],
                ["profile.json", bytesLimit + 1],
            ] as const) {
                await writeFile(join(directory, name), Buffer.alloc(size, 65), { mode: 0o600 });
                await assert.rejects(files.read(name), failure("DARWIN_PRIVATE_INVALID", "file.private"));
                await rm(join(directory, name));
            }
            await assert.rejects(files.write("profile.json", "a".repeat(bytesLimit + 1)), /VAULT_ENVELOPE_LIMIT/);
            assert.equal(await files.read("profile.json"), undefined);
            await files.remove("profile.json");
            await writeFile(join(directory, "device.json"), "small", { mode: 0o600 });
            session.replace("device.json", `.${randomUUID()}.tmp`, Buffer.alloc(bytesLimit, 66), 512);
            assert.equal(session.read("device.json", bytesLimit).length, bytesLimit);
            assert.throws(
                () => session.replace("device.json", `.${randomUUID()}.tmp`, Buffer.from("new"), 65536),
                failure("DARWIN_PRIVATE_INVALID", "file.private"),
            );
            await rm(join(directory, "device.json"));
            await writeFile(join(directory, ".old.tmp"), "public", { mode: 0o600 });
            assert.equal(await files.containsOnly(["profile.json"]), false);
        } finally {
            await files.close();
        }
    }),
);

/**
 * Read-only failure is compared with byte, mode, and name-set snapshots of a real wide-permission member before and
 * after, proving rejection does not automatically tighten permissions, rewrite content, or clean residue; the wrong uid
 * case separately uses sudo to change the owner of this dedicated marker member and restores it in finally, never
 * modifying system directories or accounts. When the current user cannot open another uid's six-hundred-mode file,
 * EACCES is also a correct fail-closed. Permission denial must not be ENOENT, otherwise business reads might treat an
 * existing secret as missing. The original owner is restored before fixture deletion, so a CI failure cannot leave a
 * root-owned residue. Here privileged commands are executed only on fixed marker names under the unique mkdtemp. The
 * wide-mode snapshot is taken before sudo, so ordinary read-only invariance and the genuine uid rejection are
 * separately observable. The root uid and the current runner uid are explicitly different, so a normal run as root
 * cannot mistake a normal sample for a wrong owner. After restoration, the complete text is read natively again,
 * proving the privileged fixture has returned to an inspectable state. No account is created, no global policy is
 * changed, and the owner of any system directory is not changed for the test.
 */
test("read-only rejection preserves bytes and modes and rejects a real wrong-owner member", mac, async () =>
    nativeFixture(async (directory, session) => {
        const path = join(directory, "owned-wrong-uid.json");
        await writeFile(path, "public-owner-fixture", { mode: 0o600 });
        await chmod(path, 0o644);
        const before = {
            bytes: await readFile(path),
            mode: (await stat(path)).mode,
            names: await readdir(directory),
        };
        assert.throws(
            () => session.read("owned-wrong-uid.json", 64),
            failure("DARWIN_PRIVATE_INVALID", "file.private"),
        );
        assert.deepEqual(
            {
                bytes: await readFile(path),
                mode: (await stat(path)).mode,
                names: await readdir(directory),
            },
            before,
        );
        await chmod(path, 0o600);
        assert.notEqual(requirePresent(process.getuid)(), 0);
        execFileSync("sudo", ["-n", "chown", "0", path]);
        try {
            assert.throws(
                () => session.read("owned-wrong-uid.json", 64),
                (error: unknown) => error instanceof Error && (error as NodeJS.ErrnoException).code !== "ENOENT",
            );
        } finally {
            execFileSync("sudo", ["-n", "chown", String(requirePresent(process.getuid)()), path]);
        }
        assert.equal(session.read("owned-wrong-uid.json", 64).toString(), "public-owner-fixture");
    }),
);

/**
 * Each replace phase independently injects a fixed EIO in the same real implementation; before publication the old text
 * must be retained and only this run's temporary inode cleaned, while after publication the new text must be retained
 * with an explicit COMMIT_UNCONFIRMED; another staging in the directory is never part of the current cleanup
 * authorization.
 * write, file flush, and rename failures occur before official content publication.
 * Parent directory flush and necessary close failures occur after the kernel rename succeeds.
 * Assertions check the exception code, phase, final bytes, and complete name set together.
 * There is no automatic transaction retry or treating readable content as a persistent commit success.
 * Each parameterized case uses an independent fixture, so a previous phase error does not pollute subsequent phases.
 * unrelated-staging's name and text remain before and after the error, and absence of residue cannot be achieved by
 * wiping the whole directory.
 * After publication value must be new, and the old value appearing instead indicates a disallowed rollback.
 * Before publication value must be old, and a rejection return must not hide an early write to the official member.
 * The exact name set requires this run's temporary file to be cleaned or published, and does not accept extra unknown
 * residue.
 */
for (const [phase, published] of [
    ["replace.write", false],
    ["replace.file-sync", false],
    ["replace.rename", false],
    ["replace.directory-sync", true],
    ["replace.close", true],
] as const) {
    test(`replace failure preserves the publication contract: ${phase}`, mac, async () =>
        faultFixture((directory, session, native) => {
            writeFileSync(join(directory, "value"), "old", { mode: 0o600 });
            writeFileSync(join(directory, "unrelated-staging"), "untouched", { mode: 0o600 });
            const temporary = `.${randomUUID()}.tmp`;
            native.setFault(phase, "error", 1);
            assert.throws(
                () => session.replace("value", temporary, Buffer.from("new"), 64),
                failure(published ? "COMMIT_UNCONFIRMED" : "DARWIN_PRIVATE_IO", phase),
            );
            assert.equal(readFileSync(join(directory, "value"), "utf8"), published ? "new" : "old");
            assert.equal(readFileSync(join(directory, "unrelated-staging"), "utf8"), "untouched");
            assert.deepEqual(session.entries(3).names.sort(), ["unrelated-staging", "value"]);
        }),
    );
}

/**
 * Retirement faults separately cover before unlink, directory flush, and necessary close, requiring the uncertain code
 * only after the kernel actually deletes successfully; nonexistence after publication still cannot be upgraded to
 * persistent success, and a pre-publication error must not delete the old file or rewrite its bytes. Each error has an
 * exact remove phase, so it does not accidentally hit the test preparation's open step. After deletion, the original
 * directory's real name set confirms the content is not recreated by a rollback. Before deletion the original text can
 * still be read from the same native session. Fault state is revoked before the fixture closes, and resource teardown
 * does not inherit expected errors. The removed boolean comes from an explicit parameter table, not from guessing
 * submission from a read failure or exception message. Before deletion the old text is still checked through native
 * read, proving it was not secretly truncated or overwritten. After deletion the empty set is observed through actual
 * enumeration, and the exception must still be the uncertain code. The remove.close injection occurs after the real
 * close, and does not use an unreleased fd as a test substitute.
 */
for (const [phase, removed] of [
    ["remove.unlink", false],
    ["remove.directory-sync", true],
    ["remove.close", true],
] as const) {
    test(`remove failure preserves the retirement contract: ${phase}`, mac, async () =>
        faultFixture((directory, session, native) => {
            writeFileSync(join(directory, "value"), "old", { mode: 0o600 });
            native.setFault(phase, "error", 1);
            assert.throws(
                () => session.remove("value", 64),
                failure(removed ? "COMMIT_UNCONFIRMED" : "DARWIN_PRIVATE_IO", phase),
            );
            assert.deepEqual(session.entries(1).names, removed ? [] : ["value"]);
            if (!removed) assert.equal(session.read("value", 64).toString(), "old");
        }),
    );
}

/**
 * Exclusive creation of an ordinary log must not deliver a File when file or parent directory flush fails, and the test
 * requires that its own new member is exactly cleaned while the existing directory remains usable; these two failures
 * must not impersonate delivery success through a later garbage-collection close or a visible empty file.
 * Failure affects only the new name, and previously existing regular members' bytes remain unchanged.
 * Cleanup after a directory flush failure also needs its own directory flush, and any uncertainty must propagate.
 * Each phase runs independently, with the fault target and production sharing the same creation core path.
 * Real child delivery of a successful log FD is checked by the earlier standalone case.
 * The existing member exists before the new creation, so error cleanup cannot delete the entire directory to achieve an
 * empty result.
 * File flush and directory flush are two different phases, each triggered once in a parameterized case.
 * The native API throws instead of returning a File, so the parent cannot accidentally use an incompletely flushed log.
 * After failure the original member can still be read from the same session, and the directory owner has not been
 * revoked.
 */
for (const phase of ["create.file-sync", "create.directory-sync"]) {
    test(`exclusive file is not delivered before required durability: ${phase}`, mac, async () =>
        faultFixture((directory, session, native) => {
            writeFileSync(join(directory, "existing"), "old", { mode: 0o600 });
            native.setFault(phase, "error", 1);
            assert.throws(() => session.createExclusive("new-log"), failure("DARWIN_PRIVATE_IO", phase));
            assert.deepEqual(session.entries(1).names, ["existing"]);
            assert.equal(session.read("existing", 64).toString(), "old");
        }),
    );
}

/**
 * Short writes, short reads, and one EINTR complete the remaining bytes using real files, while persistent interruption
 * and zero progress fail after a fixed upper bound; the test checks the final complete text or retained old value
 * respectively, and cannot pass by loosening length assertions, sleeping, or ignoring exceptions. The short action
 * tightens this real system request to one byte, after which the official progress loop continues. A single EINTR does
 * not swallow subsequent system failure, and sixty-four persistent interruptions must terminate. Zero write fails
 * before publication and cleans this run's temporary inode. Zero read encounters EOF before the originally expected
 * length and must reject partial text. All paths use bounded public synthetic content, with no infinite memory or
 * timing stress test. Two successful writes to the same name cover both first creation and replacement of an existing
 * member. Sixty-four EINTRs reach the native fixed threshold, asserting the exact write phase rather than a timeout.
 * Zero read and zero write are rejected at different phases, and the same generalized error cannot hide partial
 * returns. The final name set contains only value, and failure leaves no ownerless temporary member.
 */
test("short I/O and bounded EINTR preserve complete bytes and reject zero progress", mac, async () =>
    faultFixture((directory, session, native) => {
        for (const action of ["short", "eintr"]) {
            native.setFault("replace.write", action, 1);
            session.replace("value", `.${randomUUID()}.tmp`, Buffer.from("complete"), 64);
            native.setFault("read", action, 1);
            assert.equal(session.read("value", 64).toString(), "complete");
        }
        native.setFault("replace.write", "eintr", 64);
        assert.throws(
            () => session.replace("value", `.${randomUUID()}.tmp`, Buffer.from("new"), 64),
            failure("DARWIN_PRIVATE_IO", "replace.write"),
        );
        native.setFault("replace.write", "zero", 1);
        assert.throws(
            () => session.replace("value", `.${randomUUID()}.tmp`, Buffer.from("new"), 64),
            failure("DARWIN_PRIVATE_INVALID", "replace.write-zero"),
        );
        native.setFault("read", "zero", 1);
        assert.throws(() => session.read("value", 64), failure("DARWIN_PRIVATE_INVALID", "read.short"));
        native.resetFaults();
        assert.equal(readFileSync(join(directory, "value"), "utf8"), "complete");
        assert.deepEqual(session.entries(1).names, ["value"]);
    }),
);

/**
 * Real growth, truncation, and same-length overwrite during reading are performed on the already-open inode, and the
 * native layer must not return a half segment or changed text; name replacement only allows reading the original inode
 * or an explicit change rejection, and never switches to the new name's substitute bytes. Observation points are after
 * fstat and after the text is fully read, covering metadata checks before and after reading. Modifications occur inside
 * the same native call through synchronous filesystem operations, without relying on racing timing or sleep. The
 * changed file is retained for test verification, and a read failure cannot automatically roll back content. The
 * substitute text under the new name differs from the old text, so an error path that reopens will be found by actual
 * value comparison. overwrite and the original text are both eight bytes, so an implementation that only compares
 * length cannot satisfy this case. Growth and truncation change the upper and lower boundaries respectively, avoiding
 * coverage of only one direction. After replacing the name, only original or an explicit read.changed is legitimate,
 * and substitute is never legitimate. After the read completes, append and overwrite the tail bytes for checking,
 * rather than only verifying the length at read start.
 */
test("reads reject real growth, truncation and overwrite and retain the opened inode", mac, async () =>
    faultFixture((directory, session, native) => {
        const path = join(directory, "value");
        for (const change of [
            () => appendFileSync(path, "+"),
            () => truncateSync(path, 1),
            () => writeFileSync(path, "changed!"),
        ]) {
            writeFileSync(path, "original", { mode: 0o600 });
            native.setHook("read.after-stat", change);
            assert.throws(
                () => session.read("value", 64),
                (error: unknown) =>
                    error instanceof Error && (error as NodeJS.ErrnoException).code === "DARWIN_PRIVATE_INVALID",
            );
        }
        writeFileSync(path, "original");
        native.setHook("read.after-stat", () => {
            renameSync(path, join(directory, "saved"));
            writeFileSync(path, "substitute", { mode: 0o600 });
        });
        let result: string | undefined;
        try {
            result = session.read("value", 64).toString();
        } catch (error) {
            assert.equal(failure("DARWIN_PRIVATE_INVALID", "read.changed")(error), true);
        }
        if (result !== undefined) assert.equal(result, "original");
        assert.equal(readFileSync(path, "utf8"), "substitute");
        writeFileSync(path, "original");
        native.setHook("read.after-bytes", () => appendFileSync(path, "+"));
        assert.throws(() => session.read("value", 64), failure("DARWIN_PRIVATE_INVALID", "read.changed"));
    }),
);

/**
 * Pre-publication cleanup must decide deletion by this run's temporary inode identity, and the test swaps the temporary
 * name for another file at the real file-flush observation point before injecting failure; the foreign substitute and
 * old staging must both be retained, and the original official text must not be modified. The originally owned inode is
 * moved to another name inside the fixture, and is not deleted to mask the identity change. The temporary substitute
 * text is a public marker, and the actual path is read at the end to confirm no mistaken deletion. The fault occurs
 * before rename, so the official target must still be old content. This test does not assume POSIX can isolate
 * arbitrary malicious code with the same uid, and only checks the explicit failure cleanup scope. owned-saved retains
 * the original temporary inode and the written new text, making it easy to verify the current substitute is indeed
 * different. This failure occurs at the file-sync observation point, with no official rename success fact yet. The
 * foreign bytes in the temporary real path must still be readable after cleanup. The fixture finally cleans both public
 * objects, and the official failure cleanup did not overstep to remove either.
 */
test("failed replacement cleanup never deletes a foreign temporary-name replacement", mac, async () =>
    faultFixture((directory, session, native) => {
        const temporary = `.${randomUUID()}.tmp`;
        writeFileSync(join(directory, "value"), "old", { mode: 0o600 });
        native.setHook("replace.file-sync", () => {
            renameSync(join(directory, temporary), join(directory, "owned-saved"));
            writeFileSync(join(directory, temporary), "foreign", { mode: 0o600 });
        });
        native.setFault("replace.file-sync", "error", 1);
        assert.throws(
            () => session.replace("value", temporary, Buffer.from("new"), 64),
            failure("DARWIN_PRIVATE_IO", "replace.file-sync"),
        );
        assert.equal(readFileSync(join(directory, temporary), "utf8"), "foreign");
        assert.equal(readFileSync(join(directory, "value"), "utf8"), "old");
        assert.equal(readFileSync(join(directory, "owned-saved"), "utf8"), "new");
    }),
);

/**
 * The ACL fixture uses only the system chmod to set synthetic entries on this run's unique directory or regular
 * members, and all commands are executed as argument arrays with finally clearing own test ACLs; the production
 * implementation always only queries and never calls this helper to repair real profiles or system directories. The
 * original ls output of the ACL is used to compare the same object before and after, not treating mode bits as ACL
 * content. The target of chmod -N comes from the fixture's fixed path and cannot be selected by product input or
 * environment configuration. The public permission entries contain only the test identity and public synthetic content,
 * with no real credentials. Failure to prepare the ACL makes the test genuinely fail, rather than skipping and then
 * claiming the Mac boundary passed.
 */
function acl(path: string, entry?: string): void {
    execFileSync("/bin/chmod", entry ? ["+a", entry, path] : ["-N", path]);
}
/**
 * The ACL snapshot directly invokes the system ls extended-permission listing, comparing the original output to see
 * whether the same test object was modified by the native read-only rejection path; names and times stay within the
 * same check, so no actual entry needs to be parsed or discarded to manufacture equality. The argument array does not
 * pass through a shell, and special characters in the path do not become commands. Output comes only from the public
 * synthetic fixture and contains no real credential text. An unknown command failure directly fails the test, and does
 * not return an empty string to pretend there is no ACL.
 */
function aclSnapshot(path: string): string {
    return execFileSync("/bin/ls", ["-lde", path], { encoding: "utf8" });
}

/**
 * A directory with exact seven-hundred mode can still grant other identities access through an extended ACL, so both
 * real ALLOW and only_inherit ALLOW must be rejected, and the ACL and mode remain unchanged before and after failure;
 * read-only Records.open likewise cannot interpret rejection as a missing directory. only_inherit currently does not
 * grant access to the directory itself, but may authorize subsequently created temporary secret members. The two
 * negative cases create new directories separately, leaving no grant entry between tests. The ACL snapshot comes from
 * the system's actual list, and comparison does not automatically clear it to pass. Cleanup runs in finally only after
 * all assertions finish, not as part of the official consumer path. The test directory's ancestors are not modified,
 * and the user home and system tmp ACLs remain.
 */
for (const entry of ["everyone allow search", "everyone allow read,file_inherit,directory_inherit,only_inherit"]) {
    test(`private directory rejects extended grants unchanged: ${entry}`, mac, async () =>
        fixture(async (directory) => {
            acl(directory, entry);
            try {
                assert.equal((await stat(directory)).mode & 0o777, 0o700);
                const before = aclSnapshot(directory);
                assert.throws(
                    () => darwinNative().openPrivateDirectory(directory, false),
                    failure("DARWIN_PRIVATE_INVALID", "acl.allow"),
                );
                await assert.rejects(ProcessRecords.open(directory), failure("DARWIN_PRIVATE_INVALID", "acl.allow"));
                assert.equal(aclSnapshot(directory), before);
            } finally {
                acl(directory);
            }
        }),
    );
}

/**
 * An ACL ALLOW on an ordinary six-hundred file is part of this bounded policy rejection set even if it grants the
 * current owner, and the official Vault cannot turn a check error into undefined; the same inode's text, mode, and ACL
 * are fully compared before and after failure, proving reading does not repair permissions. The everyone grant covers a
 * real additional read permission, and the owner grant covers the conservative policy that needs no principal parsing.
 * The File is first created with six-hundred mode and then entries are set through the real system ACL API. The
 * directory session is opened before the member ACL is added, and member reads must still be verified independently
 * each time. Final cleanup first removes the current test file's ACL, preventing deny or inheritance state from
 * polluting the outer rm.
 */
test("private member grants including owner ALLOW fail unchanged through native and Vault", mac, async () =>
    nativeFixture(async (directory, session) => {
        const path = join(directory, "profile.json"),
            owner = execFileSync("id", ["-un"], { encoding: "utf8" }).trim();
        await writeFile(path, "public-acl", { mode: 0o600 });
        const files = await VaultFiles.acquire(directory);
        try {
            for (const entry of ["everyone allow read", `user:${owner} allow read`]) {
                acl(path, entry);
                try {
                    assert.equal((await stat(path)).mode & 0o777, 0o600);
                    const before = {
                        bytes: await readFile(path),
                        mode: (await stat(path)).mode,
                        acl: aclSnapshot(path),
                    };
                    assert.throws(
                        () => session.read("profile.json", 64),
                        failure("DARWIN_PRIVATE_INVALID", "acl.allow"),
                    );
                    await assert.rejects(files.read("profile.json"), failure("DARWIN_PRIVATE_INVALID", "acl.allow"));
                    assert.deepEqual(
                        {
                            bytes: await readFile(path),
                            mode: (await stat(path)).mode,
                            acl: aclSnapshot(path),
                        },
                        before,
                    );
                } finally {
                    acl(path);
                }
            }
        } finally {
            await files.close();
            acl(path);
        }
    }),
);

/**
 * No extended ACL and a complete DENY-only list should both be accepted by the bounded policy, and the test sets
 * deny-delete entries on a real directory and file respectively and continues reading; an inherited DENY likewise does
 * not add permissions for other identities, and reading still uses the actual public API rather than inferring from
 * mode bits. After file_inherit is added to the directory, members created afterward carry a real inherited DENY. DENY
 * may prevent later deletion, so finally first removes all own-object entries before handing off to fixture cleanup.
 * Successful reading only means the permission policy allows it and does not promise that every write operation under
 * this DENY can succeed. The original ACL is not cleared by the native implementation, and the system list should still
 * contain deny records after success. The mode and owner checks continue to apply, and DENY is not used to relax Unix
 * privacy requirements.
 */
test("absent ACL and inherited deny-only ACL retain the private file boundary", mac, async () =>
    fixture(async (directory) => {
        acl(directory);
        let session = darwinNative().openPrivateDirectory(directory, false);
        session.close();
        acl(directory, "everyone deny delete,file_inherit,directory_inherit");
        const path = join(directory, "value");
        try {
            await writeFile(path, "public-deny", { mode: 0o600 });
            session = darwinNative().openPrivateDirectory(directory, false);
            try {
                assert.match(aclSnapshot(path), /deny/);
                assert.equal(session.read("value", 64).toString(), "public-deny");
                assert.equal(session.entries(1).overflow, false);
                assert.match(aclSnapshot(path), /deny/);
            } finally {
                session.close();
            }
        } finally {
            acl(path);
            acl(directory);
        }
    }),
);

/**
 * When an inherited ALLOW appears after the directory is held, the new temporary file must be rejected before any text
 * is written, and the test checks at the real acl query observation point that the new inode length is still zero; old
 * official content is retained, and this run's temporary member is cleaned only by its own identity. The directory
 * session is opened first, then an only_inherit grant is added, covering the risk that subsequently created files
 * inherit it. The first query targets an existing official member, and the second targets this run's exclusive
 * temporary inode. The observation callback only reads via fstat and does not forge ACL or metadata check results.
 * Rejection occurs before writing text, and a pre-commit rollback alone cannot hide that a new secret was exposed.
 * finally clears the directory test ACL, and the official implementation itself has no repair path.
 */
test("newly inherited ALLOW on a temporary file fails before any secret write", mac, async () =>
    faultFixture((directory, session, native) => {
        const path = join(directory, "value");
        writeFileSync(path, "old", { mode: 0o600 });
        acl(directory, "everyone allow read,file_inherit,only_inherit");
        let observed = false;
        try {
            native.setHook("acl.get", () =>
                native.setHook("acl.get", (fd) => {
                    assert.equal(fstatSync(fd).size, 0);
                    observed = true;
                }),
            );
            assert.throws(
                () => session.replace("value", `.${randomUUID()}.tmp`, Buffer.from("public-new-secret"), 64),
                failure("DARWIN_PRIVATE_INVALID", "acl.allow"),
            );
            assert.equal(observed, true);
            assert.equal(readFileSync(path, "utf8"), "old");
            assert.deepEqual(session.entries(1).names, ["value"]);
        } finally {
            acl(directory);
        }
    }),
);

/**
 * ACL query, validation, iteration, tag, and release each inject a phase error beside the real call, and no error can
 * be treated as an empty ACL or missing member; the test uses a deny-only object to ensure a successful query really
 * returns an iterable list, and does not skip the tested branch due to lacking an ACL. The official addon has no
 * setFault, and the standalone module still executes the same public ACL implementation. The release phase injects
 * after the real acl_free, verifying exception cleanup does not free the same object again. Each error checks a fixed
 * code and exact phase, rather than allowing any exception to pass. After clearing the fault, the same session can read
 * again, and the file text and ACL were not modified by the failure path. Final ACL revocation belongs only to own
 * fixture teardown.
 */
for (const phase of ["acl.get", "acl.valid", "acl.entry", "acl.tag", "acl.free"]) {
    test(`ACL inspection failure stays closed: ${phase}`, mac, async () =>
        faultFixture((directory, session, native) => {
            const path = join(directory, "value");
            writeFileSync(path, "public", { mode: 0o600 });
            acl(path, "everyone deny delete");
            try {
                native.setFault(phase, "error", 1);
                assert.throws(() => session.read("value", 64), failure("DARWIN_PRIVATE_IO", phase));
                native.resetFaults();
                assert.equal(session.read("value", 64).toString(), "public");
                assert.match(aclSnapshot(path), /deny/);
            } finally {
                acl(path);
            }
        }),
    );
}

/**
 * Missing ACL attributes and a real empty list are two independent representations, and the test target selects returns
 * respectively on an existing and verified regular member; a missing ENOENT must only be absorbed internally, while a
 * query denial or unknown empty return must throw an ACL error rather than a credential absence. The acl-empty action
 * calls real acl_init(0) and then executes the same acl_valid and Darwin iteration rules as production. The acl-absent
 * action only replaces this round's attribute query return, and the file itself always exists with six-hundred mode.
 * acl-denied returns the real error number EACCES, and an empty query cannot be treated as no ACL. acl-unknown has no
 * errno and still remains fail-closed without constructing ENOENT. After the second-round read revokes the action, the
 * actual host ACL API is called again, proving the file was not modified by the failure path. The test only verifies
 * the standalone scheduling boundary and does not claim the simulated attribute representation is the actual return
 * type of the host filesystem. The official binary does not contain these four action branches, and export isolation is
 * checked by the actual loading assertion. The real default no-ACL and inherited DENY samples are checked directly in
 * another no-injection case.
 */
for (const [action, accepted] of [
    ["acl-absent", true],
    ["acl-empty", true],
    ["acl-denied", false],
    ["acl-unknown", false],
] as const) {
    test(`ACL property representation stays separate from file existence: ${action}`, mac, async () =>
        faultFixture((directory, session, native) => {
            writeFileSync(join(directory, "value"), "public", { mode: 0o600 });
            native.setFault("acl.get", action, 1);
            if (accepted) assert.equal(session.read("value", 64).toString(), "public");
            else assert.throws(() => session.read("value", 64), failure("DARWIN_PRIVATE_ACL", "acl.get"));
            native.resetFaults();
            assert.equal(session.read("value", 64).toString(), "public");
        }),
    );
}

/**
 * The same-named weak inline symbol of Darwin dynamic modules once caused the standalone fault object to silently
 * execute the production empty observation point, so both load orders must actually trigger the fault in a fresh Node
 * process; appending an assertion only in the currently loaded process is insufficient to exclude the effect of an
 * earlier loaded module occupying the symbol. prod-first loads the production module first, covering the scheduling
 * failure observed in the first-round actual forty cases. fault-first loads the fault module first, preventing the
 * reverse merge from accidentally granting fault capability to the official module. Both modules open independent
 * directory sessions on the same real fixture, with the same interface shape but different native type identities. The
 * fault plan is set first, then an official replace is executed, which must succeed and must not consume the fault
 * count. The subsequent fault replace must throw a fixed EIO at the replace.write phase and must not publish because
 * there is no hook. The native official exports exactly contain directory, Cookie, and two bounded retention entries,
 * and do not accept scheduling or arbitrary descriptor adoption. The child's actual exit status is checked together
 * with stderr, and a preparation error does not count as correctly activating the observation point. The child finally
 * performs reset, close, and rm, preserving fault revocation and resource owner responsibility. The path is passed as
 * an argument array, and Node eval does not concatenate user file names or shell code. The fixture is created from the
 * system's real tmp root, still not letting the product automatically resolve system aliases. All the original
 * forty-case behavior assertions are retained, and these two cases are only causal regressions for load isolation. An
 * explicit skip on local Linux is not evidence that either load order above passed.
 */
for (const order of ["prod-first", "fault-first"]) {
    test(`production and fault module activation stays isolated in a fresh process: ${order}`, mac, () => {
        const script = [
            'import assert from "node:assert/strict";import {createRequire} from "node:module";import {mkdtempSy' +
                'nc,realpathSync,rmSync} from "node:fs";import {join} from "node:path";import {tmpdir} from "nod' +
                'e:os";import {randomUUID} from "node:crypto";',
            "const require=createRequire(import.meta.url),[order,production,faultPath]=process.argv.slice(1),loa" +
                "ded={};",
            'for(const key of order==="prod-first"?["prod","fault"]:["fault","prod"])loaded[key]=require(key==="' +
                'prod"?production:faultPath);',
            'const directory=mkdtempSync(join(realpathSync(tmpdir()),"veriq-module-isolation-")),prod=loaded.pro' +
                "d.openPrivateDirectory(directory,false),fault=loaded.fault.openPrivateDirectory(directory,false" +
                ");",
            "try{",
            `    loaded.fault.setFault("replace.write","error",1);prod.replace("production",\`.\${randomUUID()}.tm` +
                'p`,Buffer.from("public"),64);assert.equal(prod.read("production",64).toString(),"public");',
            `    assert.throws(()=>fault.replace("fault",\`.\${randomUUID()}.tmp\`,Buffer.from("public"),64),error=` +
                '>error.code==="DARWIN_PRIVATE_IO"&&error.phase==="replace.write");assert.deepEqual(Object.keys(' +
                'loaded.prod),["openPrivateDirectory","privateCookieFile","retirePrivateEvidence","retirePriva' +
                'teInventory"]);',
            "}finally{loaded.fault.resetFaults();fault.close();prod.close();rmSync(directory,{recursive:true,for" +
                "ce:true});}",
        ].join("\n");
        const child = spawnSync(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                script,
                order,
                fileURLToPath(new URL("../../build/darwin/veriq_private_files.node", import.meta.url)),
                fileURLToPath(new URL("../../build/native-tests/veriq_private_files_fault.node", import.meta.url)),
            ],
            { encoding: "utf8" },
        );
        assert.equal(child.status, 0, child.stderr);
    });
}

/**
 * The transfer token test records only this run's real descriptor and inode identity borrowed from an existing native
 * ACL observation point, and adds no directory fd export or arbitrary number adoption interface; the identity is used
 * only to assert closure and cleanup of a known leak, and cannot grant the official product access to another file. dev
 * and ino come from the same fstat at the observation point, avoiding finally mistakenly closing a stranger object that
 * is later reused. Each sample holds only its own captured value, and numeric state is not shared between tests. Native
 * File/Directory retain normal close responsibility, and the test does not construct a fake FileHandle.
 */
interface CapturedDescriptor {
    fd: number;
    dev: number;
    ino: number;
}

/**
 * The descriptor after token creation failure must be really closed, and the assertion directly calls fstat and
 * requires EBADF; it does not assume the resource is released just by seeing a fixed exception code or that the file
 * still exists, nor swallow other kernel errors into a correct close. A missing capture first makes assert fail,
 * preventing a false pass without executing the actual native observation point. Synchronous fstat creates no new
 * descriptor, and observation itself does not change the allocation of the measured number. The closed state is
 * independent of directory member existence; the file may have been persistently created but must not leave an
 * ownerless live fd. This helper does not call close, so the assertion itself does not repair the measured leak.
 */
function assertCapturedClosed(value: CapturedDescriptor | undefined): void {
    assert.ok(value, "Native descriptor must be captured before token handoff");
    assert.throws(
        () => fstatSync(value.fd),
        (error: unknown) => error instanceof Error && (error as NodeJS.ErrnoException).code === "EBADF",
    );
}

/**
 * The first-round real RED still needs to clean this run's definitely leaked own descriptor, and finally closes only
 * when the number's dev/ino still match the captured object; an already-closed or reused stranger object is not
 * touched, and cleanup occurs after the failing assertion, so the repair result cannot be passed off as native pass.
 * Here only two deterministic samples are compensated, without creating real memory pressure or infinitely repeating
 * failures. The original Transfer heap allocation gap is still fixed by product RAII, and test cleanup is not the same
 * as correcting the implementation. EBADF is the only cleanup query error that can be ignored, and other failures
 * continue to fail the test. This path belongs only to standalone test code, and production has no function that takes
 * ownership from a number.
 */
function cleanupCaptured(value: CapturedDescriptor | undefined): void {
    if (!value) return;
    try {
        const info = fstatSync(value.fd);
        if (info.dev === value.dev && info.ino === value.ino) closeSync(value.fd);
    } catch (error) {
        if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "EBADF") throw error;
    }
}

/**
 * After a normal token handover only the delivered object has close responsibility; after an explicit close the same
 * kernel number is reused, and closing the old object again must preserve the new file; at most thirty-two owned empty
 * files fill the empty slots below the number to obtain exact reuse, without turning the test into a descriptor stress
 * experiment. Each opened Node file records an independent inode, and repeated close cannot delete or mistakenly close
 * these owners. The loop explicitly fails if the fixed upper bound is reached without reuse, rather than opening
 * infinitely or lowering the assertion. finally closes all descriptors the test opened itself, including those from an
 * early failure or unexpected exception. The delivered object stays strongly referenced and alive during the reuse
 * check, and a repeated close cannot be hidden by GC just happening not to run. Both the File and Directory
 * construction paths execute the same single-owner lifecycle assertion.
 */
function assertOneOwnerAfterClose(directory: string, captured: CapturedDescriptor, close: () => void): void {
    const replacements: CapturedDescriptor[] = [];
    try {
        for (let index = 0; index < 32; index++) {
            const fd = openSync(join(directory, `token-reuse-${index}`), "wx+", 0o600);
            const info = fstatSync(fd);
            replacements.push({ fd, dev: info.dev, ino: info.ino });
            if (fd >= captured.fd) break;
        }
        assert.equal(
            replacements.some((value) => value.fd === captured.fd),
            true,
        );
        close();
        close();
        for (const value of replacements) {
            const info = fstatSync(value.fd);
            assert.equal(info.dev, value.dev);
            assert.equal(info.ino, value.ino);
        }
    } finally {
        for (const value of replacements) closeSync(value.fd);
    }
}

/**
 * After File has been exclusively created and flushed, a deterministic failure before External registers the finalizer
 * must immediately release the actual file descriptor; the original bare Transfer had no scoped owner at this point, so
 * this case first obtains a real RED and then verifies the RAII fix with the same assertion. The observation point
 * captures the newly created regular file fd, without using a guessed number or Node's internal live-handle list.
 * Injection occurs after the existing bare new and before External::New, precisely covering the window found in review.
 * After failure EBADF is required, and the compensating cleanup in finally cannot manufacture success. After clearing
 * the fault, normal File construction must still hold a valid inode until explicit close. The exact number reuse
 * assertion after close covers single ownership and repeated close, without changing the official API. The persistently
 * created member is left for fixture cleanup and is not replaced by deleting the file to close the ownerless
 * descriptor. The expected exception must come from token.file-before-external, and a file preparation or mode error
 * cannot serve as this round's RED. The normal sample uses another member name, avoiding O_EXCL name collision masking
 * the corrected delivery behavior. The matching close in finally executes only after all close assertions, and cannot
 * change the recorded failure conclusion.
 */
test("File token prehandoff failure closes its real descriptor and keeps one normal owner", mac, async () =>
    faultFixture((directory, session, native) => {
        let captured: CapturedDescriptor | undefined;
        native.setHook("acl.get", (fd) => {
            const info = fstatSync(fd);
            captured = { fd, dev: info.dev, ino: info.ino };
        });
        native.setFault("token.file-before-external", "error", 1);
        try {
            assert.throws(
                () => session.createExclusive("token-failure"),
                failure("DARWIN_PRIVATE_IO", "token.file-before-external"),
            );
            assertCapturedClosed(captured);
            native.resetFaults();
            const normal = session.createExclusive("normal-owner");
            const info = fstatSync(normal.fd),
                owned = { fd: normal.fd, dev: info.dev, ino: info.ino };
            try {
                assert.equal(info.isFile(), true);
                normal.close();
                assertCapturedClosed(owned);
                assertOneOwnerAfterClose(directory, owned, () => normal.close());
            } finally {
                normal.close();
            }
        } finally {
            native.resetFaults();
            cleanupCaptured(captured);
        }
    }),
);

/**
 * After Directory completes step-by-step opening and private verification it also enters the same pre-External window,
 * and failure must close the actual directory fd; fixing only the File helper would leave a similar bare-owner leak on
 * the directory path, and the two paths obtain real Mac failure evidence independently. Directory still does not expose
 * fd, and the test captures the actual native number only through the existing ACL observation point. After failure no
 * session object is returned, so release cannot depend on the caller closing afterward. After clearing the fault, the
 * normal directory owner must be usable and keep the same fstat identity. Explicit close and the subsequent number
 * reuse prove there is only one close responsibility here, and a new Node file is not mistakenly closed. The
 * first-round RED finally only clears its own matched leaked fd, avoiding polluting the original forty-two cases. No
 * system directory, account, or global policy is modified, and no real OOM or stress loop is used. Normal delivery of
 * the same directory is arranged after the expected failure, verifying rejection did not corrupt module construction
 * state. The capture is the actual inode identity of an existing directory, and a real ENOENT cannot satisfy this
 * preparation condition. The official exports and the previous round's load-isolation assertions all remain, and the
 * two added samples only extend handover-failure coverage.
 */
test("Directory token prehandoff failure closes its real descriptor and keeps one normal owner", mac, async () =>
    fixture(async (directory) => {
        const native = createRequire(import.meta.url)(
            "../../build/native-tests/veriq_private_files_fault.node",
        ) as FaultNative;
        let captured: CapturedDescriptor | undefined;
        native.setHook("acl.get", (fd) => {
            const info = fstatSync(fd);
            captured = { fd, dev: info.dev, ino: info.ino };
        });
        native.setFault("token.directory-before-external", "error", 1);
        try {
            assert.throws(
                () => native.openPrivateDirectory(directory, false),
                failure("DARWIN_PRIVATE_IO", "token.directory-before-external"),
            );
            assertCapturedClosed(captured);
            native.resetFaults();
            let owned: CapturedDescriptor | undefined;
            native.setHook("acl.get", (fd) => {
                const info = fstatSync(fd);
                owned = { fd, dev: info.dev, ino: info.ino };
            });
            const normal = native.openPrivateDirectory(directory, false);
            try {
                assert.ok(owned);
                assert.equal(fstatSync(owned.fd).isDirectory(), true);
                normal.close();
                assertCapturedClosed(owned);
                assertOneOwnerAfterClose(directory, owned, () => normal.close());
            } finally {
                normal.close();
            }
        } finally {
            native.resetFaults();
            cleanupCaptured(captured);
        }
    }),
);

/**
 * The vault normal path directly calls the existing session's empty-directory judgment, atomic write, read, and
 * retirement interfaces, confirming that subsequent implementation must connect to the real business consumer; the test
 * uses only public synthetic text, does not start the system credential store, process supervision, or Chrome, and does
 * not depend on any native substitute. The acquire operation targets an existing private directory, avoiding
 * interpreting the current Mac's open failure with a missing directory. The initial empty check observes the new
 * directory, and after writing, containsOnly observes the official member published within the same session.
 * profile.json is a current vault allowlist member, and no test privilege is used to bypass purpose name or file
 * capacity limits. The complete synthetic string is read only after write completes, and the subsequent native
 * implementation must preserve the persistent commit semantics of that call. containsOnly's allowed set contains only
 * the name written this time, and an unexpectedly left temporary member cannot be ignored by the test. After remove,
 * empty is checked again, requiring the published member to be genuinely retired rather than only making the read
 * interface return missing. finally closes the directory session when any stage of writing, reading, or deletion fails,
 * keeping explicit descriptor lifecycle ownership in the parent layer. This does not inject faults or claim complete
 * boundary coverage, and after subsequent real Mac GREEN the bounded read and commit exception matrix still need to be
 * filled in.
 */
test("VaultFiles acquires a private directory and commits and removes a normal member", async () =>
    fixture(async (directory) => {
        const files = await VaultFiles.acquire(directory);
        try {
            assert.equal(await files.empty(), true);
            await files.write("profile.json", '{"fixture":"public-mac-normal"}');
            assert.equal(await files.read("profile.json"), '{"fixture":"public-mac-normal"}');
            assert.equal(await files.containsOnly(["profile.json"]), true);
            await files.remove("profile.json");
            assert.equal(await files.empty(), true);
        } finally {
            await files.close();
        }
    }));

/**
 * The Cookie fixture establishes two known partition layouts under the current test's owned temporary root, with the
 * final storage directory fixed at seven hundred while the intermediate directory is explicitly seven hundred
 * fifty-five, to catch a compatibility regression from incorrectly tightening Electron's existing directory mode.
 * Regular members are created by each test with six-hundred mode, and the fixture does not start Electron, Chrome, or
 * any system credential store. The fault module still uses the same real directory and native implementation, and
 * finally clears scheduling before cleaning this run's temporary files.
 */
async function cookieFixture(
    network: boolean,
    run: (root: string, directory: string, native: DarwinNative) => Promise<void> | void,
    native: DarwinNative = darwinNative(),
): Promise<void> {
    await fixture(async (root) => {
        const partitions = join(root, "Partitions"),
            host = join(partitions, "veriq-host");
        await mkdir(partitions, { mode: 0o755 });
        await mkdir(host, { mode: network ? 0o755 : 0o700 });
        if (network) await mkdir(join(host, "Network"), { mode: 0o700 });
        await chmod(partitions, 0o755);
        await chmod(host, network ? 0o755 : 0o700);
        await run(root, network ? join(host, "Network") : host, native);
    });
}

/**
 * Each allowed layout and member is proven separately with real regular files that checking does not change bytes,
 * retirement deletes the exact name, and missing is idempotent, while an unrelated member alongside is always retained,
 * thereby catching an erroneous implementation that widens the deletion set or only returns booleans. The two layouts
 * each cover four exact case-sensitive names, without generating the expected set from a product parsing function. A
 * second retirement returning false only describes that there is no object this time, and does not prove prior commit
 * flush or physical media erasure.
 */
for (const network of [false, true]) {
    for (const name of ["Cookies", "Cookies-wal", "Cookies-shm", "Cookies-journal"]) {
        test(`cookie metadata and retirement stay finite: ${network ? "Network/" : ""}${name}`, mac, async () =>
            cookieFixture(network, async (_root, directory, native) => {
                const path = join(directory, name),
                    unrelated = join(directory, "unrelated");
                await writeFile(path, "public-cookie-fixture", { mode: 0o600 });
                await writeFile(unrelated, "public-unrelated", { mode: 0o600 });
                const before = await stat(path);
                assert.equal(native.privateCookieFile(path, false), true);
                assert.equal(readFileSync(path, "utf8"), "public-cookie-fixture");
                const after = await stat(path);
                assert.equal(after.ino, before.ino);
                assert.equal(after.mode, before.mode);
                assert.equal(after.mtimeMs, before.mtimeMs);
                assert.equal(after.ctimeMs, before.ctimeMs);
                assert.equal(native.privateCookieFile(path, true), true);
                await assert.rejects(stat(path), failure("ENOENT"));
                assert.equal(native.privateCookieFile(path, false), false);
                assert.equal(native.privateCookieFile(path, true), false);
                assert.equal(readFileSync(unrelated, "utf8"), "public-unrelated");
            }),
        );
    }
}

/**
 * Cookie's sixty-four megabytes are used only for metadata checking and retirement of a real sparse file, and content
 * over two megabytes must still succeed, but the general directory read and delete quota must not widen accordingly,
 * while objects outside the boundary retain their original inode and size and reject any retirement. truncate creates a
 * public hole, without downloading or allocating sixty-four megabytes of text, and does not read Cookie content. Zero
 * length, two megabytes plus one, and sixty-four megabytes exactly verify the valid boundaries respectively, and
 * sixty-four megabytes plus one must fail closed.
 */
test("cookie metadata has a separate 64 MiB ceiling without enlarging general file operations", mac, async () =>
    cookieFixture(true, async (_root, directory, native) => {
        const path = join(directory, "Cookies"),
            session = native.openPrivateDirectory(directory, false);
        try {
            for (const size of [0, bytesLimit + 1, 64 * 1024 * 1024]) {
                writeFileSync(path, "", { mode: 0o600 });
                truncateSync(path, size);
                assert.equal(native.privateCookieFile(path, false), true);
                if (size > bytesLimit) {
                    assert.throws(
                        () => session.read("Cookies", bytesLimit),
                        failure("DARWIN_PRIVATE_INVALID", "file.private"),
                    );
                    assert.throws(
                        () => session.remove("Cookies", bytesLimit),
                        failure("DARWIN_PRIVATE_INVALID", "file.private"),
                    );
                    assert.throws(
                        () => session.remove("Cookies", size),
                        failure("DARWIN_PRIVATE_INVALID", "argument.limit"),
                    );
                }
                assert.equal(native.privateCookieFile(path, true), true);
            }
            writeFileSync(path, "", { mode: 0o600 });
            truncateSync(path, 64 * 1024 * 1024 + 1);
            const before = await stat(path);
            for (const retire of [false, true])
                assert.throws(
                    () => native.privateCookieFile(path, retire),
                    failure("DARWIN_PRIVATE_INVALID", "file.private"),
                );
            assert.equal((await stat(path)).ino, before.ino);
            assert.equal((await stat(path)).size, before.size);
        } finally {
            session.close();
        }
    }),
);

/**
 * Missing returns false only after going through the complete original path allowlist and encountering a real ENOENT;
 * the intentionally missing layout and final member are covered separately, and an illegal suffix must throw even if
 * the earlier segment does not exist, preventing an early miss from masking a path traversal input. All negative
 * examples use this run's unique temporary root, and double slashes and dot segments keep their original text without
 * join pre-normalizing them. A same-named Cookies, unknown member, or case-approximate name under an arbitrary private
 * directory cannot be promoted to a dedicated capability.
 */
test("cookie paths validate the complete raw finite namespace before treating absence as idempotent", mac, async () =>
    fixture(async (root) => {
        const native = darwinNative(),
            allowed = `${root}/Partitions/veriq-host/Network/Cookies`;
        for (const retire of [false, true]) assert.equal(native.privateCookieFile(allowed, retire), false);
        const invalid = [
            "",
            "Cookies",
            `${root}/Cookies`,
            `${root}/Other/veriq-host/Cookies`,
            `${root}/Partitions/other/Cookies`,
            `${root}/Partitions/veriq-host/cookies`,
            `${root}/Partitions/veriq-host/Cookies-extra`,
            `${allowed}/`,
            `${allowed}\0suffix`,
            `${root}/missing/../Partitions/veriq-host/Cookies`,
            `${root}/./Partitions/veriq-host/Cookies`,
            `${root}//Partitions/veriq-host/Cookies`,
            `${root}/Partitions/veriq-host/network/Cookies`,
            `${root}/Partitions/veriq-host/Network/Other/Cookies`,
            `${root}/${"x".repeat(256)}/Partitions/veriq-host/Cookies`,
            `${root}/${"x/".repeat(2048)}Partitions/veriq-host/Cookies`,
        ];
        for (const path of invalid)
            for (const retire of [false, true])
                assert.throws(() => native.privateCookieFile(path, retire), failure("DARWIN_PRIVATE_INVALID"));
    }),
);

/**
 * The public entry requires exactly two genuine type parameters, and a number, object, missing boolean, or isolated
 * surrogate code unit cannot trigger implicit conversion or file operations, preventing an incorrect call from
 * accidentally deleting an originally existing bounded member due to the default retirement option.
 * Bypassing TypeScript here is only to exercise the real Node-API runtime boundary, and the product type itself still
 * keeps a strict signature.
 * After each rejection, verify the real synthetic member still exists, rather than accepting any exception and
 * ignoring side effects.
 */
test("cookie arguments reject coercion, missing flags, NUL and invalid Unicode without changing files", mac, async () =>
    cookieFixture(false, async (_root, directory, native) => {
        const path = join(directory, "Cookies"),
            call = native.privateCookieFile as (...args: unknown[]) => unknown;
        await writeFile(path, "public-arguments", { mode: 0o600 });
        for (const args of [
            [],
            [path],
            [path, false, false],
            [path, 0],
            [path, "true"],
            [path, undefined],
            [path, null],
            [path, {}],
            [null, false],
            [23, false],
            [{}, true],
            ["\ud800", false],
        ]) {
            assert.throws(() => call(...args), failure("DARWIN_PRIVATE_INVALID"));
            assert.equal(readFileSync(path, "utf8"), "public-arguments");
        }
    }),
);

/**
 * Links, hard links, directories, FIFOs, and Unix sockets occupy the fixed Cookie name with real members, and both
 * operations must reject promptly and retain that object, catching an erroneous implementation that follows links,
 * blocks on open, or allows unknown types by suffix only. The socket separately establishes its own short directory
 * under the resolved /tmp and verifies the bind path is less than one hundred four bytes, avoiding a too-long TMPDIR
 * causing the type fixture to fail before calling the native interface. All exception objects are cleaned per item, and
 * the source regular file's public bytes are independently verified, with no permission repair or account change.
 */
test("cookie metadata rejects real unsafe file types, links and wide modes without retiring them", mac, async () =>
    cookieFixture(false, async (root, directory, native) => {
        const path = join(directory, "Cookies"),
            source = join(root, "source");
        await writeFile(source, "public-source", { mode: 0o600 });
        const reject = () => {
            for (const retire of [false, true])
                assert.throws(
                    () => native.privateCookieFile(path, retire),
                    (error: unknown) =>
                        error instanceof Error &&
                        ["DARWIN_PRIVATE_INVALID", "DARWIN_PRIVATE_IO", "DARWIN_PRIVATE_ACL"].includes(
                            (error as NodeJS.ErrnoException).code ?? "",
                        ),
                );
        };
        await symlink(source, path);
        reject();
        await rm(path);
        await link(source, path);
        reject();
        await rm(path);
        await mkdir(path, { mode: 0o700 });
        reject();
        await rm(path, { recursive: true });
        execFileSync("mkfifo", ["-m", "600", path]);
        reject();
        await rm(path);
        const socketRoot = await mkdtemp(join(await realpath("/tmp"), "veriq-cookie-socket-"));
        const socketPath = join(socketRoot, "s"),
            server = createServer();
        try {
            assert.ok(Buffer.byteLength(socketPath) < 104, "Socket fixture bind path must fit sockaddr_un");
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(socketPath, resolve);
            });
            await rename(socketPath, path);
            reject();
        } finally {
            if (server.listening)
                await new Promise<void>((resolve, reject) =>
                    server.close((error) => (error ? reject(error) : resolve())),
                );
            await rm(path, { force: true });
            await rm(socketRoot, { recursive: true, force: true });
        }
        await writeFile(path, "public-mode", { mode: 0o644 });
        reject();
        assert.equal((await stat(path)).mode & 0o777, 0o644);
        assert.equal(readFileSync(source, "utf8"), "public-source");
    }),
);

/**
 * Intermediate directories allow only ordinary permissions with the real owner and no group or other write, the
 * seven-hundred-fifty-five normal layout must be usable, and the final file directory still requires seven hundred;
 * rejecting per-item wide write, special bits, and symbolic links can find an omission that only checks the final
 * Network directory. The upper system ancestors still follow B's real no-link directory policy, and do not require the
 * root or system temporary directory to belong to the current user. After each failure, only the fixture's own
 * directory is restored, and the product entry cannot repair permissions and continue retiring.
 */
test(
    "cookie layout accepts owner 0755 intermediates but rejects writable or linked parents and nonprivate final dire" +
        "ctories",
    mac,
    async () =>
        cookieFixture(true, async (root, directory, native) => {
            const path = join(directory, "Cookies"),
                partitions = join(root, "Partitions"),
                host = join(partitions, "veriq-host");
            await chmod(root, 0o755);
            await writeFile(path, "public-parent", { mode: 0o600 });
            assert.equal(native.privateCookieFile(path, false), true);
            for (const parent of [root, partitions, host, directory]) {
                const original = (await stat(parent)).mode & 0o7777;
                for (const mode of [0o770, 0o777, 0o1700]) {
                    await chmod(parent, mode);
                    try {
                        for (const retire of [false, true])
                            assert.throws(
                                () => native.privateCookieFile(path, retire),
                                failure("DARWIN_PRIVATE_INVALID"),
                            );
                    } finally {
                        await chmod(parent, original);
                    }
                }
            }
            await chmod(directory, 0o755);
            try {
                assert.throws(() => native.privateCookieFile(path, false), failure("DARWIN_PRIVATE_INVALID"));
            } finally {
                await chmod(directory, 0o700);
            }
            await rename(partitions, join(root, "saved-partitions"));
            await symlink("saved-partitions", partitions);
            for (const retire of [false, true])
                assert.throws(
                    () => native.privateCookieFile(path, retire),
                    (error: unknown) =>
                        error instanceof Error &&
                        ["DARWIN_PRIVATE_INVALID", "DARWIN_PRIVATE_IO", "DARWIN_PRIVATE_ACL"].includes(
                            (error as NodeJS.ErrnoException).code ?? "",
                        ),
                );
            assert.equal(
                readFileSync(join(root, "saved-partitions", "veriq-host", "Network", "Cookies"), "utf8"),
                "public-parent",
            );
        }),
);

/**
 * A real ALLOW ACL on the same six-hundred member and bounded layout directory must both be rejected and remain
 * unchanged, and a query failure cannot be treated as a missing member; the test reuses the existing public chmod
 * fixture, and production code neither clears the ACL nor calls any credential service. Per-directory granting covers
 * the error of checking only the final storage directory and missing intermediate layouts. The ACL fault uses the
 * standalone module's existing scheduling interface, without adding production exports or simulating file metadata.
 */
test("cookie ACL grants and failed ACL inspection remain errors rather than absence", mac, async () => {
    const native = createRequire(import.meta.url)(
        "../../build/native-tests/veriq_private_files_fault.node",
    ) as FaultNative;
    try {
        await cookieFixture(
            true,
            async (root, directory) => {
                const path = join(directory, "Cookies");
                await writeFile(path, "public-acl-cookie", { mode: 0o600 });
                for (const target of [
                    root,
                    join(root, "Partitions"),
                    join(root, "Partitions", "veriq-host"),
                    directory,
                    path,
                ]) {
                    acl(target, "everyone allow read");
                    try {
                        const before = aclSnapshot(target);
                        for (const retire of [false, true])
                            assert.throws(
                                () => native.privateCookieFile(path, retire),
                                failure("DARWIN_PRIVATE_INVALID", "acl.allow"),
                            );
                        assert.equal(aclSnapshot(target), before);
                        assert.equal(readFileSync(path, "utf8"), "public-acl-cookie");
                    } finally {
                        acl(target);
                    }
                }
                for (const action of ["error", "acl-denied", "acl-unknown"]) {
                    native.setFault("acl.get", action, 1);
                    assert.throws(
                        () => native.privateCookieFile(path, false),
                        failure(action === "error" ? "DARWIN_PRIVATE_IO" : "DARWIN_PRIVATE_ACL", "acl.get"),
                    );
                    native.resetFaults();
                }
            },
            native,
        );
    } finally {
        native.resetFaults();
    }
});

/**
 * After a verified member undergoes real renaming, mode change, or growth at the observation point, checking and
 * retirement must be rejected, and file identity and authorization must be re-verified from the original fd after
 * observation, not verified once and then deleting another inode currently under the same name.
 * It does not claim to isolate arbitrary malicious writers with the same UID, and assertions only cover these actually
 * observable check and operation windows.
 * The substitute sample verifies both old and new objects are retained, preventing a mistaken deletion of a stranger
 * object from being reported merely as failure.
 */
for (const change of ["replace", "mode", "grow"]) {
    test(`cookie rechecks opened identity and metadata after actual mutation: ${change}`, mac, async () => {
        const native = createRequire(import.meta.url)(
            "../../build/native-tests/veriq_private_files_fault.node",
        ) as FaultNative;
        try {
            await cookieFixture(
                false,
                async (_root, directory) => {
                    const path = join(directory, "Cookies"),
                        saved = join(directory, "saved");
                    for (const retire of [false, true]) {
                        writeFileSync(path, "public-old", { mode: 0o600 });
                        native.setHook("cookie.checked", () => {
                            if (change === "replace") {
                                renameSync(path, saved);
                                writeFileSync(path, "public-new", { mode: 0o600 });
                            } else if (change === "mode") execFileSync("/bin/chmod", ["644", path]);
                            else truncateSync(path, 64 * 1024 * 1024 + 1);
                        });
                        assert.throws(() => native.privateCookieFile(path, retire), failure("DARWIN_PRIVATE_INVALID"));
                        if (change === "replace") {
                            assert.equal(readFileSync(saved, "utf8"), "public-old");
                            assert.equal(readFileSync(path, "utf8"), "public-new");
                            await rm(saved);
                        } else assert.equal((await stat(path)).size, change === "grow" ? 64 * 1024 * 1024 + 1 : 10);
                        await rm(path);
                        native.resetFaults();
                    }
                },
                native,
            );
        } finally {
            native.resetFaults();
        }
    });
}

/**
 * Changing the actual mode and ACL of the application root, fixed layout intermediate directory, or final storage
 * directory at the critical observation point must cause checking and retirement to be rejected, and it is insufficient
 * to verify the parent chain only on the first traversal and then only check file identity; the authorization policy of
 * all original directory descriptors must continue to hold.
 * Mode and ACL changes are produced by real system calls, and checking and the last unlink observation point cover them
 * respectively.
 * After rejection, the original bytes, changed mode, or ACL are retained, and permission restoration belongs only to
 * finally's own fixture cleanup.
 */
for (const phase of ["cookie.checked", "cookie.unlink"]) {
    for (const change of ["mode", "acl"]) {
        test(`cookie rechecks held directory policy after ${phase} mutation: ${change}`, mac, async () => {
            const native = createRequire(import.meta.url)(
                "../../build/native-tests/veriq_private_files_fault.node",
            ) as FaultNative;
            try {
                await cookieFixture(
                    true,
                    async (root, directory) => {
                        const path = join(directory, "Cookies");
                        for (const target of [
                            root,
                            join(root, "Partitions"),
                            join(root, "Partitions", "veriq-host"),
                            directory,
                        ]) {
                            for (const retire of phase === "cookie.checked" ? [false, true] : [true]) {
                                await writeFile(path, "public-directory-mutation", {
                                    mode: 0o600,
                                });
                                const original = (await stat(target)).mode & 0o7777;
                                let expectedAcl: string | undefined;
                                native.setHook(phase, () => {
                                    if (change === "mode") execFileSync("/bin/chmod", ["777", target]);
                                    else {
                                        acl(target, "everyone allow search");
                                        expectedAcl = aclSnapshot(target);
                                    }
                                });
                                try {
                                    assert.throws(
                                        () => native.privateCookieFile(path, retire),
                                        failure("DARWIN_PRIVATE_INVALID"),
                                    );
                                    assert.equal(readFileSync(path, "utf8"), "public-directory-mutation");
                                    if (change === "mode") assert.equal((await stat(target)).mode & 0o7777, 0o777);
                                    else assert.equal(aclSnapshot(target), expectedAcl);
                                } finally {
                                    native.resetFaults();
                                    if (change === "acl") acl(target);
                                    await chmod(target, original);
                                }
                            }
                        }
                    },
                    native,
                );
            } finally {
                native.resetFaults();
            }
        });
    }
}

/**
 * A system failure before deletion must retain the original member, and a parent directory flush or any necessary close
 * failure after a successful unlink must retain commit uncertainty; it cannot roll back and recreate or return false;
 * the existing bounded fault scheduling locates these real operation phases. Actual name existence after the fault is
 * verified independently of the error code, so error classification and side effects must both be correct. A subsequent
 * missing check only indicates current nonexistence and does not interpret it as persistent proof for the previously
 * unconfirmed commit.
 */
for (const [phase, removed] of [
    ["cookie.unlink", false],
    ["cookie.directory-sync", true],
    ["cookie.close", true],
    ["cookie.directory-close", true],
    ["cookie.parent-close", true],
] as const) {
    test(`cookie retirement preserves commit uncertainty: ${phase}`, mac, async () => {
        const native = createRequire(import.meta.url)(
            "../../build/native-tests/veriq_private_files_fault.node",
        ) as FaultNative;
        try {
            await cookieFixture(
                false,
                async (_root, directory) => {
                    const path = join(directory, "Cookies");
                    await writeFile(path, "public-retire", { mode: 0o600 });
                    let captured: CapturedDescriptor | undefined;
                    if (phase === "cookie.parent-close")
                        native.setHook("acl.get", (fd) => {
                            const info = fstatSync(fd);
                            captured = { fd, dev: info.dev, ino: info.ino };
                        });
                    native.setFault(phase, "error", 1);
                    assert.throws(
                        () => native.privateCookieFile(path, true),
                        failure(removed ? "COMMIT_UNCONFIRMED" : "DARWIN_PRIVATE_IO", phase),
                    );
                    native.resetFaults();
                    if (phase === "cookie.parent-close") assertCapturedClosed(captured);
                    if (removed) {
                        await assert.rejects(stat(path), failure("ENOENT"));
                        assert.equal(native.privateCookieFile(path, false), false);
                    } else assert.equal(readFileSync(path, "utf8"), "public-retire");
                },
                native,
            );
        } finally {
            native.resetFaults();
        }
    });
}

/**
 * A real rename occurring at the unlink observation point must re-compare the same-named inode before system deletion,
 * and cannot reuse the identity judgment from before entering the observation point to mistakenly delete the substitute
 * object; only if both the original inode and the substitute member are retained is it proven that this failure close
 * did not widen the retirement scope. This test specifically covers the relative order of the last identity check and
 * fault scheduling, and does not guarantee stopping arbitrary concurrent writers with the same UID. The same fault
 * module's existing hook can create actual directory changes without changing official or test exports.
 */
test("cookie retirement rechecks the name after the final pre-unlink observation", mac, async () => {
    const native = createRequire(import.meta.url)(
        "../../build/native-tests/veriq_private_files_fault.node",
    ) as FaultNative;
    try {
        await cookieFixture(
            false,
            async (_root, directory) => {
                const path = join(directory, "Cookies"),
                    saved = join(directory, "saved");
                await writeFile(path, "public-old", { mode: 0o600 });
                native.setHook("cookie.unlink", () => {
                    renameSync(path, saved);
                    writeFileSync(path, "public-new", { mode: 0o600 });
                });
                assert.throws(() => native.privateCookieFile(path, true), failure("DARWIN_PRIVATE_INVALID"));
                assert.equal(readFileSync(saved, "utf8"), "public-old");
                assert.equal(readFileSync(path, "utf8"), "public-new");
            },
            native,
        );
    } finally {
        native.resetFaults();
    }
});

/**
 * Cookie members must belong to the caller's real UID, and the owned temporary file chown fixture used by the existing
 * B tests verifies the same restriction here; permission denial also cannot be converted into nonexistence, and
 * restoring owner belongs only to test cleanup rather than the product permission repair path. Only the public
 * synthetic regular file under this run's unique directory uses the existing CI sudo capability, without modifying
 * system files, accounts, or global policy. After both operations fail, the same inode is retained, and finally
 * restores the original owner before the outer layer continues fixture cleanup.
 */
test("cookie wrong-owner metadata is an error and never an absent or retired file", mac, async () =>
    cookieFixture(false, async (_root, directory, native) => {
        const path = join(directory, "Cookies");
        await writeFile(path, "public-owner", { mode: 0o600 });
        assert.notEqual(requirePresent(process.getuid)(), 0);
        const before = await stat(path);
        execFileSync("sudo", ["-n", "chown", "0", path]);
        try {
            for (const retire of [false, true])
                assert.throws(
                    () => native.privateCookieFile(path, retire),
                    (error: unknown) =>
                        error instanceof Error &&
                        ["DARWIN_PRIVATE_INVALID", "DARWIN_PRIVATE_IO"].includes(
                            (error as NodeJS.ErrnoException).code ?? "",
                        ),
                );
            assert.equal((await stat(path)).ino, before.ino);
        } finally {
            execFileSync("sudo", ["-n", "chown", String(requirePresent(process.getuid)()), path]);
        }
        assert.equal(readFileSync(path, "utf8"), "public-owner");
    }),
);

/**
 * A synchronous Cookie call, whether successful or failing midway, must close its own real file and directory
 * descriptors, and the observation point captures the same inode and directly requires EBADF; it cannot use a deleted
 * path or garbage collection as evidence that the resource was released. File close injects failure after the real
 * close, and directory close likewise revokes the original number, and retrying close on a number reused later is not
 * allowed after the fault. The captured object is used only for checking and failure cleanup, and the official
 * interface still delivers no directory or member fd.
 */
test("cookie metadata and retirement close owned descriptors on success and failure", mac, async () => {
    const native = createRequire(import.meta.url)(
        "../../build/native-tests/veriq_private_files_fault.node",
    ) as FaultNative;
    try {
        await cookieFixture(
            false,
            async (_root, directory) => {
                const path = join(directory, "Cookies");
                for (const [retire, phase] of [
                    [false, ""],
                    [true, ""],
                    [false, "cookie.checked"],
                    [false, "cookie.close"],
                    [true, "cookie.close"],
                    [false, "cookie.directory-close"],
                    [true, "cookie.directory-close"],
                ] as const) {
                    writeFileSync(path, "public-close", { mode: 0o600 });
                    let captured: CapturedDescriptor | undefined;
                    const hook = phase === "cookie.directory-close" ? "cookie.directory" : "cookie.checked";
                    native.setHook(hook, (fd) => {
                        const info = fstatSync(fd);
                        captured = { fd, dev: info.dev, ino: info.ino };
                    });
                    if (phase) native.setFault(phase, "error", 1);
                    try {
                        if (phase)
                            assert.throws(
                                () => native.privateCookieFile(path, retire),
                                failure(retire ? "COMMIT_UNCONFIRMED" : "DARWIN_PRIVATE_IO", phase),
                            );
                        else assert.equal(native.privateCookieFile(path, retire), true);
                        assertCapturedClosed(captured);
                    } finally {
                        native.resetFaults();
                        cleanupCaptured(captured);
                    }
                }
            },
            native,
        );
    } finally {
        native.resetFaults();
    }
});

/**
 * A partially existing Cookie layout must explicitly close while the original directory owner is still alive before
 * returning missing, and when the real Network subdirectory is absent it checks both the no-fault false and that close
 * errors of the current directory and retained parent directory are not swallowed by the outer ENOENT classification.
 * The three real directories are the application root, Partitions, and veriq-host, observing the same fd identity and
 * verifying both are closed after normal and fault calls. The close observation point comes from the existing
 * standalone scheduling module, and the order verifies that after one error the remaining own directories are still
 * explicitly attempted, rather than relying only on non-throwing destruction.
 */
for (const phase of ["cookie.directory-close", "cookie.parent-close"]) {
    for (const retire of [false, true]) {
        test(
            `cookie missing Network layout preserves required close failures: ${retire ? "retire" : "metadata"} ` +
                `${phase}`,
            mac,
            async () => {
                const native = createRequire(import.meta.url)(
                    "../../build/native-tests/veriq_private_files_fault.node",
                ) as FaultNative;
                try {
                    await cookieFixture(
                        true,
                        async (_root, directory) => {
                            await rm(directory, { recursive: true });
                            const path = join(directory, "Cookies");
                            const calls: Array<{ owned: CapturedDescriptor[]; closed: number[] }> = [];
                            const observe = () => {
                                const call = {
                                    owned: [] as CapturedDescriptor[],
                                    closed: [] as number[],
                                };
                                calls.push(call);
                                const watchParents = () =>
                                    native.setHook("cookie.parent-close", (fd) => {
                                        call.closed.push(fd);
                                        if (call.closed.length < 3) watchParents();
                                    });
                                const capture = () =>
                                    native.setHook("acl.get", (fd) => {
                                        const info = fstatSync(fd);
                                        call.owned.push({ fd, dev: info.dev, ino: info.ino });
                                        if (call.owned.length < 3) capture();
                                        else {
                                            for (const owned of call.owned) {
                                                const current = fstatSync(owned.fd);
                                                assert.equal(current.dev, owned.dev);
                                                assert.equal(current.ino, owned.ino);
                                            }
                                            native.setHook("cookie.directory-close", (fd) => {
                                                call.closed.push(fd);
                                                watchParents();
                                            });
                                        }
                                    });
                                capture();
                                return call;
                            };
                            try {
                                const ordinary = observe();
                                assert.equal(native.privateCookieFile(path, retire), false);
                                assert.equal(ordinary.owned.length, 3);
                                for (const owned of ordinary.owned) assertCapturedClosed(owned);
                                native.resetFaults();
                                const fault = observe();
                                native.setFault(phase, "error", 1);
                                assert.throws(
                                    () => native.privateCookieFile(path, retire),
                                    failure("DARWIN_PRIVATE_IO", phase),
                                );
                                assert.equal(fault.owned.length, 3);
                                for (const owned of fault.owned) assertCapturedClosed(owned);
                                for (const call of calls)
                                    assert.deepEqual(call.closed, call.owned.map((owned) => owned.fd).reverse());
                                assert.deepEqual(await readdir(join(directory, "..")), []);
                            } finally {
                                native.resetFaults();
                                for (const call of calls) for (const owned of call.owned) cleanupCaptured(owned);
                            }
                        },
                        native,
                    );
                } finally {
                    native.resetFaults();
                }
            },
        );
    }
}
