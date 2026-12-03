/**
 * This file is the trusted worker-process injection module that the supervisor copies into the Attempt work directory;
 * it creates the execution context and is never selected by the DSL (provider).
 */
import { join } from "node:path";
// The worker loads the fixed module copied by the supervisor, which reads the invocation configuration and execution
// snapshot written with the task, then builds this execution's context.
import { readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { canonicalBytes, validateSchema } from "@veriq/contracts";
import { connect } from "node:net";
import { createHttpLifecycle } from "@veriq/runner-sdk";
const settings = JSON.parse(await readFile(new URL("./invocation.json", import.meta.url), "utf8"));
/**
 * The public function contact handshakes with the Attempt's private proxy and continues executing cases only after
 * confirming the worker control channel is available (contact).
 */
export async function contact(message, signal) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const socket = connect(settings.socket);
        const abort = () => {
            socket.destroy();
            reject(new Error("CANCELLED"));
        };
        signal?.addEventListener("abort", abort, { once: true });
        socket.once("close", () => signal?.removeEventListener("abort", abort));
        const chunks = [];
        let bytes = 0,
            complete = false;
        socket.on("connect", () => socket.write(JSON.stringify({ ...message, nonce: settings.nonce }) + "\n"));
        socket.on("error", () => reject(new Error("ATTEMPT_IPC_FAILED")));
        socket.setTimeout(15000, () => {
            socket.destroy();
            reject(new Error("ATTEMPT_IPC_TIMEOUT"));
        });
        socket.on("data", (chunk) => {
            bytes += chunk.length;
            if (bytes > 65536) {
                socket.destroy();
                reject(new Error("IPC_RESPONSE_LIMIT"));
                return;
            }
            chunks.push(chunk);
            if (!chunk.includes(10)) return;
            complete = true;
            socket.end();
            try {
                const frame = Buffer.concat(chunks);
                if (frame.indexOf(10) !== frame.length - 1) throw new Error("INVALID_IPC_FRAME");
                const reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame));
                reply.ok ? resolve(reply.value) : reject(new Error("ATTEMPT_IPC_FAILED"));
            } catch {
                reject(new Error("INVALID_IPC_FRAME"));
            }
        });
        socket.on("end", () => {
            if (!complete) reject(new Error("ATTEMPT_IPC_CLOSED"));
        });
    });
}
/**
 * The raw bytes are fully assembled and digest-verified before decoding; a segment may split a multibyte character, and
 * an empty segment, changed order, or length deviation is rejected.
 */
export async function readStaticDataset(selection, expected, send = contact, budget = { remaining: 16 * 1024 * 1024 }) {
    return readFrames(selection, expected, send, budget);
}
async function readFrames(selection, expected, send, budget, liveId) {
    let offset = 0,
        size,
        id;
    const parts = [];
    do {
        const type = liveId ? "httpDataset" : "dataset";
        const frame = await send(offset ? { type, id, offset } : { type, selection, ...(liveId && { id: liveId }) });
        if (liveId && frame.errorCode)
            throw new Error(
                !validateSchema("ProtectedExecutionErrorCode", frame.errorCode).length
                    ? frame.errorCode
                    : "DATASET_READ_ERROR",
            );
        if (!offset && liveId) {
            if (frame.id !== liveId || validateSchema("Sha256", frame.sha256).length)
                throw new Error("INVALID_DATASET_CHUNK");
            expected = frame.sha256;
        }
        if (!offset) ({ size, id } = frame);
        if (
            !Number.isSafeInteger(size) ||
            size < 1 ||
            size > 16 * 1024 * 1024 ||
            typeof id !== "string" ||
            frame.id !== id ||
            frame.size !== size ||
            frame.offset !== offset ||
            typeof frame.part !== "string" ||
            frame.part.length > 43692
        )
            throw new Error("INVALID_DATASET_CHUNK");
        if (!offset) {
            if (size > budget.remaining) throw new Error("DATASET_TRANSFER_LIMIT");
            budget.remaining -= size;
        }
        const bytes = Buffer.from(frame.part, "base64");
        if (bytes.length !== Math.min(32768, size - offset) || bytes.toString("base64") !== frame.part)
            throw new Error("INVALID_DATASET_CHUNK");
        parts.push(bytes);
        offset += bytes.length;
    } while (offset < size);
    const raw = Buffer.concat(parts, size);
    if (createHash("sha256").update(raw).digest("hex") !== expected) throw new Error("DATASET_HASH_MISMATCH");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
}
/**
 * The compiler needs the complete frozen closure to re-check source digests, while the execution case needs only
 * versions declared by aliases; both restore the data body only in memory.
 */
