import { requirePresent } from "@veriq/contracts/required";
import { constants, open, close, fstat } from "node:fs";
import { crc32 } from "node:zlib";
import { finished } from "node:stream/promises";
import { fromFdPromise, type Entry, type ZipFile } from "yauzl";
import type { Readable } from "node:stream";
import type { EventEmitter } from "node:events";
import { RuntimePayloadError } from "./runtime-payload-inputs.ts";
import {
    attachArchiveRejection,
    setArchiveRejectionContext,
    type ArchiveScan,
    type ArchiveRejectionFacts,
} from "./runtime-payload-archive.ts";
import { type ArchiveTransaction, controlledIoFailure } from "./runtime-payload-transaction.ts";

/**
 * The three ZIP consumers share this bounded settlement state; timing starts only at the first close
 * request and is cleared in the terminal state. The Promise never rejects early; an unknown result
 * first pins the transaction ownership, and the caller then either preserves an existing first
 * error or generates a controlled close error.
 */
function closeSettlement(tx: ArchiveTransaction) {
    let requested = false,
        terminal = false,
        failure: unknown,
        timer: ReturnType<typeof setTimeout> | undefined;
    let resolve!: (confirmed: boolean) => void;
    const outcome = new Promise<boolean>((done) => {
        resolve = done;
    });
    const finish = (confirmed: boolean) => {
        if (terminal) return;
        terminal = true;
        clearTimeout(timer);
        if (!confirmed) tx.noteCloseFailure();
        resolve(confirmed);
    };
    const error = (value: unknown) => {
        failure ??= value;
        if (requested) finish(false);
    };
    return {
        error,
        confirm: () => finish(true),
        failure: () => failure,
        request(action: () => void) {
            if (requested || terminal) return;
            requested = true;
            // After yauzl has emitted its first parse error it may suppress the second error from the
            // close callback, so a genuinely live private deadline must end the unknown wait. It only
            // proves that no close was confirmed within five seconds; it never infers that a numeric FD
            // was released or retries close.
            timer = setTimeout(() => finish(false), 5000);
            try {
                action();
            } catch (value) {
                error(value);
            }
        },
        async wait() {
            if (await outcome) return;
            const known = controlledIoFailure(failure);
            tx.fail(known?.code ?? "PAYLOAD_IO", "INCOMPLETE", known?.causeCode ?? null);
        },
    };
}

/**
 * This internal tool is only for the existing ZIP scan and two metadata consumers to share a
 * lifetime, and it must be installed before registering cancellation or requesting reads. Read errors
 * are saved first, only the close event proves closing, and a late error is still consumed and
 * cannot rewrite already-settled unknown facts.
 */
export function trackZipClosure(
    zip: Pick<ZipFile, "close" | "isOpen"> & Pick<EventEmitter, "on">,
    tx: ArchiveTransaction,
) {
    const settlement = closeSettlement(tx);
    zip.on("error", settlement.error);
    zip.on("close", settlement.confirm);
    const request = () =>
        settlement.request(() => {
            if (zip.isOpen) zip.close();
        });
    return {
        request,
        failure: settlement.failure,
        async settle() {
            request();
            await settlement.wait();
        },
    };
}

/**
 * A descriptor not successfully handed to yauzl during initialization is still owned by the current
 * consumer, and direct close uses the same bounded settlement. A callback error or absence first
 * preserves the transaction; a late callback never reinterprets the terminal state and certainly
 * never closes again by a possibly reused numeric descriptor.
 */
export async function closeUntransferredZipFd(fd: number, tx: ArchiveTransaction) {
    const settlement = closeSettlement(tx);
    settlement.request(() =>
        close(fd, (error) => {
            if (error) settlement.error(error);
            else settlement.confirm();
        }),
    );
    await settlement.wait();
}

/**
 * The ZIP range check consumes only the public local header offset, dataStart, and central
 * compressedSize, ensuring the file boundary and mutual exclusion of local/data ranges. It reads no
 * private cursor and builds no EOCD, ZIP64, or descriptor interpreter, so it never claims to verify
 * whole-file syntax that the public API cannot prove.
 */
export class ZipRanges {
    private readonly ranges: { start: number; end: number }[] = [];
    /**
     * Ranges are admitted item by item as safe integers, and checking the left and right adjacent
     * ranges at the binary-search position proves overall non-overlap. Duplicate local headers and
     * out-of-bounds ranges are rejected before opening the body stream, at most forty thousand
     * entries stay bounded, and the uncompressed length is never used in place of the actual data
     * range.
     */
    add(start: number, dataStart: number, end: number, fileSize: number) {
        if (
            ![start, dataStart, end, fileSize].every(Number.isSafeInteger) ||
            start < 0 ||
            start >= dataStart ||
            dataStart > end ||
            end > fileSize ||
            this.ranges.length >= 40000
        )
            throw new RuntimePayloadError("PAYLOAD_ARCHIVE_RANGE");
        let low = 0,
            high = this.ranges.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (requirePresent(this.ranges[mid]).start < start) low = mid + 1;
            else high = mid;
        }
        if (
            (low && requirePresent(this.ranges[low - 1]).end > start) ||
            (low < this.ranges.length && requirePresent(this.ranges[low]).start < end)
        )
            throw new RuntimePayloadError("PAYLOAD_ARCHIVE_RANGE");
        this.ranges.splice(low, 0, { start, end });
    }
}
/**
 * lazy ZIP reads one central entry at a time and permits readEntry only after its complete
 * decompressed stream closes; the original filename, local flags, and method must match exactly.
 * Node crc32 accumulates over actual decompressed blocks for regular files, empty directories, and
 * logical links alike, and the final length is checked.
 */
