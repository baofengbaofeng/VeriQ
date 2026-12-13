/**
 * Windows profile composition tests verify permission boundaries through real store creation, the public device API,
 * an installed inventory, and independent role processes; all files and synthetic tokens belong to a temporary test
 * root, do not read real profiles, and do not let a single ACL check replace the original bytes and lifecycle
 * evidence from an actual failed commit.
 */
import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, copyFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import lockfile from "proper-lockfile";
import { windowsNative } from "../../src/native/windows.ts";
import { privateDirectory, readPrivate, updatePrivate } from "../../src/host/private-files.ts";
import { DeviceStore } from "../../src/agent/enrollment.ts";
import { LocalStore } from "../../src/offline/store.ts";
import { loadRuntimeDistribution } from "../../src/distribution/runtime.ts";

assert.equal(process.platform, "win32");
const native = windowsNative();
const powershell = join(requirePresent(process.env.SystemRoot), "System32/WindowsPowerShell/v1.0/powershell.exe");
const powershellEnvironment = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath")),
    PSModulePath: join(dirname(powershell), "Modules"),
};
const encoded = (script: string) => [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
];
const device = {
    server: "http://127.0.0.1:1",
    runnerId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    deviceToken: "synthetic-owned-profile-token",
    expiresAt: "2099-01-01T00:00:00Z",
};

/**
 * Readiness and exit of owned helper processes each have bounded waits; a timeout only fails the test and never
 * impersonates a successful release. Callers still close the input end they hold and record the actual exit, and do
 * not equate a fired timer with a closed file handle.
 */
async function bounded<T>(operation: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            operation,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(label)), 10000);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * The current test exclusively owns the temporary root; failures retain the synthetic profile for CI diagnosis and
 * only success deletes it. Scenarios holding child processes or databases must finish closing in their own finally
 * first, and must not hide resources that failed to exit behind recursive deletion or a forced kill.
 */
async function fixture(context: TestContext, run: (root: string) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "veriq profile 中文 "));
    try {
        await run(root);
        await rm(root, { recursive: true, force: true });
    } catch (error) {
        context.diagnostic(`Owned profile evidence retained: ${root}`);
        throw error;
    }
}

/**
 * An independent Windows ACL query verifies every member has only an allow entry for the current SID; the primary
 * database precreated natively must be explicitly protected, while members created by the remaining libraries must
 * come from parent directory inheritance. The two legitimate sources must not be merged into one, and wide-permission
 * members must not pass under the name of inheritance.
 */
async function privateChildAcl(paths: string[], explicitDatabase: string) {
    const { stdout } = await promisify(execFile)(
        powershell,
        encoded(
            `
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$paths = ConvertFrom-Json $env:VERIQ_OWNED_PATHS
$pipelineInputs = @(ConvertFrom-Json $env:VERIQ_OWNED_PATHS | ForEach-Object {
    @{ type=$_.GetType().FullName; count=@($_).Count }
})
$records = @(foreach ($path in $paths) {
    if ($path -isnot [string]) { throw 'OWNED_ACL_PATH_NOT_STRING' }
    $acl = if ([System.IO.Directory]::Exists($path)) { [System.IO.Directory]::GetAccessControl($path) } else { [Syst` +
                `em.IO.File]::GetAccessControl($path) }
    $rules = @($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
        @{ sid=$_.IdentityReference.Value; inherited=$_.IsInherited; allow=($_.AccessControlType -eq 'Allow');
            rights=[int]$_.FileSystemRights }
    })
    @{ path=$path; inputType=$path.GetType().FullName; owner=$acl.GetOwner([System.Security.Principal.SecurityIdenti` +
                `fier]).Value; protected=$acl.AreAccessRulesProtected; rules=$rules }
})
ConvertTo-Json -InputObject @{ inputCount=@($paths).Count; pipelineInputs=$pipelineInputs; records=$records } -Depth` +
                ` 5 -Compress
`,
        ),
        {
            env: { ...powershellEnvironment, VERIQ_OWNED_PATHS: JSON.stringify(paths) },
            timeout: 10000,
            maxBuffer: 65536,
            windowsHide: true,
        },
    );
    const observed = JSON.parse(stdout) as {
        inputCount: number;
        pipelineInputs: Array<{ type: string; count: number }>;
        records: Array<{
            path: string;
            inputType: string;
            owner: string;
            protected: boolean;
            rules: Array<{ sid: string; inherited: boolean; allow: boolean; rights: number }>;
        }>;
    };
    console.log(`Owned ACL probe before assertions: ${JSON.stringify(observed)}`);
    assert.equal(observed.inputCount, paths.length);
    assert.equal(observed.records.length, paths.length);
    assert.equal(new Set(paths).size, paths.length);
    assert.deepEqual(
        observed.records.map((record) => record.path),
        paths,
    );
    for (const record of observed.records) {
        assert.equal(record.inputType, "System.String");
        assert.equal(record.owner, native.sid);
        assert.equal(record.rules.length, 1);
        const explicit = record.path === explicitDatabase;
        assert.equal(record.protected, explicit);
        for (const rule of record.rules)
            assert.deepEqual(rule, { sid: native.sid, inherited: !explicit, allow: true, rights: 2032127 });
    }
    return observed;
}

