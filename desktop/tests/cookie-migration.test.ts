/**
 * Cookie migration tests create synthetic databases and log files only in their own temporary profile, and check
 * confirmation, recovery and fixed-member retirement behavior; they neither read user login Cookies nor treat file
 * disappearance as physical erasure or proof of actual Chromium encryption.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareCookieStorage } from "../src/main/auth/cookie-migration.ts";

async function fixture(run: (profile: string, partition: string) => Promise<void>) {
    const profile = await realpath(await mkdtemp(join(tmpdir(), "veriq-cookie-test-")));
    const partition = join(profile, "electron/Partitions/veriq-host");
    await mkdir(partition, { recursive: true, mode: 0o700 });
    await mkdir(join(partition, "Network"), { mode: 0o700 });
    try {
        await run(profile, partition);
    } finally {
        await chmod(join(partition, "Network"), 0o700);
        await rm(profile, { recursive: true, force: true });
    }
}
const cookieNames = ["Cookies", "Cookies-wal", "Cookies-shm", "Cookies-journal"];

test("new Cookie profile activates without asking to delete nonexistent state", async () =>
    fixture(async (profile) => {
        await prepareCookieStorage(profile, join(profile, "electron"), async () => {
            throw new Error("UNEXPECTED_CONFIRMATION");
        });
        assert.equal(JSON.parse(await readFile(join(profile, "cookie-protection.json"), "utf8")).state, "active");
    }));

test("declining legacy Cookie migration preserves original database and journal bytes", async () =>
    fixture(async (profile, partition) => {
        await writeFile(join(partition, "Cookies"), "synthetic legacy", { mode: 0o600 });
        await assert.rejects(
            prepareCookieStorage(profile, join(profile, "electron"), async () => false),
            /COOKIE_MIGRATION_REQUIRED/,
        );
        assert.equal(await readFile(join(partition, "Cookies"), "utf8"), "synthetic legacy");
        await assert.rejects(readFile(join(profile, "cookie-protection.json")), { code: "ENOENT" });
    }));

test("explicit Cookie reset retires only fixed database members in both known layouts", async () =>
    fixture(async (profile, partition) => {
        for (const directory of [partition, join(partition, "Network")]) {
            for (const name of cookieNames) await writeFile(join(directory, name), "synthetic legacy", { mode: 0o600 });
            await writeFile(join(directory, "unrelated"), "preserved", { mode: 0o600 });
        }
        let confirmations = 0;
        await prepareCookieStorage(profile, join(profile, "electron"), async () => {
            confirmations++;
            return true;
        });
        assert.equal(confirmations, 1);
        for (const directory of [partition, join(partition, "Network")]) {
            for (const name of cookieNames) await assert.rejects(readFile(join(directory, name)), { code: "ENOENT" });
            assert.equal(await readFile(join(directory, "unrelated"), "utf8"), "preserved");
        }
        await prepareCookieStorage(profile, join(profile, "electron"), async () => {
            throw new Error("UNEXPECTED_REPEAT");
        });
    }));

test("interrupted approved retirement keeps pending state and resumes before any Cookie Session", async () =>
    fixture(async (profile, partition) => {
        await writeFile(join(partition, "Cookies"), "first", { mode: 0o600 });
        await writeFile(join(partition, "Network/Cookies"), "second", { mode: 0o600 });
        await assert.rejects(
            prepareCookieStorage(profile, join(profile, "electron"), async () => {
                await chmod(join(partition, "Network"), 0o500);
                return true;
            }),
        );
        assert.equal(JSON.parse(await readFile(join(profile, "cookie-protection.json"), "utf8")).state, "resetting");
        assert.equal(await readFile(join(partition, "Network/Cookies"), "utf8"), "second");
        await chmod(join(partition, "Network"), 0o700);
        await prepareCookieStorage(profile, join(profile, "electron"), async () => {
            throw new Error("APPROVED_RESET_REPROMPTED");
        });
        await assert.rejects(readFile(join(partition, "Network/Cookies")), { code: "ENOENT" });
    }));

/**
 * Database size and file type checks are both performed through real temporary members, and sparse files occupy
 * only a small amount of test disk; Cookies exceeding the general configuration quota may be retired, but links,
 * public files and metadata beyond the fixed Cookie metadata limit must all be left unchanged and must not prompt
 * the user to confirm deletion.
 */
test("Cookie retirement is metadata-only for large files and refuses unsafe members", async () =>
    fixture(async (profile, partition) => {
        const { open, symlink, lstat } = await import("node:fs/promises");
        const path = join(partition, "Cookies");
        const file = await open(path, "wx", 0o600);
        try {
            await file.truncate(2 * 1024 * 1024 + 1);
        } finally {
            await file.close();
        }
        await prepareCookieStorage(profile, join(profile, "electron"), async () => true);
        await assert.rejects(lstat(path), { code: "ENOENT" });
        await rm(join(profile, "cookie-protection.json"));
        const other = join(profile, "unrelated");
        await writeFile(other, "preserved", { mode: 0o600 });
        await symlink(other, path);
        let asked = false;
        const confirm = async () => {
            asked = true;
            return true;
        };
        await assert.rejects(prepareCookieStorage(profile, join(profile, "electron"), confirm));
        assert.equal(asked, false);
        assert.equal(await readFile(other, "utf8"), "preserved");
        await rm(path);
        await writeFile(path, "public", { mode: 0o644 });
        await chmod(path, 0o644);
        await assert.rejects(
            prepareCookieStorage(profile, join(profile, "electron"), confirm),
            process.platform === "darwin" ? /DARWIN_PRIVATE_INVALID/ : /COOKIE_STORAGE_NOT_PRIVATE/,
        );
        assert.equal(asked, false);
        await chmod(path, 0o600);
        const oversized = await open(path, "r+");
        try {
            await oversized.truncate(64 * 1024 * 1024 + 1);
        } finally {
            await oversized.close();
        }
        await assert.rejects(
            prepareCookieStorage(profile, join(profile, "electron"), confirm),
            process.platform === "darwin" ? /DARWIN_PRIVATE_INVALID/ : /COOKIE_STORAGE_NOT_PRIVATE/,
        );
        assert.equal(asked, false);
        assert.equal((await lstat(path)).size, 64 * 1024 * 1024 + 1);
    }));
