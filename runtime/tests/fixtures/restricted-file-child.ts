/**
 * This bounded child program runs only inside the dedicated owned account and bind volume of a temporary Linux
 * CI job, actually creating, reading, and retiring credentials across processes and checking permission denial;
 * all business values are public synthetic markers, random raw keys are never written to output, and the test
 * does not claim OS vault, machine power-loss, or formal deployment persistence acceptance.
 */
import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { isIndependentNode24 } from "../../src/distribution/node-version.ts";
import { chmod, lstat, readFile, readdir, readlink, realpath, rename, symlink, unlink, open } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir, userInfo } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { VaultFiles } from "../../src/credentials/files.ts";
import { managedFileCredentials } from "../../src/credentials/restricted-file.ts";
import { CredentialProfile } from "../../src/credentials/profile.ts";
import { SecretStore } from "../../src/credentials/store.ts";
import { DeviceStore } from "../../src/agent/enrollment.ts";
import { updatePrivate } from "../../src/host/private-files.ts";

assert.equal(process.platform, "linux");
assert(isIndependentNode24(process.versions));
const [phase, volume, uid] = process.argv.slice(2);
assert(volume && uid && ["closure", "seed", "restart", "retired"].includes(requirePresent(phase)));
const codeRoot = resolve(import.meta.dirname, "../..");
const code = await lstat(codeRoot),
    source = await lstat(import.meta.filename);
assert.equal(process.cwd(), codeRoot);
assert.equal(code.uid, 0);
assert.equal(code.mode & 0o777, 0o755);
assert.equal(source.uid, 0);
assert.equal(source.mode & 0o777, 0o644);
/**
 * The service process opens the fixed fixture ancestor itself before the credential factory, preventing a layout
 * error where root can read the directory and thereby mask a dropped-privilege account that only has execute
 * permission; the same held handle must confirm root ownership, 0755 mode, and the original directory inode, and
 * after closing it in finally, write the actual identity to the stage report without reading ownership markers or
 * any credentials.
 */