export async function hydrateSource(projected, aliases) {
    const { originalSha256, ...rest } = projected;
    const assets = [];
    const budget = { remaining: 16 * 1024 * 1024 };
    for (const item of projected.assets) {
        if (item.kind !== "DATASET") assets.push(item);
        else if (!aliases || aliases.includes(item.versionId)) {
            const { schema, contentSha256, ...identity } = item;
            const document = await readStaticDataset(
                { selection: "DATASET", versionId: item.versionId },
                contentSha256,
                contact,
                budget,
            );
            assets.push({ ...identity, document });
        }
    }
    const source = { ...rest, schemaVersion: "1.0", assets };
    if (!aliases && createHash("sha256").update(canonicalBytes(source)).digest("hex") !== originalSha256)
        throw new Error("DATASET_HASH_MISMATCH");
    return source;
}
/**
 * The row projection's version and digest constrain the restore process together, and a case without matrix data need
 * not request row content, keeping the original execution context validation.
 */
export async function hydrateExecution(projected) {
    if (projected.schemaVersion !== "2.0") return projected;
    const { selectedRow, ...rest } = projected;
    if (!selectedRow) return { ...rest, schemaVersion: "1.0" };
    if (selectedRow.versionId !== rest.datasetVersionId) throw new Error("ROW_VERSION_MISMATCH");
    const dataRow = await readStaticDataset(
        { selection: "ROW", versionId: selectedRow.versionId, rowKey: selectedRow.rowKey },
        selectedRow.rowSha256,
    );
    if (dataRow.key !== selectedRow.rowKey) throw new Error("ROW_KEY_MISMATCH");
    return { ...rest, schemaVersion: "1.0", dataRow };
}
/**
 * The trusted worker hands only the rebuilt context to this case, and device credentials and remote requests are both
 * handled by the private proxy and constrained by the lease.
 */
export async function createExecutionContext() {
    const controller = new AbortController();
    const cleanupAuthority = new AbortController();
    const timer = setInterval(
        () =>
            contact({ type: "status" })
                .then((value) => {
                    if (value.cleanupAllowed === false) cleanupAuthority.abort();
                    if (value.cancelled) controller.abort();
                })
                .catch(() => {
                    cleanupAuthority.abort();
                    controller.abort();
                }),
        100,
    );
    timer.unref();
    const secrets = new Map();
    const execution = await hydrateExecution(
        JSON.parse(await readFile(new URL("./execution.json", import.meta.url), "utf8")),
    );
    return {
        execution,
        hydrateSource,
        readHttpDataset: async (versionId, parameters, signal) => {
            signal.throwIfAborted();
            const id = randomUUID();
            const cancel = () => {
                void contact({ type: "httpDataset", id, cancel: true }).catch(() => {});
            };
            signal.addEventListener("abort", cancel, { once: true });
            try {
                const response = await readFrames(
                    { versionId, parameters },
                    undefined,
                    (message) => contact(message, signal),
                    { remaining: 3 * 1024 * 1024 },
                    id,
                );
                signal.throwIfAborted();
                if (validateSchema("HttpDatasetResponse", response).length) throw new Error("DATASET_RESPONSE_INVALID");
                return response;
            } catch (error) {
                if (!signal.aborted) cancel();
                throw error;
            } finally {
                signal.removeEventListener("abort", cancel);
            }
        },
        datasetProtected: settings.datasetProtected === true,
        finalizeExecution: async (context) => {
            try {
                // After a trusted cancellation, optional screenshots are no longer started, but the context must be
                // closed
                // whether or not the screenshot runs, so physical completion and retry observation can settle.
                const page = context.pages()[0];
                if (!settings.datasetProtected && !controller.signal.aborted && page && !page.isClosed())
                    await page.screenshot({
                        path: join(settings.tmp, "screenshot.png"),
                        timeout: 5000,
                    });
            } finally {
                await context.close();
            }
        },
        signal: controller.signal,
        cleanupSignal: cleanupAuthority.signal,
        lifecycle: createHttpLifecycle(),
        credentials: {
            resolve: (reference) => {
                const key = JSON.stringify(reference);
                if (!secrets.has(key)) secrets.set(key, contact({ type: "credential", reference }));
                return secrets.get(key);
            },
        },
        ...(!settings.datasetProtected && {
            downloads: { directory: settings.downloads, maxBytes: settings.downloadLimit },
        }),
        redact: (value) => value,
        onEvent: async (event) => {
            if (event.type === "CASE_FINISHED") clearInterval(timer);
            await contact({
                type: "event",
                event:
                    event.type === "CASE_FINISHED"
                        ? { type: event.type, result: { ...event.result, steps: [] } }
                        : event,
            });
        },
        restrictedEvidence: (evidence) => contact({ type: "restricted", evidence }),
    };
}
