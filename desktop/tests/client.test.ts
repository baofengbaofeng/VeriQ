import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:net";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { DesktopAgentClient } from "../src/agent/client.ts";
import { updatePrivate } from "@veriq/runtime/private-files";

/**
 * The Agent may exit before a command completes or actively refuse the connection, and the host must turn a real
 * socket close into an explicit failure; this test ends an unresponsive connection with a local endpoint so page
 * status calls do not hang forever and a long timeout does not hide the disconnect.
 */
test("agent client rejects a connection closed without response", async (t) => {
    const root = await realpath(await mkdtemp("/tmp/veriq-t19-client-"));
    const path = join(root, "desktop-agent.sock");
    const server = createServer((socket) => socket.once("data", () => socket.destroy()));
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
        await updatePrivate(root, "desktop-agent.json", () => ({
            socket: path,
            nonce: "1".repeat(64),
        }));
        // The first native module load and config write are fixture preparation; keep the disconnected request's own
        // fifteen-hundred-millisecond budget so concurrent compile time does not consume it.
        await t.test("closed socket rejects within the request budget", { timeout: 1500 }, async () => {
            await assert.rejects(new DesktopAgentClient(root).call({ operation: "status" }), /AGENT_CONNECTION_CLOSED/);
        });
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
    }
});

test("the source workbench reports installed-only operations before reading a runtime profile", async () => {
    const client = new DesktopAgentClient("/unused-source-workbench-profile", false);
    await assert.rejects(client.call({ operation: "status" }), /INSTALLED_RUNTIME_REQUIRED/);
});
