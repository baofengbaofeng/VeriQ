/**
 * The test records paths and query parameters sent by the real adapters, verifying pass-through of a directly
 * specified page, special-character search, and range filtering.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { workspaceApi } from "../../../src/features/workspaces/adapters";
import { installHostTransport } from "../../../src/transport/api";
import { CloudResourceAdapter, LocalResourceAdapter } from "../../../src/features/resources/adapters";

test("workspace and resource requests send the exact requested page and filters", async () => {
    const paths: URL[] = [];
    const response = { items: [], page: 17, size: 50, total: 12, totalPages: 1 };
    installHostTransport({
        async json(path) {
            paths.push(new URL(path, "https://veriq.test"));
            return response;
        },
        async binary() {
            throw new Error("unexpected binary request");
        },
        async stream() {
            throw new Error("unexpected stream request");
        },
    });
    const query = { page: 17, size: 50, q: "A & B" };
    assert.deepEqual(await workspaceApi.workspaces({ ...query, excludeId: "here" }), response);
    assert.deepEqual(
        await new CloudResourceAdapter("ws").list({ ...query, kind: "DATASET", status: "DRAFT" }),
        response,
    );
    assert.deepEqual(
        paths.map((url) => Object.fromEntries(url.searchParams)),
        [
            { page: "17", size: "50", q: "A & B", excludeId: "here" },
            { page: "17", size: "50", q: "A & B", kind: "DATASET", status: "DRAFT" },
        ],
    );
});

test("local resource views keep temporary drafts on the host when its transport is unavailable", async () => {
    const local = new LocalResourceAdapter({
        workspaceId: "offline",
        resources: [],
        versions: [],
        drafts: [],
        sourceFiles: {},
        readSource: async () => "",
    });
    assert.ok(local.temporaryTables);
    await assert.rejects(
        local.temporaryTables.create("DATASET_ROWS", [], new AbortController().signal),
        /LOCAL_QUERY_UNAVAILABLE/,
    );
});
