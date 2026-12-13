/**
 * This file implements the Attempt private Unix socket broker: it authorizes control messages only with a one-time
 * nonce
 * and never forwards any device credential to the worker process.
 */

import { requirePresent } from "@veriq/contracts/required";
import { createServer, type Server, type Socket } from "node:net";
import { chmod, unlink, mkdtemp, lstat, rmdir } from "node:fs/promises";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { resolve, dirname } from "node:path";
import { darwinNative, type DarwinPrivateDirectory } from "../native/darwin.ts";
import { windowsNative } from "../native/windows.ts";
import { validateSchema, type HttpDatasetSelection } from "@veriq/contracts";
/**
 * A Mac business call explicitly requests an exclusive directory under the system's fixed short temporary root, and the
 * B anchor and random owner marker jointly constrain close cleanup; only its own marker and empty directory with the
 * same
 * inode are deleted, and an unknown member, path replacement, or unclosed socket keeps the original scene, without
 * silently normalizing any user configuration path.
 */
export async function createDarwinBrokerDirectory(): Promise<{
    path: string;
    close(): Promise<void>;
}> {
    if (process.platform !== "darwin") throw new Error("DARWIN_NATIVE_PLATFORM_REQUIRED");
    const path = await mkdtemp("/private/tmp/veriq-broker-");
    const directory = darwinNative().openPrivateDirectory(path, false);
    let identity: Awaited<ReturnType<typeof lstat>>;
    const marker = randomBytes(32);
    try {
        identity = await lstat(path);
        directory.replace(".owner", `.${randomUUID()}.tmp`, marker, 64);
    } catch (error) {
        directory.close();
        throw error;
    }
    let closed = false;
    return {
        path,
        async close() {
            if (closed) return;
            closed = true;
            try {
                const current = await lstat(path);
                if (
                    current.dev !== identity.dev ||
                    current.ino !== identity.ino ||
                    !current.isDirectory() ||
                    current.isSymbolicLink()
                )
                    throw new Error("IPC_DIRECTORY_CHANGED");
                const entries = directory.entries(2);
                if (
                    entries.overflow ||
                    entries.names.length !== 1 ||
                    entries.names[0] !== ".owner" ||
                    !directory.read(".owner", 64).equals(marker)
                )
                    throw new Error("IPC_DIRECTORY_CHANGED");
                directory.remove(".owner", 64);
                await rmdir(path);
            } finally {
                directory.close();
            }
        },
    };
}
/**
 * The public class AttemptBroker listens on the Attempt private Unix socket and authorizes single-line JSON control
 * messages with a one-time nonce. It destroys the connection when over the limit or mismatched and does not forward
 * device credentials.
 */
