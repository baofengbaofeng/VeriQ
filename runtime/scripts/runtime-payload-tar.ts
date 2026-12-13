import { requirePresent } from "@veriq/contracts/required";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { once } from "node:events";
import { Header, Pax, Parser, type ReadEntry } from "tar";
import { RuntimePayloadError } from "./runtime-payload-inputs.ts";
import { limits } from "./runtime-payload-tree.ts";
import {
    attachArchiveRejection,
    setArchiveRejectionContext,
    type ArchiveScan,
    type ArchiveRejectionFacts,
} from "./runtime-payload-archive.ts";

/**
 * The tar framing guard uses only the mature public Header to interpret numbers and checksums and
 * splits the real stream into bounded header, body, and padding. It also requires double-zero
 * termination and a bounded zero tail; a Parser seeing EOF early must not cause a damaged gzip
 * trailer or nonzero garbage to be ignored.
 */
class TarFrames {
    bytes = 0;
    private pending = Buffer.alloc(0);
    private body = 0;
    private padding = 0;
    private zeros = 0;
    private tail = 0;
    private metaBytes = 0;
    private metaCount = 0;
    private meta: { header: Buffer; body: Buffer[]; type: string; size: number } | undefined;
    private afterMeta = false;
    private index = 0;
    private context: Omit<ArchiveRejectionFacts, "reason"> | undefined;
    /**
     * Every framing rejection reuses the mature Header context just read and only attaches
     * diagnostics where an error would already be thrown. An internal capture failure is absorbed by
     * the weak-table entry, which still throws the same original classification without continuing
     * to parse or waiting for later members.
     */
    private unsupported(
        reason: ArchiveRejectionFacts["reason"],
        details: ArchiveRejectionFacts["details"] = {},
        metadata?: Buffer,
        unknownKey?: string,
    ): never {
        const error = new RuntimePayloadError("PAYLOAD_ARCHIVE_UNSUPPORTED");
        try {
            if (this.context)
                attachArchiveRejection(error, {
                    ...this.context,
                    stage: metadata ? "TAR_METADATA" : "TAR_FRAME",
                    reason,
                    metadata,
                    details: {
                        ...this.context.details,
                        ...details,
                        unknownKeySha256:
                            unknownKey === undefined ? null : createHash("sha256").update(unknownKey).digest("hex"),
                    },
                });
        } catch {
            // The optional context merge and unknown-key digest here are likewise diagnostics, not
            // archive admission; a capture or allocation failure must still throw the original
            // exception below. Auxiliary fact construction must not obscure the real member type,
            // metadata, or permission rejection.
        }
        throw error;
    }
    /**
     * Each input chunk retains only less than one header or at most sixty-four KiB of metadata, and
     * ordinary body bytes flow through without accumulation. At the end of a regular frame the guard
     * reports the boundary to the coordinator, so the next member enters the mature Parser only after
     * the current body, digest, and private output handle have all completed.
     */
    *feed(input: Buffer, scan: ArchiveScan): Generator<{ bytes: Buffer; boundary: boolean }> {
        this.bytes += input.length;
        if (this.bytes > limits.total + 64 * 1024 ** 2) throw new RuntimePayloadError("PAYLOAD_LIMIT");
        let rest: Buffer = this.pending.length ? Buffer.concat([this.pending, input]) : input;
        this.pending = Buffer.alloc(0);
        while (rest.length) {
            if (this.zeros >= 2) {
                this.tail += rest.length;
                if (this.tail > 1024 ** 2) throw new RuntimePayloadError("PAYLOAD_LIMIT");
                if (rest.some((v) => v !== 0)) throw new RuntimePayloadError("PAYLOAD_ARCHIVE_FORMAT");
                yield { bytes: rest, boundary: false };
                return;
            }
            if (this.body) {
                const n = Math.min(this.body, rest.length),
                    part = rest.subarray(0, n);
                rest = rest.subarray(n);
                this.body -= n;
                if (this.meta) this.meta.body.push(Buffer.from(part));
                else yield { bytes: part, boundary: !this.body && !this.padding };
                if (this.body) continue;
                if (!this.padding && this.meta) {
                    yield this.metadata();
                }
                continue;
            }
            if (this.padding) {
                const n = Math.min(this.padding, rest.length),
                    part = rest.subarray(0, n);
                rest = rest.subarray(n);
                this.padding -= n;
                if (part.some((v) => v !== 0)) throw new RuntimePayloadError("PAYLOAD_ARCHIVE_FORMAT");
                if (!this.meta) yield { bytes: part, boundary: !this.padding };
                else if (!this.padding) yield this.metadata();
                continue;
            }
            if (rest.length < 512) {
                this.pending = Buffer.from(rest);
                return;
            }
            const raw = rest.subarray(0, 512);
            rest = rest.subarray(512);
            const header = new Header(raw);
            this.index++;
            if (header.nullBlock) {
                if (this.afterMeta) throw new RuntimePayloadError("PAYLOAD_ARCHIVE_FORMAT");
                this.zeros++;
                yield { bytes: raw, boundary: false };
                continue;
            }
            if (this.zeros || !header.cksumValid) throw new RuntimePayloadError("PAYLOAD_ARCHIVE_FORMAT");
            const size = header.size ?? 0,
                type = header.type;
            if (!Number.isSafeInteger(size) || size < 0) throw new RuntimePayloadError("PAYLOAD_ARCHIVE_FORMAT");
            const metadata = [
                "ExtendedHeader",
                "GlobalExtendedHeader",
                "NextFileHasLongPath",
                "NextFileHasLongLinkpath",
            ].includes(type);
            this.context = {
                archive: scan.kind,
                stage: "TAR_FRAME",
                headerIndex: this.index,
                memberIndex: null,
                path: header.path,
                size,
                rawMode: header.mode,
                type,
                header: raw,
                details: { checksumValid: header.cksumValid },
            };
            if (metadata) {
                if (size > 64 * 1024 || this.metaBytes + size > 4 * 1024 ** 2 || ++this.metaCount > 40000)
                    throw new RuntimePayloadError("PAYLOAD_LIMIT");
                if (!size) this.unsupported("TAR_META_EMPTY");
                this.metaBytes += size;
                this.meta = { header: Buffer.from(raw), body: [], type, size };
                this.afterMeta = true;
            } else {
                if (!["File", "OldFile", "Directory", "SymbolicLink"].includes(type))
                    this.unsupported("TAR_ENTRY_TYPE");
                if (size > limits.file) throw new RuntimePayloadError("PAYLOAD_LIMIT");
                if ((type === "Directory" || type === "SymbolicLink") && size !== 0)
                    throw new RuntimePayloadError("PAYLOAD_ARCHIVE_FORMAT");
                if (header.mode === undefined || header.mode < 0 || header.mode > 0o777)
                    this.unsupported("TAR_HEADER_MODE", {
                        modeMissing: header.mode === undefined,
                        modeNegative: (header.mode ?? 0) < 0,
                        modeHigh: (header.mode ?? 0) > 0o777,
                    });
                setArchiveRejectionContext(scan, this.context);
                this.afterMeta = false;
                yield { bytes: raw, boundary: !size };
            }
            this.body = size;
            this.padding = (512 - (size % 512)) % 512;
        }
    }
    /**
     * PAX support is limited to explicit single-line ASCII fields, and the raw check only identifies
     * keys and record existence without decoding length or value. Every record goes through public
     * Pax.parse and must preserve valid facts, then round-trips through encodeField and parse to
     * confirm consistent interpretation; silent drops or unknown extensions are never ignored.
     */
    private metadata() {
        const meta = requirePresent(this.meta),
            body = Buffer.concat(meta.body, meta.size);
        if (meta.type === "ExtendedHeader" || meta.type === "GlobalExtendedHeader") {
            const text = body.toString("utf8"),
                seen = new Set<string>();
            if (!text.endsWith("\n") || /[^\x20-\x7e\n]/.test(text))
                this.unsupported(
                    "TAR_PAX_TEXT",
                    { missingNewline: !text.endsWith("\n"), nonAscii: /[^\x20-\x7e\n]/.test(text) },
                    body,
                );
            let recordIndex = 0;
            for (const record of text.slice(0, -1).split("\n")) {
                recordIndex++;
                const match = /^[0-9]+ (path|linkpath|mtime|atime|ctime|uid|gid|uname|gname)=([\x20-\x7e]*)$/.exec(
                    record,
                );
                if (!match || seen.has(requirePresent(match[1])))
                    this.unsupported(
                        "TAR_PAX_RECORD",
                        {
                            recordIndex,
                            malformedOrUnknown: !match,
                            duplicate: !!match && seen.has(requirePresent(match[1])),
                            approvedKey: match?.[1] ?? null,
                        },
                        body,
                        !match && record.indexOf(" ") >= 0 && record.indexOf("=") > record.indexOf(" ")
                            ? record.slice(record.indexOf(" ") + 1, record.indexOf("="))
                            : undefined,
                    );
                const key = match[1] as
                    | "path"
                    | "linkpath"
                    | "mtime"
                    | "atime"
                    | "ctime"
                    | "uid"
                    | "gid"
                    | "uname"
                    | "gname";
                seen.add(key);
                const parsed = Pax.parse(record + "\n"),
                    value = parsed[key];
                if (
                    value === undefined ||
                    (value instanceof Date && !Number.isFinite(value.getTime())) ||
                    (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0)) ||
                    (typeof value === "string" && !value.length)
                )
                    this.unsupported(
                        "TAR_PAX_VALUE",
                        {
                            recordIndex,
                            approvedKey: key,
                            missing: value === undefined,
                            invalidDate: value instanceof Date && !Number.isFinite(value.getTime()),
                            invalidNumber: typeof value === "number" && (!Number.isSafeInteger(value) || value < 0),
                            emptyString: typeof value === "string" && !value.length,
                            valueKind: value instanceof Date ? "DATE" : typeof value,
                        },
                        body,
                    );
                const roundtrip = Pax.parse(parsed.encodeField(key))[key];
                if (
                    value instanceof Date
                        ? !(roundtrip instanceof Date) || value.getTime() !== roundtrip.getTime()
                        : value !== roundtrip
                )
                    this.unsupported(
                        "TAR_PAX_ROUNDTRIP",
                        {
                            recordIndex,
                            approvedKey: key,
                            valueKind: value instanceof Date ? "DATE" : typeof value,
                            roundtripKind: roundtrip instanceof Date ? "DATE" : typeof roundtrip,
                            dateMismatch:
                                value instanceof Date &&
                                (!(roundtrip instanceof Date) || value.getTime() !== roundtrip.getTime()),
                            valueMismatch: !(value instanceof Date) && value !== roundtrip,
                        },
                        body,
                    );
            }
        } else {
            const target = body.toString("utf8").replace(/\0+$/, "");
            if (!target || /[^\x20-\x7e]/.test(target) || Buffer.byteLength(target) > 1024)
                this.unsupported(
                    "TAR_GNU_TEXT",
                    {
                        empty: !target,
                        nonAscii: /[^\x20-\x7e]/.test(target),
                        tooLong: Buffer.byteLength(target) > 1024,
                    },
                    body,
                );
        }
        this.meta = undefined;
        return {
            bytes: Buffer.concat([meta.header, body, Buffer.alloc((512 - (meta.size % 512)) % 512)]),
            boundary: false,
        };
    }
    /**
     * When the complete decompressed stream ends, it must be exactly at a frame boundary and have
     * seen the two terminating zero blocks; gzip success never substitutes for tar integrity. A
     * residual header, body, or padding means truncation, and trailing metadata with no actual member
     * consumption cannot yield a success receipt.
     */
    finish() {
        if (this.pending.length || this.body || this.padding || this.meta || this.zeros < 2 || this.afterMeta)
            throw new RuntimePayloadError("PAYLOAD_ARCHIVE_FORMAT");
    }
}