assert.equal(requirePresent(process.getuid)(), Number(uid));
assert.equal(requirePresent(process.geteuid)(), Number(uid));
const fixtureAncestor = resolve(codeRoot, "../..");
assert.match(fixtureAncestor, /^\/var\/tmp\/veriq-restricted-ci-[0-9a-f-]{36}$/);
assert.equal(volume, join(fixtureAncestor, "volume"));
const ancestor = await lstat(fixtureAncestor);
assert(ancestor.isDirectory() && !ancestor.isSymbolicLink());
assert.equal(ancestor.uid, 0);
assert.equal(ancestor.mode & 0o7777, 0o755);
const ancestorDirectoryFd: Record<string, unknown> = {
    path: fixtureAncestor,
    openedByUid: requirePresent(process.getuid)(),
    openedByEuid: requirePresent(process.geteuid)(),
    openedByGid: requirePresent(process.getgid)(),
    openedByEgid: requirePresent(process.getegid)(),
    closed: false,
};
const ancestorHandle = await open(fixtureAncestor, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
try {
    const observed = await ancestorHandle.stat();
    assert(observed.isDirectory());
    assert.equal(observed.dev, ancestor.dev);
    assert.equal(observed.ino, ancestor.ino);
    assert.equal(observed.uid, 0);
    assert.equal(observed.mode & 0o7777, 0o755);
    Object.assign(ancestorDirectoryFd, {
        ownerUid: observed.uid,
        ownerGid: observed.gid,
        mode: observed.mode & 0o7777,
        dev: observed.dev,
        ino: observed.ino,
    });
} finally {
    await ancestorHandle.close();
    ancestorDirectoryFd.closed = true;
}
const directory = join(volume, "profile");
const policy = {
    mode: "restricted-file" as const,
    managedHeadless: true,
    serviceUid: Number(uid),
    persistentVolume: volume,
    profileDirectory: directory,
    acknowledgeUnencryptedStorage: true,
};
const options = await managedFileCredentials(policy),
    backend = options.backend;
const profile = new CredentialProfile(directory, options);
const ref = {
    issuerId: "owned",
    workspaceId: "11111111-1111-4111-8111-111111111111",
    secretRef: "service",
    versionId: "22222222-2222-4222-8222-222222222222",
};
const device = {
    server: "https://control.example",
    runnerId: "33333333-3333-4333-8333-333333333333",
    workspaceId: ref.workspaceId,
    deviceToken: "synthetic-owned-restricted-device",
    expiresAt: "2027-01-01T00:00:00Z",
};
const facts: Record<string, unknown> = {
    phase,
    codeRoot,
    cwd: process.cwd(),
    sourceOwnerUid: source.uid,
    sourceMode: source.mode & 0o777,
    uid: requirePresent(process.getuid)(),
    euid: requirePresent(process.geteuid)(),
    gid: requirePresent(process.getgid)(),
    egid: requirePresent(process.getegid)(),
    passwdHome: userInfo().homedir,
    observedHome: homedir(),
    homeEnvironmentProvided: process.env.HOME !== undefined,
    pid: process.pid,
    node: process.versions.node,
    executable: process.execPath,
    mode: "restricted-file",
    encryptionAtRest: false,
    networkNamespace: await readlink("/proc/self/ns/net"),
    tsxCacheDisabled: process.env.TSX_DISABLE_CACHE === "1",
    ancestorDirectoryFd,
};
const status = await readFile("/proc/self/status", "utf8");
const procUid = /^Uid:\s+([0-9\s]+)$/m.exec(status)?.[1]?.trim().split(/\s+/).map(Number);
const procGid = /^Gid:\s+([0-9\s]+)$/m.exec(status)?.[1]?.trim().split(/\s+/).map(Number);
assert.equal(procUid?.length, 4);
assert.equal(procGid?.length, 4);
assert(procUid.every((value) => value === Number(uid)));
assert(procGid.every((value) => value === requirePresent(process.getgid)()));
assert.equal(/^NoNewPrivs:\s+(\d+)$/m.exec(status)?.[1], "1");
Object.assign(facts, { procUid, procGid, noNewPrivileges: true });
assert.equal(requirePresent(process.getuid)(), Number(uid));
assert.equal((await backend.probe(AbortSignal.timeout(5000))).status, "ready");
if (phase === "closure") {
    /**
     * This enumeration must pass through the esbuild transform used by tsx to execute under the default Node24
     * type-erasure mode, then really import each production public entry of the deployment manifest; it records only
     * entries that finally land inside the copy tree and invokes no browser, CLI, or control platform, thereby proving
     * the offline loading capability of the preparation closure on its own.
     */
    enum LoaderMarker {
        Ready = "tsx-esbuild",
    }
    const manifest = JSON.parse(await readFile(join(codeRoot, "package.json"), "utf8"));
    const loadedPackages = [];
    for (const name of Object.keys({
        ...manifest.dependencies,
        ...manifest.optionalDependencies,
    }).sort()) {
        const url = import.meta.resolve(name),
            path = await realpath(fileURLToPath(url)),
            member = relative(codeRoot, path);
        assert(!isAbsolute(member) && member !== ".." && !member.startsWith("../"), "FIXTURE_PUBLIC_ENTRY_OUTSIDE");
        await import(name);
        loadedPackages.push({ name, path });
    }
    Object.assign(facts, { loaderMarker: LoaderMarker.Ready, loadedPackages });
} else if (phase === "seed") {
    await profile.transaction(async (tx) => {
        await tx.set(ref, "synthetic-owned-restricted-value");
        await tx.saveDevice(device, true);
        await tx.saveRotation({
            previous: device,
            clientRequestId: ref.versionId,
            replacementToken: "synthetic-owned-restricted-replacement",
        });
    });
    await updatePrivate(directory, "public-marker.json", () => ({ retained: true }));
    facts.threePurposesCreated = true;
} else if (phase === "restart") {
    assert.equal(await new SecretStore(directory, options).resolve(ref), "synthetic-owned-restricted-value");
    assert.equal((await new DeviceStore(directory, options).load()).deviceToken, device.deviceToken);
    assert.equal(
        (await profile.transaction((tx) => tx.rotation()))?.replacementToken,
        "synthetic-owned-restricted-replacement",
    );
    const manifest = JSON.parse(await readFile(join(directory, "vault/profile.json"), "utf8"));
    const scope = { profileId: manifest.profileId, keyVersion: manifest.keyVersion };
    const member = `raw-key-${scope.profileId}-${scope.keyVersion}.json`,
        keyPath = join(directory, "restricted-keys", member);
    const file = await lstat(keyPath),
        parent = await lstat(join(directory, "restricted-keys"));
    assert.equal(file.uid, Number(uid));
    assert.equal(file.mode & 0o777, 0o600);
    assert.equal(parent.uid, Number(uid));
    assert.equal(parent.mode & 0o777, 0o700);
    const raw = JSON.parse(await readFile(keyPath, "utf8"));
    assert.equal(Buffer.from(raw.key, "base64url").length, 32);
    await chmod(keyPath, 0o644);
    try {
        assert.equal((await backend.get(scope, AbortSignal.timeout(5000))).status, "failed");
    } finally {
        await chmod(keyPath, 0o600);
    }
    await rename(keyPath, `${keyPath}.held`);
    try {
        await symlink(`${keyPath}.held`, keyPath);
        assert.equal((await backend.get(scope, AbortSignal.timeout(5000))).status, "failed");
    } finally {
        await unlink(keyPath);
        await rename(`${keyPath}.held`, keyPath);
    }
    const concurrentScope = { profileId: randomUUID(), keyVersion: randomUUID() };
    const left = randomBytes(32),
        right = randomBytes(32);
    try {
        const other = await managedFileCredentials(policy);
        const results = await Promise.all([
            backend.set(concurrentScope, left, AbortSignal.timeout(5000)),
            other.backend.set(concurrentScope, right, AbortSignal.timeout(5000)),
        ]);
        assert.deepEqual(results.map((result) => result.status).sort(), ["failed", "ok"]);
        const actual = await backend.get(concurrentScope, AbortSignal.timeout(5000));
        assert.equal(actual.status, "ok");
        if (actual.status === "ok") {
            try {
                assert.equal(actual.key.equals(results[0].status === "ok" ? left : right), true);
            } finally {
                actual.key.fill(0);
            }
        }
    } finally {
        left.fill(0);
        right.fill(0);
        assert(["ok", "missing"].includes((await backend.delete(concurrentScope, AbortSignal.timeout(5000))).status));
        assert.equal((await backend.get(concurrentScope, AbortSignal.timeout(5000))).status, "missing");
    }
    /**
     * The fault injected here is a returned error after real file publication and real unlink have completed,
     * verifying that the production backend does not misreport a cleanup exception as unmodified; the fault is an
     * explicit test seam that does not claim a real kernel failure, and a subsequent formal read still confirms the
     * exact key is present or absent.
     */
    const uncertainScope = { profileId: randomUUID(), keyVersion: randomUUID() },
        uncertainMaterial = randomBytes(32);
    const originalClose = VaultFiles.prototype.close,
        originalRemove = VaultFiles.prototype.remove;
    try {
        let injected = false;
        VaultFiles.prototype.close = async function () {
            await originalClose.call(this);
            if (!injected && this.directory === join(directory, "restricted-keys")) {
                injected = true;
                throw new Error("INJECTED_POST_PUBLISH_CLOSE");
            }
        };
        assert.equal(
            (await backend.set(uncertainScope, uncertainMaterial, AbortSignal.timeout(5000))).status,
            "mutation-unconfirmed",
        );
        VaultFiles.prototype.close = originalClose;
        const actual = await backend.get(uncertainScope, AbortSignal.timeout(5000));
        assert.equal(actual.status, "ok");
        if (actual.status === "ok") {
            try {
                assert.equal(actual.key.equals(uncertainMaterial), true);
            } finally {
                actual.key.fill(0);
            }
        }
        VaultFiles.prototype.remove = async function (member) {
            await originalRemove.call(this, member);
            if (this.directory === join(directory, "restricted-keys")) throw new Error("INJECTED_POST_UNLINK_RETURN");
        };
        assert.equal((await backend.delete(uncertainScope, AbortSignal.timeout(5000))).status, "mutation-unconfirmed");
        VaultFiles.prototype.remove = originalRemove;
        assert.equal((await backend.get(uncertainScope, AbortSignal.timeout(5000))).status, "missing");
    } finally {
        VaultFiles.prototype.close = originalClose;
        VaultFiles.prototype.remove = originalRemove;
        uncertainMaterial.fill(0);
        assert(["ok", "missing"].includes((await backend.delete(uncertainScope, AbortSignal.timeout(5000))).status));
    }
    Object.assign(facts, {
        threePurposesReadAfterRestart: true,
        privateFileMode: file.mode & 0o777,
        privateDirectoryMode: parent.mode & 0o777,
        rawKeyFileConfirmed: true,
        publicModeRefused: true,
        symlinkRefused: true,
        concurrentOverwriteRefused: true,
        postPublishCloseUnconfirmed: true,
        postUnlinkUnconfirmed: true,
    });
} else {
    await assert.rejects(new DeviceStore(directory, options).load(), /VAULT_PROFILE_DELETED/);
    assert.deepEqual(await readdir(join(directory, "restricted-keys")), []);
    assert.deepEqual(await readdir(join(directory, "vault")), ["deletion.json"]);
    assert.equal(JSON.parse(await readFile(join(directory, "public-marker.json"), "utf8")).retained, true);
    Object.assign(facts, {
        exactKeysRemoved: true,
        tombstoneRetained: true,
        publicDataRetained: true,
        restartCannotReinitialize: true,
    });
}
process.stdout.write(JSON.stringify(facts) + "\n");
