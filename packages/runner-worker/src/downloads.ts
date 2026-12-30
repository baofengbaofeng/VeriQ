// Browser names and origin URLs can include personal or authorization data.
// Only ordinal entries are persisted. Never interpret a suggested path.
import { open, rename, unlink } from "node:fs/promises";
import type { Download } from "@playwright/test";

const countLimit = 8;
const byteLimit = 32 * 1024 * 1024;

// Restricted POSIX ustar: regular files only, deterministic metadata.
function header(index: number, size: number) {
    const block = Buffer.alloc(512);
    block.write(`download-${index}.bin`);
    block.write("0000600", 100);
    block.write("0000000", 108);
    block.write("0000000", 116);
    block.write(size.toString(8).padStart(11, "0"), 124);
    block.write("00000000000", 136);
    // The tar checksum is computed with the checksum field filled with spaces. Write its octal
    // representation only after all other header fields are in place.
    block.fill(32, 148, 156);
    block.write("0", 156);
    block.write("ustar", 257);
    block.write("00", 263);
    const sum = block.reduce((total, n) => total + n, 0);
    block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return block;
}

/**
 * Collect a bounded, ordered set of opt-in downloads from one case page. The archive contains the
 * original payload bytes, so the caller must check capture policy before subscribing.
 */
export class Downloads {
    private readonly files: Download[] = [];
    private overflow = false;

    /**
     * Retain arrival order independently of network completion. Once the count budget is exceeded the
     * complete archive becomes ineligible, even if cancelling the excess transfer fails.
     */
    readonly observe = (file: Download) => {
        if (this.files.length < countLimit) this.files.push(file);
        else {
            this.overflow = true;
            void file.cancel().catch(() => undefined);
        }
    };

    /**
     * Return no event if the page initiated no downloads. Report missing evidence for an incomplete
     * set. Announce a completed archive only after writing the terminator, syncing the file and closing
     * it.
     */
    async archive(): Promise<"ARTIFACT" | "ARTIFACT_MISSING" | undefined> {
        if (this.files.length === 0) return;
        if (this.overflow) return "ARTIFACT_MISSING";
        let created = false;
        try {
            const out = await open("evidence/downloads.tmp", "wx", 0o600);
            created = true;
            try {
                // Share the payload budget across entries. Buffer one download at a time because each
                // tar header needs the exact byte count before the first payload block.
                let remaining = byteLimit;
                for (const [index, download] of this.files.entries()) {
                    const stream = await download.createReadStream();
                    const chunks: Buffer[] = [];
                    let size = 0;
                    for await (const chunk of stream) {
                        const bytes = Buffer.from(chunk);
                        remaining -= bytes.length;
                        if (remaining < 0) throw new Error("download evidence size");
                        size += bytes.length;
                        chunks.push(bytes);
                    }
                    await out.writeFile(header(index + 1, size));
                    for (const chunk of chunks) await out.writeFile(chunk);
                    // Pad only the final partial block of this entry. Padding is excluded from the
                    // header size so readers can distinguish payload bytes from archive alignment.
                    if (size % 512) await out.writeFile(Buffer.alloc(512 - (size % 512)));
                }
                await out.writeFile(Buffer.alloc(1024));
                await out.sync();
            } finally {
                await out.close();
            }
            await rename("evidence/downloads.tmp", "evidence/downloads.tar");
            return "ARTIFACT";
        } catch {
            // Only the invocation that created the temporary file may remove it. A collision on
            // exclusive open must leave the existing file intact.
            if (created) await unlink("evidence/downloads.tmp").catch(() => undefined);
            return "ARTIFACT_MISSING";
        }
    }
}
