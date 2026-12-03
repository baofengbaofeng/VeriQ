import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { MessagePortMain } from "electron";
import { LocalTableUploads } from "../src/main/local/local-table-upload.ts";
import { tableCapacityBytes, tableFrameBytes } from "../src/shared/table-transfer.ts";

/**
 * 以手动发送的帧控制读取边界，先观察宿主的读取许可再中断或提交坏帧；真实端口与隔离 preload 另由原生测试覆盖。
 */
function transfer(uploads: LocalTableUploads, length: number) {
    const messages: unknown[] = [];
    const port = Object.assign(new EventEmitter(), {
        start() {},
        close() {},
        postMessage(message: unknown) {
            messages.push(message);
        },
    });
    const finished = uploads.accept(port as unknown as MessagePortMain, async (read) => (await read(length)).length);
    return { messages, finished, send: (data: Uint8Array) => port.emit("message", { data }) };
}

test("scope changes cancel each reserved transfer and restore the full aggregate capacity", async () => {
    const uploads = new LocalTableUploads();
    const first = transfer(uploads, tableCapacityBytes);
    const second = transfer(uploads, tableCapacityBytes);
    assert.deepEqual(first.messages, ["next"]);
    assert.deepEqual(second.messages, ["next"]);
    const extra = transfer(uploads, tableFrameBytes + 1);
    await extra.finished;
    assert.deepEqual(extra.messages, [{ error: "TABLE_QUERY_CAPACITY" }]);

    uploads.clear();
    await Promise.all([first.finished, second.finished]);
    for (const request of [first, second])
        assert.deepEqual(request.messages.at(-1), { error: "WORKSPACE_SCOPE_MISMATCH" });
    const next = transfer(uploads, tableFrameBytes + 1);
    next.send(new Uint8Array(tableFrameBytes));
    next.send(new Uint8Array(1));
    await next.finished;
    assert.deepEqual(next.messages, ["next", "next", { result: tableFrameBytes + 1 }]);
});

test("oversized declarations and truncated frames cannot complete an upload", async () => {
    const uploads = new LocalTableUploads();
    const tooLarge = transfer(uploads, tableCapacityBytes + 1);
    await tooLarge.finished;
    assert.deepEqual(tooLarge.messages, [{ error: "TABLE_QUERY_CAPACITY" }]);
    const partial = transfer(uploads, tableFrameBytes + 1);
    partial.send(new Uint8Array(1));
    await partial.finished;
    assert.deepEqual(partial.messages, ["next", { error: "INVALID_TABLE_ROWS" }]);
});