export async function scanZip(path: string, scan: ArchiveScan, fileSize: number) {
    let fd: number | undefined = await new Promise<number>((resolve, reject) =>
        open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, (error, value) =>
            error ? reject(error) : resolve(value),
        ),
    );
    let zip: ZipFile | undefined,
        stream: Readable | undefined,
        closure: ReturnType<typeof trackZipClosure> | undefined,
        failed = false;
    let closeError: unknown;
    const ranges = new ZipRanges();
    let metadata = 0,
        count = 0;
    const abort = () => {
        stream?.destroy(new RuntimePayloadError("PAYLOAD_CANCELLED"));
        closure?.request();
    };
    try {
        const size = await new Promise<number>((resolve, reject) =>
            fstat(requirePresent(fd), (error, value) => (error ? reject(error) : resolve(value.size))),
        );
        if (size !== fileSize) scan.tx.fail("PAYLOAD_SOURCE_CHANGED");
        zip = await fromFdPromise(fd, {
            autoClose: false,
            lazyEntries: true,
            strictFileNames: true,
            validateEntrySizes: true,
        });
        fd = undefined;
        closure = trackZipClosure(zip, scan.tx);
        scan.tx.signal?.addEventListener("abort", abort, { once: true });
        while (true) {
            scan.tx.check();
            const entry = await next(zip);
            if (!entry) break;
            if (++count > 40000) scan.tx.fail("PAYLOAD_LIMIT");
            const local = await zip.readLocalFileHeaderPromise(entry, { minimal: false });
            scan.tx.check();
            metadata +=
                entry.fileNameLength +
                entry.extraFieldLength +
                entry.fileCommentLength +
                local.fileNameLength +
                local.extraFieldLength;
            if (
                entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength > 64 * 1024 ||
                local.fileNameLength + local.extraFieldLength > 64 * 1024 ||
                metadata > 4 * 1024 ** 2
            )
                scan.tx.fail("PAYLOAD_LIMIT");
            ranges.add(
                entry.relativeOffsetOfLocalHeader,
                local.fileDataStart,
                local.fileDataStart + entry.compressedSize,
                fileSize,
            );
            if (
                !local.fileName.equals(entry.fileNameRaw) ||
                local.generalPurposeBitFlag !== entry.generalPurposeBitFlag ||
                local.compressionMethod !== entry.compressionMethod ||
                entry.fileNameRaw.toString("ascii") !== entry.fileName ||
                entry.fileNameRaw.some((v) => v > 127)
            )
                scan.tx.fail("PAYLOAD_ARCHIVE_RANGE");
            const context: Omit<ArchiveRejectionFacts, "reason"> = {
                archive: scan.kind,
                stage: "ZIP_ENTRY",
                headerIndex: count,
                memberIndex: count,
                path: entry.fileNameRaw,
                size: entry.uncompressedSize,
                rawMode: entry.externalFileAttributes >>> 16,
                type: (entry.externalFileAttributes >>> 16) & 0o170000,
                details: {
                    versionMadeBy: entry.versionMadeBy,
                    host: entry.versionMadeBy >>> 8,
                    externalFileAttributes: entry.externalFileAttributes >>> 0,
                    method: entry.compressionMethod,
                    flags: entry.generalPurposeBitFlag,
                    directorySuffix: entry.fileName.endsWith("/"),
                    localMethod: local.compressionMethod,
                    localFlags: local.generalPurposeBitFlag,
                    compressedSize: entry.compressedSize,
                    localCompressedSize: local.compressedSize,
                    localUncompressedSize: local.uncompressedSize,
                },
            };
            const unsupported = (
                reason: ArchiveRejectionFacts["reason"],
                details: ArchiveRejectionFacts["details"],
            ): never => {
                try {
                    scan.tx.fail("PAYLOAD_ARCHIVE_UNSUPPORTED");
                } catch (error) {
                    attachArchiveRejection(error, {
                        ...context,
                        reason,
                        details: { ...context.details, ...details },
                    });
                    throw error;
                }
            };
            /**
             * Bits 0x6 of Stored have no decoding meaning defined by this method, and fixed constants
             * plus byte-for-byte checks against the mature decoder support keeping the original value
             * as metadata. The original local/central flags are still checked, and the storedFlags
             * diagnostic records only bit presence without rejecting on its own.
             */
            if (![0, 8].includes(entry.compressionMethod) || entry.generalPurposeBitFlag & ~0x80e)
                unsupported("ZIP_METHOD_FLAGS", {
                    methodUnsupported: ![0, 8].includes(entry.compressionMethod),
                    flagsUnsupported: !!(entry.generalPurposeBitFlag & ~0x80e),
                    storedFlags: entry.compressionMethod === 0 && !!(entry.generalPurposeBitFlag & 6),
                });
            if (
                !(entry.generalPurposeBitFlag & 8) &&
                ((local.compressedSize !== 0xffffffff && local.compressedSize !== entry.compressedSize) ||
                    (local.uncompressedSize !== 0xffffffff && local.uncompressedSize !== entry.uncompressedSize) ||
                    local.crc32 !== entry.crc32)
            )
                scan.tx.fail("PAYLOAD_ARCHIVE_RANGE");
            const host = entry.versionMadeBy >>> 8,
                rawMode = entry.externalFileAttributes >>> 16,
                type = rawMode & 0o170000,
                directory = entry.fileName.endsWith("/");
            if ((host !== 3 && host !== 0) || (host === 3 && ![0, 0o100000, 0o040000, 0o120000].includes(type)))
                unsupported("ZIP_HOST_TYPE", {
                    hostUnsupported: host !== 3 && host !== 0,
                    typeUnsupported: host === 3 && ![0, 0o100000, 0o040000, 0o120000].includes(type),
                });
            if (
                (host === 0 && rawMode) ||
                (directory && type && type !== 0o040000) ||
                (!directory && type === 0o040000) ||
                (entry.externalFileAttributes & 0x10 && !directory)
            )
                unsupported("ZIP_DIRECTORY_MODE", {
                    dosMode: host === 0 && !!rawMode,
                    directoryType: directory && !!type && type !== 0o040000,
                    fileType: !directory && type === 0o040000,
                    dosDirectory: !!(entry.externalFileAttributes & 0x10) && !directory,
                });
            const kind = type === 0o120000 ? "link" : directory ? "directory" : "file";
            const mode = host === 3 && rawMode ? rawMode & 0o7777 : kind === "directory" ? 0o755 : 0o644;
            setArchiveRejectionContext(scan, context);
            stream = await zip.openReadStreamPromise(entry);
            scan.tx.check();
            const completion = finished(stream);
            completion.catch(() => {});
            let size = 0,
                crc = 0;
            const content = async function* (source: Readable) {
                for await (const data of source) {
                    scan.tx.check();
                    const chunk = Buffer.from(data);
                    size += chunk.length;
                    if (size > entry.uncompressedSize) scan.tx.fail("PAYLOAD_LIMIT");
                    crc = crc32(chunk, crc);
                    yield chunk;
                }
                if (size !== entry.uncompressedSize) scan.tx.fail("PAYLOAD_ARCHIVE_FORMAT");
                if (crc >>> 0 !== entry.crc32 >>> 0) scan.tx.fail("PAYLOAD_ARCHIVE_CRC");
            };
            try {
                await scan.entry({ path: entry.fileName, kind, mode, size: entry.uncompressedSize }, content(stream));
                await completion;
            } finally {
                stream.destroy();
                await completion.catch(() => {});
                stream = undefined;
            }
            if (closure.failure()) throw closure.failure();
        }
        if (closure.failure()) throw closure.failure();
        await scan.finish();
    } catch (error) {
        failed = true;
        if (error instanceof RuntimePayloadError) throw error;
        if (scan.tx.signal?.aborted) scan.tx.fail("PAYLOAD_CANCELLED");
        scan.tx.fail("PAYLOAD_ARCHIVE_FORMAT");
    } finally {
        scan.tx.signal?.removeEventListener("abort", abort);
        if (stream) {
            stream.destroy();
            await finished(stream).catch(() => {});
        }
        try {
            if (closure) await closure.settle();
            else if (fd !== undefined) await closeUntransferredZipFd(fd, scan.tx);
        } catch (error) {
            if (!failed) closeError = error;
        }
    }
    if (closeError !== undefined) throw closeError;
}
/**
 * Every central admission simultaneously listens for end, error, and the current entry, and removes
 * the other two listeners after any result. It pre-reads no next member and touches no private
 * cursor; asynchronous close and cancellation are owned by the same owner, leaving no event handler
 * that a later request could mistakenly consume.
 */
function next(zip: ZipFile): Promise<Entry | null> {
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            zip.removeListener("entry", entry);
            zip.removeListener("end", end);
            zip.removeListener("error", error);
            zip.removeListener("close", closed);
        };
        const entry = (value: Entry) => {
            cleanup();
            resolve(value);
        };
        const end = () => {
            cleanup();
            resolve(null);
        };
        const error = (value: unknown) => {
            cleanup();
            reject(value);
        };
        const closed = () => {
            cleanup();
            reject(new RuntimePayloadError("PAYLOAD_CANCELLED"));
        };
        zip.once("entry", entry);
        zip.once("end", end);
        zip.once("error", error);
        zip.once("close", closed);
        zip.readEntry();
    });
}
