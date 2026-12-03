/**
 * An already serialized large table snapshot preserves the body and host boundary without re-encoding or
 * changing the IPC shape.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { installHostTransport, requestSerialized } from "../../../src/transport/api";

test("serialized table requests retain exact JSON and normal host payloads", async () => {
    const original = globalThis.fetch;
    const body = '{"kind":"DATASET_ROWS","rows":[{"id":"0","value":{"text":"中国\\n\\"quoted\\""}}]}';
    let sent: RequestInit | undefined;
    globalThis.fetch = async (_input, init) => {
        sent = init;
        return Response.json({ data: { id: "table", revision: 1 } });
    };
    try {
        assert.deepEqual(await requestSerialized("/workspaces/ws/table-queries", "POST", body), {
            id: "table",
            revision: 1,
        });
        assert.equal(sent?.body, body);
        assert.equal(new Headers(sent?.headers).get("Content-Type"), "application/json");
        assert.equal(sent?.credentials, "same-origin");
    } finally {
        globalThis.fetch = original;
    }
    let payload: unknown;
    installHostTransport({
        json: async (_path, _method, data) => {
            payload = data;
            return { id: "host-table" };
        },
        binary: async () => {
            throw Error("unused");
        },
        stream: async () => {
            throw Error("unused");
        },
    });
    assert.deepEqual(await requestSerialized("/workspaces/ws/table-queries", "POST", body), { id: "host-table" });
    assert.deepEqual(payload, JSON.parse(body));
});
