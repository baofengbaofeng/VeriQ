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
    block.fill(32, 148, 156);
    block.write("0", 156);
    block.write("ustar", 257);
    block.write("00", 263);
    const sum = block.reduce((total, n) => total + n, 0);
    block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return block;
}

export class Downloads {
    private readonly files: Download[] = [];
    private overflow = false;

    readonly observe = (file: Download) => {
        if (this.files.length < countLimit) this.files.push(file);
        else {
            this.overflow = true;
            void file.cancel().catch(() => undefined);
        }
    };

    async archive(): Promise<"ARTIFACT" | "ARTIFACT_MISSING" | undefined> {
        if (this.files.length === 0) return;
        if (this.overflow) return "ARTIFACT_MISSING";
        let created = false;
        try {
            const out = await open("evidence/downloads.tmp", "wx", 0o600);
            created = true;
            try {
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
            if (created) await unlink("evidence/downloads.tmp").catch(() => undefined);
            return "ARTIFACT_MISSING";
        }
    }
}
