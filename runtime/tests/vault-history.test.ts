/**
 * Online history guard tests use the production native guardian and real persisted drain proofs, and migration
 * may only observe existing stop facts without sending stop requests; the in-memory key backend isolates only
 * system services absent on the current host, while history content and business processes are always created by
 * real code.
 */
import { requirePresent } from "@veriq/contracts/required";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { canonicalBytes } from "@veriq/contracts";
import { ProcessSupervisor } from "../src/execution/processes.ts";
import { WindowsAttemptJournal, type WindowsAttemptRecord } from "../src/execution/windows-journal.ts";
import { CredentialProfile } from "../src/credentials/profile.ts";
import { privateDirectory, updatePrivate } from "../src/host/private-files.ts";
import type { VaultKeyBackend, VaultKeyScope } from "../src/credentials/backend.ts";

const claim = () => ({
    jobId: randomUUID(),
    attemptId: randomUUID(),
    jobKind: "TEST",
    leaseToken: "synthetic-public-history-lease",
    fencingToken: 1,
    expiresAt: "2026-11-14T02:00:00Z",
    serverTime: "2026-11-14T01:59:00Z",
    leaseDurationMs: 60000,
    activationRequired: true,
    snapshotUrl: "https://control.example/snapshot",
    snapshotSha256: "a".repeat(64),
});

/**
 * Normal history on Windows uses the real native journal to save and read back the original Claim, going through
 * formal allocation commit before advancing state; other platforms retain the original JSON path, and an old record
 * explicitly rejected on Windows must not be used as a new trusted commit source.
 */
async function saveAttempt(directory: string, id: string, value: unknown): Promise<void> {
    if (process.platform !== "win32") {
        await updatePrivate(join(directory, "agent/attempts"), `${id}.json`, () => value);
        return;
    }
    const journal = await WindowsAttemptJournal.open(join(directory, "agent"));
    try {
        const record = value as WindowsAttemptRecord;
        if (![...journal.records()].some((saved) => saved.claim.attemptId === id)) {
            const allocated = { ...record, state: "ALLOCATED" as const };
            delete allocated.stop;
            journal.save(allocated);
        }
        journal.save(record);
        assert.deepEqual([...journal.records()], [record]);
    } finally {
        journal.close();
    }
}

/**
 * The negative case replaces only the specified row inside the database already natively initialized by this run,
 * simulating post-save corruption without requiring the production writer to accept invalid content; restoring the
 * known original row is likewise limited to that synthetic fixture, and no repair, old-JSON import, or relaxed
 * validation capability is added to the migration entry.
 */
async function replaceAttempt(directory: string, id: string, value: unknown): Promise<void> {
    if (process.platform !== "win32") {
        await updatePrivate(join(directory, "agent/attempts"), `${id}.json`, () => value);
        return;
    }
    const journal = await WindowsAttemptJournal.open(join(directory, "agent"));
    let db: DatabaseSync | undefined;
    try {
        db = new DatabaseSync(join(directory, "agent/journal/veriq-online.sqlite"), { timeout: 3000 });
        db.exec("PRAGMA synchronous=FULL");
        const record = value as WindowsAttemptRecord;
        assert.equal(
            db
                .prepare("UPDATE veriq_online_attempts SET claim=?,document=?,state=? WHERE attempt_id=?")
                .run(Buffer.from(canonicalBytes(record.claim)).toString(), JSON.stringify(record), record.state, id)
                .changes,
            1,
        );
    } finally {
        try {
            db?.close();
        } finally {
            journal.close();
        }
    }
}

/**
 * Before and after observation, compare the Claim, document, state, and timestamp bytes of the raw Windows
 * database row, with the native read-only session retaining the parent chain; other platforms continue to compare
 * the original JSON file, ensuring the migration guard does not rewrite history or fabricate stop evidence through
 * read-only verification.
 */
