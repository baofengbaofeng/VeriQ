import { parentPort } from "node:worker_threads";
import { LocalTables } from "./local-tables";
import type { LocalTableReply, LocalTableRequest } from "./local-table-client";

/**
 * The worker receives only bounded table operations from the host and verifies the holder and revision on its own
 * thread; idle tables are reclaimed at the original deadline, and payloads are never written to disk.
 */
const port = parentPort;
if (!port) throw new Error("TABLE_QUERY_WORKER_PORT_REQUIRED");
const tables = new LocalTables();
setInterval(() => tables.sweep(), 60_000).unref();
port.on("message", ({ id, owner, input }: LocalTableRequest) => {
    let reply: LocalTableReply;
    try {
        reply = { id, data: tables.dispatch(owner, input) };
    } catch (error) {
        reply = {
            id,
            error:
                error instanceof Error && /^[A-Z][A-Z0-9_]{2,79}$/.test(error.message)
                    ? error.message
                    : "TABLE_QUERY_WORKER_FAILED",
        };
    }
    port.postMessage(reply);
});