/**
 * Node, SQLite, and proper-lockfile all use their own normal creation flow, and the parent directory provides
 * current-SID inheritance from creation onward; actual child files can be accepted by the bounded private interface,
 * and SQLite WAL and lock directories must not briefly borrow the public default ACL either.
 */
test("Windows private profile inherits ACLs into Node SQLite and lockfile children", async (context) => {
    await fixture(context, async (root) => {
        const profile = join(root, "profile");
        await privateDirectory(profile);
        const ordinary = join(profile, "node.json");
        await writeFile(ordinary, '{"owned":true}');
        const store = await LocalStore.open(join(profile, "local"));
        try {
            const release = await lockfile.lock(join(profile, "local"), {
                realpath: false,
                retries: 0,
            });
            try {
                const children = [
                    ordinary,
                    join(profile, "local.lock"),
                    join(profile, "local/veriq.sqlite"),
                    join(profile, "local/veriq.sqlite-wal"),
                    join(profile, "local/veriq.sqlite-shm"),
                ];
                const observed = await privateChildAcl(children, join(profile, "local/veriq.sqlite"));
                context.diagnostic(`Private child ACLs: ${JSON.stringify(observed)}`);
                assert.deepEqual(await readPrivate(profile, "node.json"), { owned: true });
                for (const path of children) native.privatePath(path, false);
            } finally {
                await release();
            }
        } finally {
            store.close();
        }
    });
});

/**
 * Device persistence goes through the real DeviceStore; permissions at creation and exclusion from existing devices
 * are both part of the public contract. Synthetic tokens exist only in owned temporary files; the test does not
 * register a device or access the network, and does not treat later permission tightening as a successful first
 * creation.
 */
test("Windows DeviceStore creates private credentials and refuses a second enrollment", async (context) => {
    await fixture(context, async (root) => {
        const store = new DeviceStore(join(root, "device"));
        await store.save(device);
        native.privatePath(store.directory, false);
        native.privatePath(join(store.directory, "device.json"), false);
        assert.deepEqual(await store.load(), device);
        await assert.rejects(store.save({ ...device, deviceToken: "synthetic-second" }), /ALREADY_ENROLLED/);
        assert.deepEqual(await store.load(), device);
        await store.remove();
        await assert.rejects(store.load(), { code: "ENOENT" });
    });
});

/**
 * First create a legitimate device through native private creation and actually read it, then use the system icacls
 * to grant only the owned synthetic file World read permission; public loading must reject this object now proven
 * non-private, and must not continue to treat a skipped Windows mode check as authorization.
 */
test("Windows DeviceStore rejects existing public credentials without changing bytes", async (context) => {
    await fixture(context, async (root) => {
        const profile = join(root, "profile");
        await privateDirectory(profile);
        const path = join(profile, "device.json");
        native.writePrivate(path, JSON.stringify(device));
        const store = new DeviceStore(profile);
        assert.deepEqual(await store.load(), device);
        await promisify(execFile)(
            join(requirePresent(process.env.SystemRoot), "System32/icacls.exe"),
            [path, "/grant", "*S-1-1-0:(R)"],
            { timeout: 5000, maxBuffer: 65536, windowsHide: true },
        );
        assert.throws(() => native.privatePath(path, false), /NATIVE_ACL_NOT_PRIVATE/);
        const before = await readFile(path);
        const results = await Promise.allSettled([
            assert.rejects(store.load(), /NATIVE_ACL_NOT_PRIVATE|Unsafe device/),
            assert.rejects(store.remove(), /NATIVE_ACL_NOT_PRIVATE/),
        ]);
        results.push(...(await Promise.allSettled([readFile(path).then((bytes) => assert.deepEqual(bytes, before))])));
        assert.deepEqual(
            results.filter((result) => result.status === "rejected"),
            [],
        );
    });
});

