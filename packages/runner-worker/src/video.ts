import { lstat, open, realpath, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const videoLimit = 64 * 1024 * 1024;

// Playwright has flushed the encoder. Copy at most the agreed size from a
// single local capture, without allowing saveAs to replace an existing file.
/**
 * Publish a completed browser recording under this attempt’s fixed evidence name. The source must be a
 * nonempty, singly linked file in the recording directory. An existing evidence slot is never replaced.
 */
export async function archiveVideo(source: string, root = process.cwd()) {
    const folder = resolve(root, "tmp/video");
    const target = resolve(root, "evidence/video.webm");
    if (
        // Require a direct child of the designated directory, reject a final symlink and compare the
        // resolved parent as well. These checks assume the attempt workspace remains under supervisor
        // control.
        dirname(source) !== folder ||
        !(await lstat(source)).isFile() ||
        dirname(await realpath(source)) !== (await realpath(folder))
    )
        throw new Error("invalid capture path");
    const input = await open(source, "r");
    let created = false;
    try {
        // Check size and hard-link count on the open descriptor. Keep the initial size as the upper
        // bound for copying even if the producer unexpectedly resumes writing.
        const { size, nlink } = await input.stat();
        if (!size || size > videoLimit || nlink !== 1) throw new Error("invalid capture size");
        const output = await open(target, "wx", 0o600);
        created = true;
        try {
            const chunk = Buffer.allocUnsafe(64 * 1024);
            let copied = 0;
            while (copied < size) {
                const { bytesRead } = await input.read(chunk, 0, Math.min(chunk.length, size - copied), null);
                if (!bytesRead) throw new Error("truncated capture");
                await output.writeFile(chunk.subarray(0, bytesRead));
                copied += bytesRead;
            }
            // A short read already rejects truncation. Rechecking length also rejects growth beyond the
            // original copy budget. Equal lengths alone cannot establish that the content was
            // unchanged.
            if ((await input.stat()).size !== size) throw new Error("capture changed");
            await output.sync();
        } finally {
            await output.close();
        }
    } catch (error) {
        // Clean up only a partial file created by this invocation. An exclusive-open failure may
        // indicate a complete recording from an earlier publication.
        if (created) await unlink(target).catch(() => undefined);
        throw error;
    } finally {
        await input.close();
    }
}
