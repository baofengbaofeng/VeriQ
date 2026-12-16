// Local operator-managed mirror and structured log export, created only for the test database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

if (import.meta.main) {
    const [directory, workspaceId] = process.argv.slice(2);
    const dir = realpathSync(directory);
    assert.match(workspaceId, /^[a-f0-9-]{36}$/);
    const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    const readme = "Checkout testing guide\n" + "计算".repeat(1100);
    writeFileSync(join(dir, "README.md"), readme);
    git("add", "README.md");
    git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.test",
        "commit",
        "--no-gpg-sign",
        "--allow-empty",
        "-qm",
        "private message",
    );
    const commit = git("rev-parse", "HEAD");
    const path = join(dir, "service.jsonl");
    const entry = {
        workspaceId,
        target: "checkout",
        timestamp: "2026-01-01T00:00:00Z",
        level: "ERROR",
        event: "order.failed",
        status: 502,
        message: "private message",
        token: "never exported",
    };
    writeFileSync(
        path,
        [
            entry,
            { ...entry, workspaceId: randomUUID() },
            { ...entry, target: "other" },
            { ...entry, timestamp: "2026-01-01T00:01:00Z" },
            { ...entry, timestamp: "2025-12-31T23:59:59Z" },
        ]
            .map((x) => JSON.stringify(x))
            .join("\n"),
    );
    const log = { kind: "LOG", workspaceId, target: "checkout", path, events: ["order.failed"] };
    console.log(
        JSON.stringify({
            release: {
                kind: "GIT",
                workspaceId,
                target: "payments",
                path: join(dir, ".git"),
                commit,
                repository: {
                    kind: "SOURCE",
                    url: "https://code.example.invalid/checkout",
                    readmeSha256: createHash("sha256").update(readme).digest("hex"),
                },
            },
            handbook: {
                kind: "GIT",
                workspaceId,
                target: "handbook",
                path: join(dir, ".git"),
                commit,
                repository: {
                    kind: "KNOWLEDGE",
                    url: "https://docs.example.invalid/project",
                    readmeSha256: "0".repeat(64),
                },
            },
            orders: log,
            foreign: { ...log, workspaceId: randomUUID() },
        }),
    );
}

export async function checkEvidence(asset, defectId) {
    const { release } = JSON.parse(process.env.VERIQ_EVIDENCE_SOURCES);
    const git = { source: "release", commit: release.commit };
    const log = { source: "orders", start: "2026-01-01T00:00:00Z", end: "2026-01-01T00:01:00Z" };
    await asset("check-evidence", { ...git, commit: "HEAD" }, 422);
    await asset("check-evidence", { ...git, commit: "a".repeat(40) }, 403);
    await asset("check-evidence", { ...log, path: "other" }, 422);
    await asset("check-evidence", { ...log, source: "foreign" }, 403);
    await asset("check-evidence", { ...log, end: log.start }, 422);
    await asset("check-evidence", { ...log, end: "2026-01-02T00:00:00Z" }, 422);
    for (const selection of [git, log]) {
        const check = await asset("check-evidence", selection);
        assert.deepEqual(Object.keys(check).sort(), ["kind", "target"]);
        const input = { selection, defectId, expectedRevision: 1, requestId: randomUUID() };
        await asset("capture-evidence", { ...input, expectedRevision: 7 }, 409);
        await asset("capture-evidence", { ...input, defectId: randomUUID() }, 404);
        const [a, b] = await Promise.all([asset("capture-evidence", input), asset("capture-evidence", input)]);
        assert.deepEqual(a, b);
        assert.deepEqual(a, await asset("capture-evidence", input));
        await asset("capture-evidence", { ...input, selection: selection === git ? log : git }, 409);
        const data = await asset("get-attachment", { id: a.attachmentId, parentId: defectId });
        const bytes = Buffer.from(data.dataBase64, "base64");
        assert.equal(createHash("sha256").update(bytes).digest("hex"), a.sha256);
        assert.doesNotMatch(bytes.toString(), /private message|never exported|example\.test|\.git/);
        const exported = JSON.parse(bytes);
        assert.equal(exported.target, check.target);
        if (selection === git) {
            assert.equal(exported.commit, git.commit);
            assert.match(exported.tree, /^[a-f0-9]{40}$/);
        } else {
            assert.deepEqual(exported.records, [
                { timestamp: log.start, level: "ERROR", event: "order.failed", status: 502 },
            ]);
        }
    }
    assert.equal((await asset("get-defect", { id: defectId })).attachments.length, 2);
    console.log("PASS pinned Git and scoped log evidence, rejected substitutions, deduplication and byte integrity");
}