async function attemptBytes(directory: string, id: string): Promise<Buffer> {
    if (process.platform !== "win32") return readFile(join(directory, "agent/attempts", `${id}.json`));
    const journal = await WindowsAttemptJournal.openExisting(join(directory, "agent"));
    assert(journal);
    let db: DatabaseSync | undefined;
    try {
        assert.equal([...journal.records()].length, 1);
        db = new DatabaseSync(join(directory, "agent/journal/veriq-online.sqlite"), { timeout: 3000, readOnly: true });
        return Buffer.from(
            JSON.stringify(
                db
                    .prepare(
                        "SELECT attempt_id,claim,document,state,updated_at FROM veriq_online_attempts " +
                            "WHERE attempt_id=?",
                    )
                    .get(id),
            ),
        );
    } finally {
        try {
            db?.close();
        } finally {
            journal.close();
        }
    }
}
async function fixture(run: (directory: string, profile: CredentialProfile) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "veriq-history-"));
    const directory = join(root, "profile");
    const keys = new Map<string, Buffer>();
    const backend: VaultKeyBackend = {
        async get(scope: VaultKeyScope) {
            const key = keys.get(JSON.stringify(scope));
            return key ? { status: "ok", key: Buffer.from(key) } : { status: "missing" };
        },
        async set(scope: VaultKeyScope, key: Buffer) {
            keys.set(JSON.stringify(scope), Buffer.from(key));
            return { status: "ok" };
        },
        async delete(scope: VaultKeyScope) {
            return { status: keys.delete(JSON.stringify(scope)) ? "ok" : "missing" };
        },
        async probe() {
            return { status: "ready" };
        },
    };
    try {
        await privateDirectory(directory);
        await run(directory, new CredentialProfile(directory, { backend }));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

test("migration observes a real drained history without signaling a live worker or changing records", async () =>
    fixture(async (directory, profile) => {
        const value = claim(),
            id = value.attemptId;
        const records = join(directory, "agent", "processes");
        const processes = new ProcessSupervisor(records);
        await saveAttempt(directory, id, {
            claim: value,
            state: "STOPPED",
            work: join(directory, "agent", "work", id),
        });
        try {
            const child = await processes.start(id, {
                executable: process.execPath,
                args: ["-e", "console.log('ready');setInterval(()=>{},1000)"],
                cwd: directory,
                env:
                    process.platform === "win32"
                        ? { SystemRoot: requirePresent(process.env.SystemRoot), PATH: requirePresent(process.env.PATH) }
                        : {},
            });
            assert.equal(await child.firstLine(), "ready");
            await assert.rejects(profile.migrate(), /VAULT_RUNTIME_RECOVERY_REQUIRED/);
            assert.equal(await processes.isRunning(child.pid), true);
            const receipt = await processes.terminateAttempt(id, "TEST_STOP");
            assert.equal(receipt.processStopped, true);
            const stopped = {
                claim: value,
                state: "STOPPED",
                work: join(directory, "agent", "work", id),
                stop: receipt,
            };
            await saveAttempt(directory, id, stopped);
            const names = [join(records, `${id}.process.json`), join(records, `${id}.drained.json`)];
            const before = [
                await attemptBytes(directory, id),
                ...(await Promise.all(names.map((name) => readFile(name)))),
            ];
            await profile.migrate();
            assert.deepEqual(
                [await attemptBytes(directory, id), ...(await Promise.all(names.map((name) => readFile(name))))],
                before,
            );
            for (const stop of [
                { ...receipt, attemptId: randomUUID() },
                { ...receipt, processStopScope: "NO_PROCESS_SPAWNED" },
                { ...receipt, processStopScope: "CONTROLLED_WORKER_BROWSER" },
                { ...receipt, processStopScope: "UNKNOWN" },
                { ...receipt, processStopped: "true" },
                { ...receipt, stoppedAt: "not-a-timestamp" },
                { ...receipt, extra: true },
            ]) {
                await replaceAttempt(directory, id, {
                    claim: value,
                    state: "STOPPED",
                    work: join(directory, "agent", "work", id),
                    stop,
                });
                await assert.rejects(profile.migrate(), /VAULT_RUNTIME_RECOVERY_REQUIRED/);
            }
            await replaceAttempt(directory, id, stopped);
            const proof = JSON.parse(requirePresent(before[2]).toString());
            await updatePrivate(records, `${id}.drained.json`, () => ({
                ...proof,
                nonce: randomUUID(),
            }));
            await assert.rejects(profile.migrate(), /VAULT_RUNTIME_RECOVERY_REQUIRED/);
        } finally {
            await processes.terminateAttempt(id, "TEST_FINALLY");
        }
    }));

test("migration accepts valid pre-spawn history but rejects a process orphan and malformed claims", async () =>
    fixture(async (directory, profile) => {
        const value = claim(),
            id = value.attemptId;
        const records = join(directory, "agent", "processes");
        const record = {
            claim: value,
            state: "ACTIVATED",
            work: join(directory, "agent", "work", id),
        };
        await saveAttempt(directory, id, record);
        await profile.migrate();
        const stop = {
            attemptId: id,
            processStopped: true,
            processStopScope: "NO_PROCESS_SPAWNED",
            reason: "NO_PROCESS_SPAWNED",
            stoppedAt: new Date().toISOString(),
        };
        await saveAttempt(directory, id, { ...record, stop });
        await profile.migrate();
        await replaceAttempt(directory, id, {
            ...record,
            state: "STOPPED",
            stop: { ...stop, processStopScope: "FULL_DESCENDANT_TREE" },
        });
        await assert.rejects(profile.migrate(), /VAULT_RUNTIME_RECOVERY_REQUIRED/);
        await replaceAttempt(directory, id, {
            ...record,
            claim: { attemptId: id },
        });
        await assert.rejects(profile.migrate(), /VAULT_RUNTIME_RECOVERY_REQUIRED/);
        await replaceAttempt(directory, id, record);
        await updatePrivate(records, `${randomUUID()}.process.json`, () => ({ state: "STOPPED" }));
        await assert.rejects(profile.migrate(), /VAULT_RUNTIME_RECOVERY_REQUIRED/);
    }));

/**
 * File boundaries use bounded real private members to verify strict parsing and scan limits, without relying on
 * source strings or forged OS results; an oversized record, unknown member, and identity mismatch must all keep
 * the migration rejecting, and existing valid history bytes are not repaired or discarded due to observation
 * failure.
 */
test("history observation rejects oversized records, mismatched identity and unknown members", async () =>
    fixture(async (directory, profile) => {
        const { ProcessRecords } = await import("../src/execution/records.ts");
        const value = claim(),
            id = value.attemptId;
        const attempts = join(directory, "agent", "attempts");
        const record = {
            claim: value,
            state: "ALLOCATED",
            work: join(directory, "agent", "work", id),
        };
        await updatePrivate(attempts, `${id}.json`, () => ({ ...record, work: "x".repeat(65536) }));
        await assert.rejects(profile.migrate(), /VAULT_RUNTIME_RECOVERY_REQUIRED/);
        await updatePrivate(attempts, `${id}.json`, () => ({
            ...record,
            claim: { ...value, attemptId: randomUUID() },
        }));
        await assert.rejects(profile.migrate(), /VAULT_RUNTIME_RECOVERY_REQUIRED/);
        await updatePrivate(attempts, `${id}.json`, () => record);
        await privateDirectory(join(attempts, "unknown"));
        await assert.rejects(profile.migrate(), /VAULT_RUNTIME_RECOVERY_REQUIRED/);
        await rm(join(attempts, "unknown"), { recursive: true });
        await updatePrivate(attempts, `${randomUUID()}.json`, () => record);
        const observed = await ProcessRecords.open(attempts);
        assert(observed);
        try {
            await assert.rejects(observed.names(1), /PROCESS_RECORD_LIMIT_OR_TYPE/);
        } finally {
            await observed.close();
        }
    }));
