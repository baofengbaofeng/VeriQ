import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, writeFile, symlink, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseDesktopRelease, type DesktopRelease } from "@veriq/runtime/desktop-installation";
import { requireMacDesktopIdentity } from "../src/installation/host-identity.ts";
import { verifyUpdateEnvelope, type DesktopUpdate } from "../src/main/update.ts";
import { desktopInventory } from "../scripts/desktop-inventory.mjs";

/**
 * Each case generates a temporary publisher key and version relation used only for synthetic signature verification,
 * and does not read the OS vault or use production certificates; the fixture describes only the current app's local
 * trust input and never poses as a real signed install, Mac target or accepted releasable candidate.
 */
function fixture() {
    const keys = generateKeyPairSync("ed25519");
    const release: DesktopRelease = {
        schemaVersion: 1,
        appId: "io.github.baofengbaofeng.veriq",
        productName: "VeriQ",
        candidate: "unit-candidate",
        sourceCommit: "a".repeat(40),
        platform: "linux",
        arch: "x64",
        productVersion: "1.0.0",
        signing: { mode: "DEVELOPMENT_UNSIGNED" },
        guiInventorySha256: "b".repeat(64),
        profileFormat: 2,
        updatePublicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
        trustedRuntime: {
            arch: "x64",
            manifestSha256: "c".repeat(64),
            productVersion: "1.0.0",
            nodeVersion: "24.22.1",
            engineVersion: "1.0.3",
        },
    };
    const update: DesktopUpdate = {
        schemaVersion: 1,
        appId: release.appId,
        platform: "linux",
        arch: "x64",
        version: "1.1.0",
        direction: "upgrade",
        fromVersions: ["1.0.0"],
        compatibleEngineVersions: ["1.0.3"],
        runtimeEngineVersion: "1.0.3",
        profileFormat: 2,
        installer: {
            name: "VeriQ-1.1.0-linux-x64.deb",
            sha256: "d".repeat(64),
            sizeBytes: 32,
            nativeSigner: "DETACHED_ED25519",
        },
    };
    const envelope = (value = update) => {
        const payload = Buffer.from(JSON.stringify(value));
        return Buffer.from(
            JSON.stringify({
                payload: payload.toString("base64"),
                signature: sign(null, payload, keys.privateKey).toString("base64"),
            }),
        );
    };
    return { release, update, envelope };
}

/**
 * A publisher signature can only authenticate the exact installer and current origin version, and the test observes
 * both a normal upgrade and an explicitly compatible rollback; the rollback direction is not a universal switch for
 * skipping version or format checks, so a same-version replay, an old format and missing current-engine support must
 * all be rejected.
 */
test("signed update requires exact target, origin version, profile and engine compatibility", () => {
    const { release, update, envelope } = fixture();
    assert.deepEqual(verifyUpdateEnvelope(envelope(), release), update);
    assert.equal(
        verifyUpdateEnvelope(envelope({ ...update, version: "0.9.0", direction: "rollback" }), release).direction,
        "rollback",
    );
    for (const changed of [
        { ...update, version: release.productVersion },
        { ...update, arch: "arm64" as const },
        { ...update, fromVersions: ["0.9.0"] },
        { ...update, compatibleEngineVersions: ["0.0.0"] },
        { ...update, runtimeEngineVersion: "2.0.0" },
        { ...update, profileFormat: 3 },
        { ...update, installer: { ...update.installer, name: "../other.deb" } },
    ])
        assert.throws(
            () => verifyUpdateEnvelope(envelope(changed as DesktopUpdate), release),
            /DESKTOP_UPDATE_MANIFEST_INVALID/,
        );
});

/**
 * A valid body with another publisher's signature, byte tampering, or a local host without the update public key
 * cannot obtain the same update permission; the test uses the real standard signature algorithm and does not
 * replace the verification result; failure occurs before interpreting the installer file path and requesting
 * maintenance stop, so business execution is unaffected.
 */
test("update rejects altered payload, unknown publisher and missing trust root", () => {
    const first = fixture(),
        second = fixture();
    assert.throws(() => verifyUpdateEnvelope(first.envelope(), second.release), /DESKTOP_UPDATE_SIGNATURE_INVALID/);
    const altered = JSON.parse(first.envelope().toString());
    altered.payload = Buffer.from(JSON.stringify({ ...first.update, version: "9.9.9" })).toString("base64");
    assert.throws(
        () => verifyUpdateEnvelope(Buffer.from(JSON.stringify(altered)), first.release),
        /DESKTOP_UPDATE_SIGNATURE_INVALID/,
    );
    const { updatePublicKeyPem: _key, ...withoutKey } = first.release;
    assert.throws(() => verifyUpdateEnvelope(first.envelope(), withoutKey), /DESKTOP_UPDATE_KEY_UNCONFIGURED/);
});

/**
 * The desktop identity must pin the Bundle ID and all four architecture combinations, and Mac Cookie capability
 * additionally requires a private brand verified by a real host in the same process; objects with the same
 * structure, frozen or copied, cannot pass this boundary, and the test does not grant a synthetic Mac actual
 * Keychain operation permission.
 */
test("desktop release identities and Mac host capabilities fail closed", () => {
    const { release } = fixture();
    assert.equal(parseDesktopRelease(release), release);
    for (const change of [
        { appId: "other.application" },
        { arch: "arm64" },
        { platform: "darwin" },
        { profileFormat: 3 },
        { trustedRuntime: { ...release.trustedRuntime, productVersion: "9.0.0" } },
    ])
        assert.throws(() => parseDesktopRelease({ ...release, ...change }), /DESKTOP_RELEASE_INVALID/);
    for (const value of [undefined, true, {}, Object.freeze({ platform: "darwin" })])
        assert.throws(() => requireMacDesktopIdentity(value), /COOKIE_MAC_HOST_IDENTITY_REQUIRED/);
});

/**
 * The GUI byte inventory covers the real generation entry points and local renderer resources; a newly added file
 * changes the independent digest while links cannot enter the candidate; the test creates temporary regular files
 * and checks the observable result, and does not prove the installer usable by scanning source keywords or
 * fabricating a packaging receipt.
 */
test("GUI inventory covers all resources and refuses linked input", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "veriq-gui-inventory-")));
    try {
        for (const part of ["main", "preload", "renderer"]) await mkdir(join(directory, part));
        for (const file of [
            "main/index.js",
            "main/agent.js",
            "main/cli.js",
            "preload/index.cjs",
            "renderer/index.html",
            "LICENSE",
            "THIRD_PARTY_NOTICES.md",
        ])
            await writeFile(join(directory, file), "local-resource");
        const first = await desktopInventory(directory);
        await writeFile(join(directory, "renderer/worker.js"), "local-worker");
        const second = await desktopInventory(directory);
        assert.notEqual(first.sha256, second.sha256);
        assert.equal(second.files.length, first.files.length + 1);
        await symlink(join(directory, "renderer/worker.js"), join(directory, "renderer/link.js"));
        await assert.rejects(desktopInventory(directory), /DESKTOP_GUI_LINK_FORBIDDEN/);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