/**
 * An independent process keeps the official file open with a real FileShare.Read, allowing reads of the old
 * generation but forbidding rename deletion sharing; the first update must fail while preserving bytes, run the
 * callback exactly once, and clean up owned temporary members, and only after the real handle is released can the
 * same API successfully publish the next generation.
 */
test("Windows private update preserves the old generation on a real sharing-denied commit", async (context) => {
    await fixture(context, async (root) => {
        const profile = join(root, "profile"),
            name = "descriptor.json";
        await updatePrivate(profile, name, () => ({ generation: 1 }));
        const path = join(profile, name),
            before = await readFile(path);
        const child = spawn(
            powershell,
            encoded(
                `
$ErrorActionPreference='Stop'
$file=[System.IO.File]::Open($env:VERIQ_OWNED_FILE,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.I` +
                    `O.FileShare]::Read)
try { [Console]::Out.WriteLine('HELD'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null }
finally { $file.Dispose() }
`,
            ),
            {
                env: { ...powershellEnvironment, VERIQ_OWNED_FILE: path },
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
            },
        );
        const exited = once(child, "exit");
        void exited.catch(() => {});
        let output = "",
            errors = "";
        child.stdin.on("error", (error) => {
            errors += error.message;
        });
        child.stderr.on("data", (chunk) => {
            errors += chunk.toString();
        });
        const held = new Promise<void>((resolve, reject) => {
            child.once("error", reject);
            child.once("exit", () => reject(new Error("OWNED_HOLDER_EXITED_BEFORE_READY")));
            child.stdout.on("data", (chunk) => {
                output += chunk.toString();
                if (output.includes("HELD")) resolve();
            });
        });
        const failures: unknown[] = [];
        try {
            await bounded(held, "OWNED_HOLDER_READY_TIMEOUT");
            let callbacks = 0;
            try {
                await assert.rejects(
                    updatePrivate(profile, name, (old) => {
                        callbacks++;
                        assert.deepEqual(old, { generation: 1 });
                        return { generation: 2 };
                    }),
                    /NATIVE_PRIVATE_COMMIT_FAILED/,
                );
            } catch (error) {
                failures.push(error);
            }
            for (const check of [
                async () => assert.equal(callbacks, 1),
                async () => assert.deepEqual(await readFile(path), before),
                async () => assert.deepEqual(await readdir(profile), [name]),
            ]) {
                try {
                    await check();
                } catch (error) {
                    failures.push(error);
                }
            }
        } catch (error) {
            failures.push(error);
        } finally {
            child.stdin.end("RELEASE\n");
            try {
                const [code, signal] = await bounded(exited, "OWNED_HOLDER_EXIT_TIMEOUT");
                if (code !== 0 || signal !== null || errors)
                    failures.push(new Error(`OWNED_HOLDER_EXIT_FAILED ${code}/${signal}/${errors}`));
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length) throw new AggregateError(failures, "SHARING_DENIED_COMMIT_CHECK_FAILED");
        await updatePrivate(profile, name, (old) => {
            assert.deepEqual(old, { generation: 1 });
            return { generation: 2 };
        });
        assert.deepEqual(await readPrivate(profile, name), { generation: 2 });
        context.diagnostic(
            "Actual sharing-denied commit retained bytes; holder exited naturally before successful replacement",
        );
    });
});

/**
 * The synthetic distribution reuses the existing inventory format; only the role Node and addon use the real current
 * binaries, and the remaining placeholder members are not executed. This verifies inventory binding and private
 * access ordering, and does not pass a small layout fixture off as a full browser or official installer acceptance.
 */
async function distribution(root: string, includeNative: boolean) {
    const directory = join(root, "installed"),
        files = [];
    const names = [
        "roles/agent/veriq_agent.exe",
        "roles/runner/veriq_runner.exe",
        "roles/cli/veriq_cli.exe",
        "native/veriq_runner.exe",
        "entry/agent.js",
        "entry/cli.js",
        "execution/worker.mjs",
        "execution/provider.mjs",
        "execution/compile-entry.mjs",
        "execution/controlled-command.mjs",
        "execution/controlled-child.mjs",
        "execution/controlled-child-protocol.mjs",
        "execution/controlled-child-preload.mjs",
        "execution/archive.mjs",
        "npm/bin/npm-cli.js",
        "node_modules/tsx/dist/loader.mjs",
        "browser/chrome-win64/chrome.exe",
        "engines/1.0.3-t20/inventory.json",
    ];
    if (includeNative) names.push("native/veriq_native.node");
    for (const path of names) {
        const target = join(directory, path);
        await mkdir(dirname(target), { recursive: true });
        if (path === "roles/agent/veriq_agent.exe") await copyFile(process.execPath, target);
        else if (path === "native/veriq_native.node")
            await copyFile(fileURLToPath(new URL("../../build/Release/veriq_native.node", import.meta.url)), target);
        else await writeFile(target, path);
        const hash = createHash("sha256");
        let sizeBytes = 0;
        for await (const bytes of createReadStream(target)) {
            hash.update(bytes);
            sizeBytes += bytes.length;
        }
        files.push({ path, sizeBytes, sha256: hash.digest("hex") });
    }
    await writeFile(
        join(directory, "runtime-manifest.json"),
        JSON.stringify({
            schemaVersion: 1,
            productVersion: "1.0.0-dev.t20",
            nodeVersion: process.versions.node,
            platform: "win32",
            arch: process.arch,
            engineVersion: "1.0.3-t20",
            files,
        }),
    );
    return await realpath(directory);
}

/**
 * A Windows inventory missing the native module cannot complete a trusted startup; even if the source tree happens to
 * have a loadable addon it must be rejected. This is the required-member check for the installation branch, and does
 * not change explicit development mode or use a global module from the environment as an installation fallback.
 */
test("Windows distribution rejects a missing native capability before private profile access", async (context) => {
    await fixture(context, async (root) => {
        const installed = await distribution(root, false);
        await assert.rejects(loadRuntimeDistribution(installed), /RUNTIME_MEMBER_MISSING/);
    });
});

/**
 * An independently renamed Agent Node verifies the real inventory in a clean module cache and accesses its owned
 * private profile, then checks the physical path of the addon actually loaded; even if a source development addon
 * exists it cannot replace the verified installation member, and the path does not come from inventory content.
 */
test("Windows verified distribution binds its actual addon before private profile access", async (context) => {
    await fixture(context, async (root) => {
        const installed = await distribution(root, true),
            profile = join(root, "profile");
        const script = `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadRuntimeDistribution, assertRuntimeRole } from ${JSON.stringify(
            new URL("../../src/distribution/runtime.ts", import.meta.url).href,
        )};
import { updatePrivate, readPrivate } from ${JSON.stringify(
            new URL("../../src/host/private-files.ts", import.meta.url).href,
        )};
const installed = await loadRuntimeDistribution(process.argv[1]);
assertRuntimeRole(installed, 'agent');
await updatePrivate(process.argv[2], 'descriptor.json', () => ({bound:true}));
assert.deepEqual(await readPrivate(process.argv[2], 'descriptor.json'), {bound:true});
const loaded = Object.keys(createRequire(import.meta.url).cache).filter(path => path.endsWith('.node'));
assert.deepEqual(loaded, [process.argv[3]]);
console.log(JSON.stringify({role:process.execPath, native:loaded, privateRead:true}));
`;
        const { stdout, stderr } = await promisify(execFile)(
            join(installed, "roles/agent/veriq_agent.exe"),
            [
                "--import",
                import.meta.resolve("tsx"),
                "--input-type=module",
                "-e",
                script,
                installed,
                profile,
                join(installed, "native/veriq_native.node"),
            ],
            { timeout: 15000, maxBuffer: 65536, windowsHide: true },
        );
        assert.equal(stderr, "");
        context.diagnostic(`Actual verified role capability: ${stdout.trim()}`);
    });
});
