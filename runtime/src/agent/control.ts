/**
 * This file provides the Agent's local control channel, querying status or requesting a stop over a Unix socket with a
 * nonce, entirely bypassing platform HTTP.
 */
import { readFile, writeFile, unlink, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { connect } from "node:net";
import { AttemptBroker } from "../execution/broker.ts";
import type { ClaimLoopState } from "./claim-loop.ts";

interface AgentControlStatus extends ClaimLoopState {
    running: boolean;
    pid: number;
}

/**
 * Accepts only known local status fields and their types, keeps the legacy process information, and discards extra
 * private data; an invalid filler value cannot become real maintenance state.
 */
function agentStatus(value: unknown): AgentControlStatus {
    if (!value || typeof value !== "object") throw new Error("INVALID_AGENT_RESPONSE");
    const { running, pid, pausedReason, scratchCleanupPending } = value as Partial<AgentControlStatus>;
    if (
        typeof running !== "boolean" ||
        typeof pid !== "number" ||
        !Number.isSafeInteger(pid) ||
        pid < 1 ||
        (pausedReason !== undefined &&
            pausedReason !== "RUNTIME_STORAGE_LOW" &&
            pausedReason !== "RUNTIME_STORAGE_UNAVAILABLE") ||
        (scratchCleanupPending !== undefined && typeof scratchCleanupPending !== "boolean")
    ) {
        throw new Error("INVALID_AGENT_RESPONSE");
    }
    return {
        running,
        pid,
        ...(pausedReason === undefined ? {} : { pausedReason }),
        ...(scratchCleanupPending === undefined ? {} : { scratchCleanupPending }),
    };
}

/**
 * The public function serveAgentControl opens a local control socket with a nonce under the configuration root, so a
 * same-machine CLI can query status or request a shutdown. It clears a stale socket before writing agent-control.json;
 * the returned close callback tears down the broker and deletes the control descriptor file.
 */
export async function serveAgentControl(
    root: string,
    stop: () => void,
    state: () => Readonly<ClaimLoopState> = () => ({}),
) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const broker = new AttemptBroker(join(root, "agent.sock"), async (message) => {
        if (message.type === "stop") stop();
        else if (message.type !== "status") throw new Error("INVALID_OPERATION");
        const { pausedReason, scratchCleanupPending } = state();
        return { running: true, pid: process.pid, pausedReason, scratchCleanupPending };
    });
    // The caller holds the configuration directory's running-instance lock before cleaning up a leftover control
    // socket, avoiding removal of another running broker's control entry.
    await unlink(broker.path).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
    });
    await broker.open();
    await writeFile(join(root, "agent-control.json"), JSON.stringify({ socket: broker.path, nonce: broker.nonce }), {
        mode: 0o600,
        flush: true,
    });
    return async () => {
        await broker.close();
        await unlink(join(root, "agent-control.json"));
    };
}
/**
 * The public function agentControl connects to the socket described by the local agent-control.json, sends stop/status,
 * and validates the nonce and the timeout. A connection failure, timeout, or non-ok reply is always mapped to
 * AGENT_UNAVAILABLE, avoiding leakage of internal error details to the caller.
 */
export async function agentControl(root: string, type: "stop" | "status") {
    const config = JSON.parse(await readFile(join(root, "agent-control.json"), "utf8")) as {
        socket: string;
        nonce: string;
    };
    return new Promise<AgentControlStatus>((resolve, reject) => {
        const socket = connect(config.socket);
        const chunks: Buffer[] = [];
        let bytes = 0;
        socket.on("connect", () => socket.write(JSON.stringify({ type, nonce: config.nonce }) + "\n"));
        socket.on("error", () => reject(new Error("AGENT_UNAVAILABLE")));
        socket.on("end", () => reject(new Error("AGENT_UNAVAILABLE")));
        socket.setTimeout(5000, () => {
            socket.destroy();
            reject(new Error("AGENT_UNAVAILABLE"));
        });
        socket.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 65536) {
                socket.destroy();
                reject(new Error("INVALID_AGENT_RESPONSE"));
                return;
            }
            chunks.push(chunk);
            if (!chunk.includes(10)) return;
            socket.destroy();
            try {
                const reply: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
                if (!reply || typeof reply !== "object" || !("ok" in reply)) throw new Error("INVALID_AGENT_RESPONSE");
                if (reply.ok !== true) throw new Error("AGENT_UNAVAILABLE");
                resolve(agentStatus("value" in reply ? reply.value : undefined));
            } catch (error) {
                reject(
                    new Error(
                        error instanceof Error && error.message === "AGENT_UNAVAILABLE"
                            ? "AGENT_UNAVAILABLE"
                            : "INVALID_AGENT_RESPONSE",
                    ),
                );
            }
        });
    });
}
