/**
 * The raw pipe test client completes requests under a one-line JSON contract, strictly limits bytes, and validates
 * UTF8 and the expected structure before immediately closing its own connection; transport EOF or EPIPE cannot
 * substitute for a complete response, and diagnostics record only events and byte counts without emitting frame
 * content.
 */
import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import { connect } from "node:net";

/**
 * The test helper sends one frame and returns a response asserted against the complete expected value, and the
 * five-second socket idle limit follows the target test's original value; every failure destroys the client and waits
 * for close, and only a verified complete frame may complete the request before the server forces disconnection.
 */
export async function expectedPipeResponse(
    path: string,
    request: string,
    expected: unknown,
    record: (event: Record<string, string | number | boolean>) => void = () => {},
): Promise<unknown> {
    const socket = connect(path);
    let totalBytes = 0,
        complete = false,
        settled = false;
    const chunks: Buffer[] = [];
    const closed = new Promise<void>((resolve) =>
        socket.once("close", (hadError) => {
            record({ event: "close", hadError });
            resolve();
        }),
    );
    try {
        return await new Promise<unknown>((resolve, reject) => {
            const fail = (error: unknown) => {
                if (settled) return;
                settled = true;
                socket.destroy();
                reject(error);
            };
            socket.on("connect", () => {
                record({ event: "connect" });
                record({ event: "write.submitted", bytes: Buffer.byteLength(request) });
                socket.end(request, () => record({ event: "write.completed" }));
            });
            socket.on("data", (chunk: Buffer) => {
                if (settled) return;
                totalBytes += chunk.length;
                if (totalBytes > 65536) {
                    record({ event: "limit", totalBytes });
                    fail(new Error("TEST_PIPE_RESPONSE_LIMIT"));
                    return;
                }
                chunks.push(chunk);
                const frame = Buffer.concat(chunks, totalBytes);
                complete = frame.includes(10);
                record({
                    event: "data",
                    bytes: chunk.length,
                    totalBytes,
                    newlineComplete: complete,
                });
                if (!complete) return;
                try {
                    if (frame.indexOf(10) !== frame.length - 1) throw new Error("TEST_PIPE_EXTRA_FRAME_DATA");
                    const text = new TextDecoder("utf-8", { fatal: true }).decode(frame);
                    const value: unknown = JSON.parse(text);
                    assert.deepEqual(value, expected);
                    settled = true;
                    record({ event: "frame.validated", totalBytes });
                    socket.destroy();
                    resolve(value);
                } catch (error) {
                    fail(error);
                }
            });
            socket.on("end", () => {
                record({ event: "end", totalBytes, newlineComplete: complete });
                fail(new Error("TEST_PIPE_INCOMPLETE_RESPONSE"));
            });
            socket.on("error", (error: NodeJS.ErrnoException) => {
                record({
                    event: "error",
                    code: /^[A-Z0-9_]+$/.test(error.code ?? "") ? requirePresent(error.code) : "UNKNOWN_ERROR",
                    totalBytes,
                    newlineComplete: complete,
                });
                fail(error);
            });
            socket.on("close", () => fail(new Error("TEST_PIPE_INCOMPLETE_RESPONSE")));
            socket.setTimeout(5000, () => fail(new Error("TEST_PIPE_TIMEOUT")));
        });
    } finally {
        socket.destroy();
        await closed;
    }
}