export class AttemptBroker {
    readonly nonce = randomBytes(32).toString("hex");
    private server: Server | undefined;
    private closed = false;
    private sockets = new Set<Socket>();
    private nativeServer: { close(): void } | undefined;
    readonly path: string;
    private parent: DarwinPrivateDirectory | undefined;
    private socketIdentity: { dev: number; ino: number } | undefined;
    constructor(
        path: string,
        private receive: (message: Record<string, unknown>) => Promise<unknown>,
        private readonly socketTimeoutMs = 15000,
    ) {
        if (process.platform === "darwin" && (path.includes("\0") || Buffer.byteLength(path, "utf8") >= 104))
            throw new Error("IPC_PATH_INVALID");
        this.path =
            process.platform === "win32"
                ? "\\\\.\\pipe\\veriq-" +
                  createHash("sha256")
                      .update(windowsNative().sid + "\0" + resolve(path).toLowerCase())
                      .digest("hex")
                : path;
        if (!Number.isSafeInteger(socketTimeoutMs) || socketTimeoutMs < 1 || socketTimeoutMs > 60000)
            throw new Error("IPC_TIMEOUT_INVALID");
    }
    private response(value: unknown): string {
        const frame = JSON.stringify({ ok: true, value }) + "\n";
        if (Buffer.byteLength(frame) > 65536) throw new Error("IPC_RESPONSE_LIMIT");
        return frame;
    }
    /**
     * The public method open creates the Attempt private socket and starts listening: it tightens file permissions to
     * 0600 and accepts only single-line control messages ending with a newline.
     */
    async open() {
        if (this.closed) throw new Error("IPC_BROKER_CLOSED");
        /**
         * On Windows the native adapter creates a protected first-instance pipe that forbids remote connections, while
         * TypeScript still handles the one-time nonce and bounded business dispatch; a native transport failure does
         * not
         * fall back to TCP or a public default ACL, and does not rewrite the Linux socket path.
         */
        if (process.platform === "win32") {
            this.nativeServer = new (windowsNative().PrivatePipeServer)(this.path, (frame, reply) => {
                void (async () => {
                    let response: string;
                    try {
                        const message = JSON.parse(frame) as Record<string, unknown>;
                        if (message.nonce !== this.nonce) throw new Error("IPC_UNAUTHORIZED");
                        response = this.response(await this.receive(message));
                    } catch {
                        response = JSON.stringify({ ok: false, error: "ATTEMPT_IPC_FAILED" }) + "\n";
                    }
                    try {
                        reply(response);
                    } catch {
                        /*
                         * When the native side has closed or the response exceeds the fixed byte budget, the current
                         * request must end; an unhandled exception must not be thrown outside the asynchronous
                         * callback,
                         * nor may the same business command be sent again to a different listener instance after
                         * reconnecting.
                         */
                    }
                })();
            });
            return;
        }
        if (process.platform === "darwin") this.parent = darwinNative().openPrivateDirectory(dirname(this.path), false);
        this.server = createServer((socket) => {
            this.sockets.add(socket);
            socket.on("close", () => this.sockets.delete(socket));
            socket.on("error", () => {});
            let bytes = 0;
            const chunks: Buffer[] = [];
            let handled = false;
            /**
             * The complete byte frame of a single-line request is the UTF-8 decoding boundary, since an arbitrary
             * socket
             * chunk may split a CJK or four-byte character; keep the existing sixty-four-KiB raw limit and reject
             * invalid
             * encoding or incomplete JSON before authentication and the business callback.
             */
            socket.on("data", (chunk: Buffer) => {
                if (handled) return;
                bytes += chunk.length;
                if (bytes > 65536) {
                    socket.destroy();
                    return;
                }
                chunks.push(chunk);
                if (!chunk.includes(10)) return;
                handled = true;
                void (async () => {
                    try {
                        const frame = Buffer.concat(chunks, bytes);
                        const text = new TextDecoder("utf-8", { fatal: true }).decode(
                            frame.subarray(0, frame.indexOf(10)),
                        );
                        const message = JSON.parse(text) as Record<string, unknown>;
                        if (message.nonce !== this.nonce) throw new Error("IPC_UNAUTHORIZED");
                        const value = await this.receive(message);
                        socket.end(this.response(value));
                    } catch {
                        socket.end(JSON.stringify({ ok: false, error: "ATTEMPT_IPC_FAILED" }) + "\n");
                    }
                })();
            });
            socket.setTimeout(this.socketTimeoutMs, () => socket.destroy());
        });
        await new Promise<void>((resolve, reject) => {
            requirePresent(this.server).once("error", reject);
            requirePresent(this.server).listen(this.path, resolve);
        });
        await chmod(this.path, 0o600);
        if (this.parent) {
            const socket = await lstat(this.path);
            if (
                !socket.isSocket() ||
                (socket.mode & 0o777) !== 0o600 ||
                socket.uid !== requirePresent(process.getuid)()
            )
                throw new Error("IPC_SOCKET_UNSAFE");
            this.socketIdentity = { dev: socket.dev, ino: socket.ino };
        }
    }
    /**
     * The public method close destroys active connections on the AttemptBroker, closes the listening endpoint, and
     * deletes the socket file; a non-existent path error is kept silent.
     */
    async close() {
        if (this.closed) return;
        this.closed = true;
        if (process.platform === "win32") {
            this.nativeServer?.close();
            this.nativeServer = undefined;
            return;
        }
        for (const socket of this.sockets) socket.destroy();
        if (this.server) await new Promise<void>((resolve) => requirePresent(this.server).close(() => resolve()));
        if (this.parent) {
            try {
                const current = await lstat(this.path).catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== "ENOENT") throw error;
                });
                if (current) {
                    if (
                        !this.socketIdentity ||
                        !current.isSocket() ||
                        current.dev !== this.socketIdentity.dev ||
                        current.ino !== this.socketIdentity.ino
                    )
                        throw new Error("IPC_SOCKET_CHANGED");
                    await unlink(this.path);
                }
            } finally {
                this.parent.close();
                this.parent = undefined;
            }
            return;
        }
        await unlink(this.path).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== "ENOENT") throw e;
        });
    }
}

