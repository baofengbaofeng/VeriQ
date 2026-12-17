/**
 * Share the Playwright archive checks between browser privacy tests and retained recovery traces.
 * All callers consume bytes in memory. Even a member whose name looks like a path is never extracted.
 * Visiting central directory entries individually preserves duplicate names and the original order.
 */
import { buffer } from "node:stream/consumers";
import { crc32 } from "node:zlib";
import { fromBufferPromise, openPromise } from "yauzl";

const MAX_INPUT = 32 * 1024 * 1024;
const MAX_MEMBER = 16 * 1024 * 1024;
const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * Inspect a file on disk or the ZIP embedded in the HTML report with the same expansion budget.
 * The promise API reads entries lazily. Validate declared sizes before reading any member data.
 * The reader also enforces each declared size on the inflate stream, so a false small declaration
 * cannot grow the buffer beyond the budget. Only one member needs to be resident at a time.
 */
export async function inspectEvidenceZip(
    source: Buffer | string,
    visit: (name: string, content: Buffer) => void,
): Promise<void> {
    try {
        const options = { validateEntrySizes: true, strictFileNames: true };
        const zip =
            typeof source === "string" ? await openPromise(source, options) : await fromBufferPromise(source, options);
        try {
            if (zip.fileSize > MAX_INPUT || zip.entryCount > 4096) throw new Error("ZIP_INPUT_LIMIT");
            let total = 0;
            for await (const entry of zip.eachEntry()) {
                total += entry.uncompressedSize;
                if (entry.uncompressedSize > MAX_MEMBER || total > MAX_OUTPUT) throw new Error("ZIP_OUTPUT_LIMIT");

                // Reject conflicting names before reporting any evidence from the entry.
                const header = await zip.readLocalFileHeaderPromise(entry);
                if (!header.fileName.equals(entry.fileNameRaw)) throw new Error("ZIP_NAME_MISMATCH");

                // The reader checks sizes but leaves checksum validation to the caller.
                const content = await buffer(await zip.openReadStreamPromise(entry));
                if (crc32(content) !== entry.crc32) throw new Error("ZIP_CHECKSUM_MISMATCH");
                visit(entry.fileName, content);
            }
        } finally {
            zip.close();
        }
    } catch {
        // Filenames and parsing errors may contain the very secrets being tested.
        throw new Error("INVALID_EVIDENCE_ZIP");
    }
}
