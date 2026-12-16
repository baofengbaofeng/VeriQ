import { connect } from "node:net";
import { join } from "node:path";
import { readPrivate } from "@veriq/runtime/private-files";

/**
 * Every request between the desktop and the Agent uses an independent short connection; connection establishment,
 * authentication envelope, response limit, and disconnection failure must converge in the same Promise, otherwise the
 * main window might wait forever for an exited process and fail to show the real state. root is the private profile
 * directory selected by the main process, not a renderer
 * parameter. desktop-agent.json is written by the lock-holding Agent and contains the random nonce of this Agent
 * instance. The socket in the descriptor must still match the profile's fixed file name, and configuration cannot
 * select an arbitrary endpoint. The nonce check accepts only a sixty-four-character hexadecimal string,
 * and an invalid descriptor does not trigger automatic process restart. Each call re-reads the descriptor, so the new
 * nonce after an Agent restart is not overwritten by a cached old connection. The client
 * does not share a socket, avoiding a long download blocking an independent status query. Requests are counted in
 * UTF-8 bytes, so a Chinese payload cannot use
 * JavaScript character length to bypass the transfer limit. The request body must not exceed the broker's sixty-four
 * KiB single-line boundary. The response is at most thirty-two MiB, covering bounded reports and signed
 * resource descriptions without becoming an unbounded file channel. An empty close by the server is not a successful
 * response and must become the explicit
 * AGENT_CONNECTION_CLOSED. completed also prevents the end and close events from deciding the request result twice.
 * The connection is destroyed immediately after a complete newline frame, without retaining state that later data
 * could contaminate. The outer ok belongs to the nonce
 * broker, and the inner ok belongs to desktop business dispatch; only when both succeed is a value returned.
 * Sixty-five seconds is the control request wait budget, slightly larger than the desktop broker's sixty-second
 * budget. A timeout does not mean the Agent cancelled the operation, and the caller must query the actual persistent
 * state. The client does not automatically resend commands with side effects,
 * avoiding duplicate downloads or execution creation after a lost receipt. Connection errors return only stable error
 * codes, avoiding private paths or OS error details reaching the page. This does not implement a
 * TCP control port and does not forward browser Cookies or device tokens.
 */
export class DesktopAgentClient {
    /**
     * The client stores only the private profile root already selected by the main process, and the actual socket and
     * nonce are re-read on every call; reopening the GUI can connect to the original Agent, while the renderer never
     * receives an authentication descriptor it can reuse on its own.
     */
    constructor(
        readonly root: string,
        private readonly available = true,
    ) {}

    /**
     * Each call establishes a separate bounded connection and reads one complete response; on timeout, error, or
     * unknown format the connection is destroyed immediately. No TCP port is opened for listening, and callers cannot
     * pass a socket path or authentication nonce.
     */
    async call(input: unknown): Promise<unknown> {
        if (!this.available) throw new Error("INSTALLED_RUNTIME_REQUIRED");
        const descriptor = await readPrivate<{ socket: string; nonce: string }>(this.root, "desktop-agent.json");
        if (descriptor.socket !== join(this.root, "desktop-agent.sock") || !/^[0-9a-f]{64}$/.test(descriptor.nonce))
            throw new Error("AGENT_DESCRIPTOR_INVALID");
        const outgoing = JSON.stringify({
            type: "desktop",
            nonce: descriptor.nonce,
            command: input,
        });
        if (Buffer.byteLength(outgoing) > 65535) throw new Error("IPC_PAYLOAD_LIMIT");
        return new Promise((resolve, reject) => {
            const socket = connect(descriptor.socket);
            const chunks: Buffer[] = [];
            let bytes = 0;
            let completed = false;
            const fail = (error: Error) => {
                completed = true;
                socket.destroy();
                reject(error);
            };
            socket.on("end", () => {
                if (!completed) fail(new Error("AGENT_CONNECTION_CLOSED"));
            });
            socket.on("close", () => {
                if (!completed) fail(new Error("AGENT_CONNECTION_CLOSED"));
            });
            socket.on("error", () => fail(new Error("AGENT_UNAVAILABLE")));
            socket.setTimeout(65000, () => fail(new Error("AGENT_REQUEST_TIMEOUT")));
            socket.on("connect", () => socket.write(outgoing + "\n"));
            /**
             * Socket chunks do not align to Unicode character boundaries, so raw bytes are accumulated to the newline
             * frame first and then strictly decoded at once; the budget is also checked in raw bytes, and invalid UTF-8
             * fails directly instead of writing replacement characters into business data.
             */
            socket.on("data", (chunk) => {
                if (completed) return;
                bytes += chunk.length;
                if (bytes > 32 * 1024 * 1024) return fail(new Error("AGENT_RESPONSE_LIMIT"));
                chunks.push(chunk);
                if (!chunk.includes(10)) return;
                completed = true;
                socket.destroy();
                try {
                    const incoming = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
                    const envelope = JSON.parse(incoming);
                    if (!envelope.ok || !envelope.value?.ok)
                        throw new Error(envelope.value?.error ?? "AGENT_REQUEST_FAILED");
                    resolve(envelope.value.value);
                } catch (error) {
                    reject(error);
                }
            });
        });
    }
}