/**
 * The bounded tar adapter fully consumes gzip from the current private snapshot's held FD and only
 * hands over the public path table after applying verified metadata through the public Parser.
 * Per-frame backpressure and serial member tasks ensure only the current body is being read, and any
 * failure aborts the stream, Parser, and current ReadEntry and waits for them to finish.
 */
export async function scanTar(path: string, scan: ArchiveScan): Promise<number> {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const source = handle.createReadStream({
        autoClose: false,
        highWaterMark: 64 * 1024,
        signal: scan.tx.signal,
    });
    const gunzip = createGunzip(),
        parser = new Parser({ strict: true, maxMetaEntrySize: 64 * 1024 });
    const framing = new TarFrames();
    let parserTail = Buffer.alloc(0);
    let rejected = false;
    let failure: unknown,
        current: ReadEntry | undefined,
        work: Promise<void> = Promise.resolve();
    parser.on("error", (error: unknown) => {
        failure ??= error;
        gunzip.destroy(error instanceof Error ? error : new Error("TAR_INVALID"));
    });
    parser.on("entry", (entry: ReadEntry) => {
        current = entry;
        entry.on("error", (error: unknown) => {
            failure ??= error;
        });
        const kind = entry.type === "Directory" ? "directory" : entry.type === "SymbolicLink" ? "link" : "file";
        work = scan
            .entry(
                {
                    path: entry.path,
                    kind,
                    mode: entry.mode ?? -1,
                    size: entry.size,
                    ...(kind === "link" ? { target: entry.linkpath ?? "" } : {}),
                },
                entry,
            )
            .catch((error: unknown) => {
                failure ??= error;
                entry.destroy(error instanceof Error ? error : new Error("TAR_INVALID"));
                parser.abort(new Error("TAR_ABORTED"));
                gunzip.destroy(error instanceof Error ? error : new Error("TAR_INVALID"));
            });
    });
    const aborted = () => {
        const error = new RuntimePayloadError("PAYLOAD_CANCELLED");
        failure ??= error;
        current?.destroy(error);
        parser.abort(new Error("TAR_ABORTED"));
        source.destroy(error);
        gunzip.destroy(error);
    };
    scan.tx.signal?.addEventListener("abort", aborted, { once: true });
    const pumping = pipeline(source, gunzip).catch((error: unknown) => {
        failure ??= error;
        gunzip.destroy(error instanceof Error ? error : new Error("GZIP_INVALID"));
    });
    try {
        for await (const value of gunzip) {
            scan.tx.check();
            for (const frame of framing.feed(Buffer.from(value), scan)) {
                if (failure) throw failure;
                // The mature Parser's body loop still advances in five-hundred-twelve-byte minimum
                // units, so a partial body block cannot be fed first and then short padding awaited
                // separately. This delays at most five hundred eleven bytes and merges the next frame;
                // the member boundary is always fully delivered before waiting for the consumer to
                // finish, and backpressure is still honored each time.
                const bytes = parserTail.length ? Buffer.concat([parserTail, frame.bytes]) : frame.bytes;
                const aligned = bytes.length - (bytes.length % 512);
                parserTail = Buffer.from(bytes.subarray(aligned));
                if (aligned) {
                    const accepted = parser.write(bytes.subarray(0, aligned));
                    if (failure) throw failure;
                    if (!accepted) await once(parser, "drain");
                }
                if (frame.boundary) {
                    if (parserTail.length) scan.tx.fail("PAYLOAD_ARCHIVE_FORMAT");
                    await work;
                    if (failure) throw failure;
                }
                scan.tx.check();
            }
        }
        await pumping;
        if (failure) throw failure;
        framing.finish();
        // All regular members have ended on complete block boundaries, so any remainder shorter than
        // one block can only be the bounded zero tail already proven byte by byte by the guard. It is
        // still given to the original Parser with returned backpressure honored, and the complete gzip
        // trailer and tar termination checks are never skipped or declared successful early because of
        // a small cache.
        if (parserTail.length) {
            const accepted = parser.write(parserTail);
            if (failure) throw failure;
            if (!accepted) await once(parser, "drain");
        }
        const ended = once(parser, "end");
        parser.end();
        await ended;
        await work;
        if (failure) throw failure;
        await scan.finish();
        return framing.bytes;
    } catch (error) {
        rejected = true;
        if (failure instanceof RuntimePayloadError) throw failure;
        if (error instanceof RuntimePayloadError) throw error;
        if (scan.tx.signal?.aborted) scan.tx.fail("PAYLOAD_CANCELLED");
        const code = error && typeof error === "object" && "code" in error ? error.code : null;
        return scan.tx.fail(
            code === "Z_DATA_ERROR" || code === "Z_BUF_ERROR" ? "PAYLOAD_ARCHIVE_CRC" : "PAYLOAD_ARCHIVE_FORMAT",
        );
    } finally {
        scan.tx.signal?.removeEventListener("abort", aborted);
        source.destroy();
        gunzip.destroy();
        current?.destroy();
        if (!failure) parser.end();
        try {
            await pumping;
            await work;
        } finally {
            try {
                await handle.close();
            } catch {
                scan.tx.noteCloseFailure();
                if (!rejected) scan.tx.fail("PAYLOAD_IO", "INCOMPLETE");
            }
        }
    }
}
