/**
 * Ordinary host tests of file credential mode verify only the explicit configuration and the actual environment
 * rejection boundary; they do not call synthetic mount text or an in-memory backend persistent-volume acceptance.
 * Real dedicated-user, file-mode, and cross-process readback coverage must be executed by a bounded Linux target
 * fixture, and the desktop default must not automatically downgrade to this mode.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const sourceCliOptions = { timeout: 45000, maxBuffer: 8192 };

async function factory() {
    return (await import("../src/credentials/restricted-file.ts")).managedFileCredentials;
}

test("restricted-file requires explicit managed context and unencrypted storage acknowledgement", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriq-restricted-reject-"));
    try {
        const create = await factory();
        await assert.rejects(
            create({
                mode: "restricted-file",
                managedHeadless: true,
                serviceUid: process.getuid?.() ?? 1000,
                persistentVolume: root,
                profileDirectory: join(root, "profile"),
                acknowledgeUnencryptedStorage: false,
            }),
            /RESTRICTED_FILE_CONTEXT_REQUIRED|VAULT_PLATFORM_UNSUPPORTED/,
        );
        assert.deepEqual(await readdir(root), []);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("restricted-file rejects an ordinary unmounted directory and never creates a fallback profile", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriq-restricted-mount-"));
    try {
        const create = await factory();
        await assert.rejects(
            create({
                mode: "restricted-file",
                managedHeadless: true,
                serviceUid: process.getuid?.() ?? 1000,
                persistentVolume: root,
                profileDirectory: join(root, "profile"),
                acknowledgeUnencryptedStorage: true,
            }),
            /RESTRICTED_FILE_(?:PERSISTENT_VOLUME_REQUIRED|CONTEXT_REQUIRED)|VAULT_PLATFORM_UNSUPPORTED/,
        );
        assert.deepEqual(await readdir(root), []);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("restricted-file rejects UID mismatch before opening the selected volume", async () => {
    const create = await factory();
    await assert.rejects(
        create({
            mode: "restricted-file",
            managedHeadless: true,
            serviceUid: (process.getuid?.() ?? 1000) + 1,
            persistentVolume: "/unopened-owned-volume",
            profileDirectory: "/unopened-owned-volume/profile",
            acknowledgeUnencryptedStorage: true,
        }),
        /RESTRICTED_FILE_CONTEXT_REQUIRED|VAULT_PLATFORM_UNSUPPORTED/,
    );
});

/**
 * The mode argument must be verified by the real CLI entry point, and an invalid service UID is rejected before
 * any credential operation without creating a profile; this child-process test checks only the selection
 * boundary and must not treat a host lacking a persistent mount as a successful file backend run or as
 * substitute evidence for the system vault. The wait budget includes module loading for a cold start of the
 * source entry point.
 */
test("CLI restricted-file selection rejects root service UID before any credential operation", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriq-restricted-cli-"));
    try {
        await assert.rejects(
            promisify(execFile)(
                process.execPath,
                [
                    "--import",
                    "tsx",
                    fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
                    "--config-dir",
                    join(root, "profile"),
                    "--credential-mode",
                    "restricted-file",
                    "--managed-service-uid",
                    "0",
                    "--persistent-volume",
                    root,
                    "--acknowledge-unencrypted-storage",
                    "secret",
                    "delete-profile",
                    "--confirm-all",
                ],
                sourceCliOptions,
            ),
            (error: unknown) => {
                const result = error as { code: number; killed: boolean; stderr: string };
                assert.equal(result.code, 1);
                assert.equal(result.killed, false);
                assert.match(result.stderr, /RESTRICTED_FILE_CONTEXT_REQUIRED|VAULT_PLATFORM_UNSUPPORTED/);
                return true;
            },
        );
        assert.deepEqual(await readdir(root), []);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * A source CLI that explicitly selects OS vault must not fall back to the old context-free plaintext branch
 * merely because release capability is absent; the test invokes only the local-only logout observation of its
 * own empty profile to see the entry selection. Rejection must happen before creating or clearing a file, and
 * the overall migration of the ordinary development default path is still verified separately.
 */
test("explicit OS-vault selection refuses missing source capability instead of using legacy files", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriq-explicit-os-vault-"));
    try {
        await assert.rejects(
            promisify(execFile)(
                process.execPath,
                [
                    "--import",
                    "tsx",
                    fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
                    "--config-dir",
                    join(root, "profile"),
                    "--credential-mode",
                    "os-vault",
                    "logout",
                    "--local-only",
                ],
                sourceCliOptions,
            ),
            (error: unknown) => {
                const result = error as { code: number; killed: boolean; stderr: string };
                assert.equal(result.code, 1);
                assert.equal(result.killed, false);
                assert.match(result.stderr, /RUNTIME_VAULT_CAPABILITY_UNVERIFIED/);
                return true;
            },
        );
        assert.deepEqual(await readdir(root), []);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
