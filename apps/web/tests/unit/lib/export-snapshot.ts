import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { exportBatches, type TableExportSource } from "../../../src/lib/page-query";

type Employee = { id: string; displayName: string; membershipRevision: number | null };
const people: Employee[] = Array.from({ length: 102 }, (_, index) => ({
    id: crypto.randomUUID(),
    displayName: `QA ${index} "员工"`,
    membershipRevision: null,
}));
const scope = "a".repeat(64);
const digest = (rows: Employee[]) => createHash("sha256").update(JSON.stringify(rows)).digest("hex");
const manifest = [digest(people.slice(0, 100)), digest([people[100]])];
type Metadata = { exportScope?: string; exportPageDigests?: string[]; revision?: number; descriptorSha256?: string };

function directory(
    change: (batch: Metadata & { items: Employee[] }, read: number) => void,
): TableExportSource<Employee> {
    let calls = 0;
    return {
        key: "employees",
        requireManifest: true,
        async read(page, size) {
            const batch = {
                items: structuredClone(page === 1 ? people.slice(0, 100) : [people[100]]),
                page,
                size,
                total: 101,
                totalPages: 2,
                exportScope: scope,
                ...(page === 1 ? { exportPageDigests: [...manifest] } : {}),
            };
            change(batch, ++calls);
            return batch;
        },
    };
}

async function rows(source: TableExportSource<Employee>) {
    const output: Employee[] = [];
    for await (const batch of exportBatches(source, 101, new AbortController().signal)) output.push(...batch);
    return output;
}

test("a stable first-page manifest authorizes exactly the original ordered employee rows", async () => {
    assert.deepEqual(await rows(directory(() => {})), people.slice(0, 101));
});

test("a reversible employee filter change cannot hide an always-active user behind a unique replacement", async () => {
    // In a second session disable the first user and enable number 102 for
    // both reads of page two. Restoring them before page one fools re-reading alone.
    const source = directory((page, call) => {
        if (call === 2 || call === 3) page.items = [people[101]];
    });
    await assert.rejects(rows(source), /Export rows changed/);
});

test("missing or malformed directory proofs, changed authority and a stale last page all fail closed", async () => {
    for (const corrupt of [
        (first: Metadata) => {
            delete first.exportPageDigests;
        },
        (first: Metadata) => {
            first.exportPageDigests = manifest.slice(0, 1);
        },
        (first: Metadata) => {
            first.exportPageDigests = [...manifest, manifest[0]];
        },
        (first: Metadata) => {
            first.exportPageDigests = [manifest[0], "bad"];
        },
        (first: Metadata) => {
            delete first.exportScope;
        },
    ])
        await assert.rejects(
            rows(
                directory((page, call) => {
                    if (call === 1) corrupt(page);
                }),
            ),
            /Invalid export manifest/,
        );
    for (const alter of [
        (next: Metadata) => {
            delete next.exportScope;
        },
        (next: Metadata) => {
            next.exportScope = "b".repeat(64);
        },
        (next: Metadata) => {
            next.exportPageDigests = manifest;
        },
    ])
        await assert.rejects(
            rows(
                directory((page, call) => {
                    if (call === 2) alter(page);
                }),
            ),
            /Invalid export manifest/,
        );
    await assert.rejects(
        rows(
            directory((page, call) => {
                if (call === 4) page.exportPageDigests = [manifest[0], digest([people[101]])];
            }),
        ),
        /Export rows changed/,
    );
});

test("a changed temporary query revision or compiled descriptor stops otherwise identical rows", async () => {
    for (const [first, changed] of [
        [{ revision: 1 }, { revision: 2 }],
        [{ descriptorSha256: scope }, { descriptorSha256: "b".repeat(64) }],
    ]) {
        const source = directory((batch, call) => Object.assign(batch, call === 2 ? changed : first));
        source.requireManifest = false;
        await assert.rejects(rows(source), /Export rows changed/);
    }
});
