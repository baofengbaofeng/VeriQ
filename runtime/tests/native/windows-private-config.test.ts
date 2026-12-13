/**
 * Private configuration tests operate only on temporary directories and synthetic descriptor files created by this run,
 * using real Windows ACLs and directory junctions to establish risky preconditions; the public configuration API must
 * reject non-private files and ancestor reparse paths, a failure must not overwrite original bytes, and a successful
 * chmod must not pose as isolation.
 */
import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, readFile, readdir, rm, symlink, lstat, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { windowsNative } from "../../src/native/windows.ts";
import { privateDirectory, readPrivate, updatePrivate } from "../../src/host/private-files.ts";

assert.equal(process.platform, "win32", "Private configuration acceptance requires Windows");
const native = windowsNative();
const name = "desktop-agent.json";
const original = '{"generation":1,"label":"original 中文😀"}';

/**
 * Each case exclusively owns a temporary root, and any behavioral assertion failure preserves synthetic files for
 * target-task diagnosis; the owned root is recursively deleted only after all assertions pass, without touching user
 * configuration, real credentials, or junction targets outside this run's directory.
 */
async function withFixture(context: TestContext, run: (root: string) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "veriq private 中文 "));
    try {
        await run(root);
        await rm(root, { recursive: true, force: true });
    } catch (error) {
        context.diagnostic(`Private configuration evidence retained: ${root}`);
        throw error;
    }
}

/**
 * Rejecting the operation and preserving the original bytes are two independent obligations, and after the former fails
 * the test still reads its own synthetic target to check the latter; it aggregates all actual errors so one missing
 * rejection does not hide a subsequent overwrite, and does not treat test cleanup as restoring product data.
 */
async function rejectedWithoutChange(path: string, operation: () => Promise<unknown>) {
    const before = await readFile(path);
    const failures: unknown[] = [];
    try {
        await assert.rejects(operation, /UNSAFE_CONFIGURATION|NATIVE_ACL_NOT_PRIVATE|NATIVE_REPARSE_REJECTED/);
    } catch (error) {
        failures.push(error);
    }
    try {
        assert.deepEqual(await readFile(path), before, "Rejected access must retain original bytes");
    } catch (error) {
        failures.push(error);
    }
    if (failures.length) throw new AggregateError(failures, "Private configuration rejection failed");
}

/**
 * A missing nested configuration directory must have the current-account protective DACL from creation, rather than
 * creating a public directory first and treating the POSIX mode that Windows ignores as private; the parent temporary
 * directory is test ground and its inherited system permissions are neither required nor rewritten.
 */
test("Windows privateDirectory creates protected nested configuration directories", async (context) => {
    await withFixture(context, async (root) => {
        const parent = join(root, "nested 中文");
        const profile = join(parent, "profile with spaces");
        await privateDirectory(profile);
        native.privatePath(parent, false);
        native.privatePath(profile, false);
        assert((await lstat(profile)).isDirectory());
    });
});

/**
 * The new descriptor file and subsequent replacements must retain the real private ACL and deliver the full previous
 * generation data to the update function; a callback failure and over-limit content must not change the committed file,
 * the final directory contains only formal configuration, and a normal return is not equivalent to proof of completed
 * power-loss recovery.
 */
test("Windows updatePrivate publishes private descriptors and preserves committed generations", async (context) => {
    await withFixture(context, async (root) => {
        const profile = join(root, "profile");
        native.privatePath(profile, true);
        const first = { generation: 1, socket: "synthetic endpoint", nonce: "a".repeat(64) };
        await updatePrivate<typeof first>(profile, name, (old) => {
            assert.equal(old, undefined);
            return first;
        });
        native.privatePath(join(profile, name), false);
        assert.deepEqual(await readPrivate(profile, name), first);
        const second = { ...first, generation: 2, socket: "updated 中文😀" };
        await updatePrivate<typeof first>(profile, name, (old) => {
            assert.deepEqual(old, first);
            return second;
        });
        native.privatePath(join(profile, name), false);
        assert.deepEqual(await readPrivate(profile, name), second);
        const committed = await readFile(join(profile, name));
        await assert.rejects(
            updatePrivate(profile, name, () => {
                throw new Error("SYNTHETIC_UPDATE_REJECTED");
            }),
            /SYNTHETIC_UPDATE_REJECTED/,
        );
        await assert.rejects(
            updatePrivate(profile, name, () => ({ oversized: "x".repeat(1024 * 1024) })),
            /CONFIGURATION_LIMIT/,
        );
        assert.deepEqual(await readFile(join(profile, name)), committed);
        assert.deepEqual(await readdir(profile), [name]);
    });
});

/**
 * The public-file precondition is established by using Windows' built-in icacls to explicitly grant Everyone read
 * permission on an owned synthetic file, after which a real native ACL check must confirm it is no longer private;
 * reads and updates are performed separately, so one rejection must not hide a leak or overwrite on the other path.
 */
for (const operation of ["read", "update"] as const) {
    test(`Windows private configuration rejects ${operation} of a public existing file`, async (context) => {
        await withFixture(context, async (root) => {
            const profile = join(root, "profile");
            native.privatePath(profile, true);
            const path = join(profile, name);
            native.writePrivate(path, original);
            await promisify(execFile)(
                join(requirePresent(process.env.SystemRoot), "System32", "icacls.exe"),
                [path, "/grant", "*S-1-1-0:(R)"],
                { windowsHide: true, timeout: 5000, maxBuffer: 65536 },
            );
            assert.throws(() => native.privatePath(path, false), /NATIVE_ACL_NOT_PRIVATE/);
            context.diagnostic("Owned synthetic file has an actual nonprivate World-read ACL");
            await rejectedWithoutChange(path, () =>
                operation === "read"
                    ? readPrivate(profile, name)
                    : updatePrivate(profile, name, () => ({ generation: 2 })),
            );
        });
    });
}

/**
 * The junction is located at an ancestor of the configuration directory rather than the final file, and the final
 * directory and file are both real private objects; the public API must reject this path and preserve the real target
 * bytes, and it must not check only the last-level symlink or treat the resolved alias as the original authorization
 * path.
 */
for (const operation of ["directory", "read", "update"] as const) {
    test(`Windows private configuration rejects ${operation} through a parent junction`, async (context) => {
        await withFixture(context, async (root) => {
            const actual = join(root, "actual");
            native.privatePath(actual, true);
            const profile = join(actual, "profile");
            native.privatePath(profile, true);
            const path = join(profile, name);
            native.writePrivate(path, original);
            const alias = join(root, "parent junction");
            await symlink(actual, alias, "junction");
            const redirected = join(alias, "profile");
            assert((await lstat(alias)).isSymbolicLink());
            assert.equal((await lstat(redirected)).isSymbolicLink(), false);
            assert.equal(await realpath(redirected), await realpath(profile));
            native.privatePath(path, false);
            context.diagnostic("Actual parent junction resolves to the owned private fixture");
            await rejectedWithoutChange(path, () => {
                if (operation === "directory") return privateDirectory(redirected);
                if (operation === "read") return readPrivate(redirected, name);
                return updatePrivate(redirected, name, () => ({ generation: 2 }));
            });
        });
    });
}
