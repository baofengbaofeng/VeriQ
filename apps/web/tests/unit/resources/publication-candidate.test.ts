import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../../../src/transport/api";
import { publicationCandidate, publishCandidate } from "../../../src/features/resources/candidate";
import type { Draft, Version, Resource } from "../../../src/features/resources/adapters";

const draft = { resourceId: "case", revision: 1, documentHash: "document" } as Draft;
const version = { workspaceId: "w", resourceId: "case", id: "v", sha256: "document" } as Version;
const preview = { ...draft, candidateVersionId: "v", engineVersion: "1.0.0", sourceHash: "source" };
const current = { workspaceId: "w", id: "case", status: "PUBLISHED", latestVersionId: "v" } as Resource;

test("only the latest authorized candidate can bypass validation", async () => {
    const read = (header: Resource, revision = 1) =>
        publicationCandidate(
            { preview: async () => ({ ...preview, revision }), resource: async () => header },
            "w",
            draft,
            new AbortController().signal,
            () => {},
        );
    assert.equal((await read(current)).exists, true);
    assert.equal((await read({ ...current, latestVersionId: "other" })).exists, false);
    await assert.rejects(read(current, 2));
    await assert.rejects(read({ ...current, workspaceId: "another" }));
    await assert.rejects(read({ ...current, status: "ARCHIVED" }));
});

test("a lost publish response permits one exact read without claiming authorship or retrying", async () => {
    const io: string[] = [];
    const recover = (saved: Version) =>
        publishCandidate(
            {
                publish: async () => {
                    io.push("publish");
                    throw new Error("timeout");
                },
                version: async (id, key) => {
                    io.push(id + "/" + key);
                    return saved;
                },
            },
            "w",
            preview,
            "proof",
            new AbortController().signal,
            () => {},
        );
    assert.deepEqual(await recover(version), { version, existing: true });
    assert.deepEqual(io, ["publish", "case/v"]);
    await assert.rejects(recover({ ...version, sha256: preview.sourceHash }));
    await assert.rejects(recover({ ...version, workspaceId: "other" }));
});

test("cancellation during the identity check blocks subsequent reads", async () => {
    const abort = new AbortController();
    let reads = 0;
    await assert.rejects(
        publicationCandidate(
            {
                preview: async () => {
                    abort.abort();
                    return preview;
                },
                resource: async () => {
                    reads++;
                    return current;
                },
            },
            "w",
            draft,
            abort.signal,
            () => {},
        ),
    );
    assert.equal(reads, 0);
});

test("a definitive authorization failure never falls back to a version read", async () => {
    let reads = 0;
    const denied = new ApiError("FORBIDDEN", "Forbidden", 403, "");
    const attempted = publishCandidate(
        {
            publish: async () => {
                throw denied;
            },
            version: async () => {
                reads++;
                return version;
            },
        },
        "w",
        preview,
        "proof",
        new AbortController().signal,
        () => {},
    );
    await assert.rejects(attempted, denied);
    assert.equal(reads, 0);
});
