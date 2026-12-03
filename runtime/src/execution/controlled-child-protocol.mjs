import { fstatSync } from "node:fs";

/**
 * VeriQ's CLI journal stores only the structural facts of controlled objects, and this module constrains activation
 * identity, private regular descriptors, and the final sealed state together, preventing the parent and child from
 * using
 * different success criteria for the same byte stream.
 */
export const LIMITS = Object.freeze({
    frameBytes: 4096,
    fileBytes: 1024 * 1024,
    records: 8192,
    objects: 1024,
});
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const noncePattern = /^[0-9a-f]{64}$/;
const identityKeys = ["version", "attemptId", "ownerGeneration", "commandSlot", "nonce"];
const positive = (value) => Number.isSafeInteger(value) && value > 0;

/**
 * All rejections expose only a fixed English error code without raw lines, paths, or environment values, so the calling
 * layer can conservatively handle failures and will not copy secrets other than identity from malicious input into
 * journals or reports.
 */
function reject() {
    throw new Error("CONTROLLED_CHILD_PROTOCOL_INVALID");
}

/**
 * The exact field set rejects unknown fields as well as arrays and null values, while key order is still chosen by the
 * producer; byte ambiguity from duplicate fields is independently rejected by the subsequent stringify round-trip check
 * rather than relying on JSON.parse.
 */
function exact(value, keys) {
    if (!value || Array.isArray(value) || typeof value !== "object") reject();
    const actual = Object.keys(value);
    if (actual.length !== keys.length || actual.some((key) => !keys.includes(key))) reject();
}

/**
 * Identity accepts only an explicit lowercase UUID, a positive security generation, and the hexadecimal representation
 * of
 * thirty-two bytes of randomness; this validation does not claim the nonce's source is trusted, and random generation
 * and
 * the trusted call path are the future parent layer's responsibility.
 */
function identity(value) {
    if (
        value.version !== 1 ||
        !uuid.test(value.attemptId) ||
        typeof value.attemptId !== "string" ||
        !uuid.test(value.commandSlot) ||
        typeof value.commandSlot !== "string" ||
        !positive(value.ownerGeneration) ||
        typeof value.nonce !== "string" ||
        !noncePattern.test(value.nonce)
    )
        reject();
}

/**
 * The parent-side expected binding carries no reusable PID or descriptor number, and validation copies bounded fields
 * into
 * an independent snapshot, so the caller later modifying the input object does not change the Attempt bound by the
 * registered observation.
 */
export function validateBinding(value) {
    exact(value, identityKeys);
    identity(value);
    return Object.fromEntries(identityKeys.map((key) => [key, value[key]]));
}

/**
 * The fd in the activation marker is the child CLI's explicit stdio slot rather than the parent process's original
 * number,
 * and the strict round-trip requirement eliminates duplicate keys and numeric ambiguity, so an invalid activation can
 * only enter a dedicated failure exit and cannot quietly degrade to unobserved execution.
 */
export function parseActivation(raw) {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > LIMITS.frameBytes) reject();
    const marker = JSON.parse(raw);
    exact(marker, [...identityKeys, "fd"]);
    identity(marker);
    if (!Number.isSafeInteger(marker.fd) || marker.fd < 4 || JSON.stringify(marker) !== raw) reject();
    const binding = Object.fromEntries(identityKeys.map((key) => [key, marker[key]]));
    return { binding, fd: marker.fd };
}

/**
 * Descriptor validation targets only the same already-open file object, does not reopen by string or fabricate a
 * Windows
 * ACL; writing or reading is allowed only after the regular file's owner and exact permissions are verifiable, and
 * directory persistence conditions are left to B.
 */
export function inspectJournalFd(fd, requireEmpty = false) {
    if (!Number.isSafeInteger(fd) || fd < 0 || typeof process.getuid !== "function" || process.platform === "win32") {
        throw new Error("CONTROLLED_CHILD_FD_UNSUPPORTED");
    }
    const stat = fstatSync(fd, { bigint: true });
    if (
        !stat.isFile() ||
        stat.uid !== BigInt(process.getuid()) ||
        (stat.mode & 0o7777n) !== 0o600n ||
        stat.size > BigInt(LIMITS.fileBytes) ||
        (requireEmpty && stat.size !== 0n)
    )
        reject();
    return stat;
}

/**
 * The final byte stream can only use strict UTF8 and single-LF framing, with consecutive sequence numbers after the
 * first
 * READY and a unique SEAL at the end; a temporary EOF on a regular file is not an end fact, and this pure validator
 * itself
 * grants no lifecycle success externally.
 */
export function validateJournal(bytes, expectedBinding) {
    const binding = validateBinding(expectedBinding);
    if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > LIMITS.fileBytes || bytes.at(-1) !== 10)
        reject();
    const objects = [];
    const states = new Map();
    let offset = 0;
    let sequence = 0;
    let sealed = false;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    for (let end = 0; end < bytes.length; end++) {
        if (bytes[end] !== 10) continue;
        if (end === offset || end - offset + 1 > LIMITS.frameBytes || sequence >= LIMITS.records || sealed) reject();
        const line = decoder.decode(bytes.subarray(offset, end));
        const frame = JSON.parse(line);
        if (JSON.stringify(frame) !== line || frame.version !== 1 || frame.seq !== sequence) reject();
        offset = end + 1;
        sequence++;
        if (sequence === 1) {
            exact(frame, [...identityKeys, "seq", "type"]);
            if (frame.type !== "OBSERVER_READY" || identityKeys.some((key) => frame[key] !== binding[key])) reject();
            continue;
        }
        if (frame.type === "SEAL") {
            exact(frame, ["version", "seq", "type"]);
            if ([...states.values()].some((state) => state !== "EXITED")) reject();
            sealed = true;
            continue;
        }
        if (!positive(frame.slot)) reject();
        if (frame.type === "INTENT") {
            exact(frame, ["version", "seq", "type", "slot"]);
            if (frame.slot !== objects.length + 1 || objects.length >= LIMITS.objects) reject();
            objects.push({ slot: frame.slot });
        } else if (frame.type === "SPAWNED") {
            exact(frame, ["version", "seq", "type", "slot", "pid"]);
            if (states.get(frame.slot) !== "INTENT" || !positive(frame.pid)) reject();
            objects[frame.slot - 1].pid = frame.pid;
        } else if (frame.type === "EXITED") {
            exact(frame, ["version", "seq", "type", "slot", "exitCode", "signal"]);
            if (states.get(frame.slot) !== "SPAWNED") reject();
            const code = Number.isSafeInteger(frame.exitCode) && frame.exitCode >= 0;
            const signal = typeof frame.signal === "string" && /^SIG[A-Z0-9]+$/.test(frame.signal);
            if (!((code && frame.signal === null) || (frame.exitCode === null && signal))) reject();
            Object.assign(objects[frame.slot - 1], {
                exitCode: frame.exitCode,
                signal: frame.signal,
            });
        } else reject();
        states.set(frame.slot, frame.type);
    }
    if (!sealed) reject();
    return { objects };
}