/**
 * Each Attempt has its own bounded chunk table, and a read holds only its own cancellation handle; expiry, lease loss,
 * or consumer termination discards unsent bytes.
 */
export class HttpDatasetTransfers {
    private readonly live = new Map<
        string,
        { controller: AbortController; timer: NodeJS.Timeout; next: number; bytes?: Uint8Array; digest?: string }
    >();
    constructor(
        private readonly fetch: (selection: HttpDatasetSelection, signal: AbortSignal) => Promise<Uint8Array>,
        private readonly signal: AbortSignal,
    ) {
        signal.addEventListener("abort", () => this.close(), { once: true });
    }
    private drop(id: string) {
        const transfer = this.live.get(id);
        if (!transfer) return;
        clearTimeout(transfer.timer);
        transfer.controller.abort();
        this.live.delete(id);
    }
    /**
     * After the worker reports cancellation or the supervisor completes this Attempt, all responses are reclaimed
     * immediately without waiting for a later continuation read or the next polling cleanup.
     */
    close() {
        for (const id of this.live.keys()) this.drop(id);
    }
    /**
     * The first frame carries the closed read body, and afterward only the same identifier and exact offset are
     * accepted;
     * an upstream error keeps only the protocol-allowed classification, and the raw body never enters IPC.
     */
    async receive(message: Record<string, unknown>) {
        const id = message.id;
        if (typeof id !== "string" || validateSchema("Id", id).length) throw new Error("INVALID_DATASET_TRANSFER");
        if (message.cancel === true) {
            this.drop(id);
            return {};
        }
        this.signal.throwIfAborted();
        let transfer = this.live.get(id);
        if (message.selection !== undefined) {
            if (transfer || this.live.size >= 4 || validateSchema("HttpDatasetSelection", message.selection).length)
                throw new Error("INVALID_DATASET_TRANSFER");
            const state = { controller: new AbortController(), timer: setTimeout(() => this.drop(id), 15000), next: 0 };
            state.timer.unref();
            this.live.set(id, state);
            transfer = state;
            try {
                const bytes = await this.fetch(message.selection as HttpDatasetSelection, state.controller.signal);
                state.controller.signal.throwIfAborted();
                if (!bytes.length || bytes.length > 3 * 1024 * 1024) throw new Error("DATASET_TRANSFER_LIMIT");
                transfer.bytes = bytes;
                transfer.digest = createHash("sha256").update(bytes).digest("hex");
            } catch (error) {
                this.drop(id);
                return {
                    errorCode:
                        error instanceof Error && !validateSchema("ProtectedExecutionErrorCode", error.message).length
                            ? error.message
                            : "DATASET_READ_ERROR",
                };
            }
        } else if (!transfer || message.offset !== transfer.next) throw new Error("INVALID_DATASET_TRANSFER");
        const bytes = transfer.bytes;
        if (!bytes) throw new Error("INVALID_DATASET_TRANSFER");
        const offset = transfer.next;
        transfer.next = Math.min(offset + 32768, bytes.length);
        const frame = {
            id,
            offset,
            size: bytes.length,
            sha256: transfer.digest,
            part: Buffer.from(bytes.subarray(offset, transfer.next)).toString("base64"),
        };
        if (transfer.next === bytes.length) this.drop(id);
        return frame;
    }
}
