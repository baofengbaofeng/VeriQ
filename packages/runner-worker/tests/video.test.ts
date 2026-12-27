import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    truncateSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { archiveVideo } from "../src/video.ts";

test(
    "video budget rejects absent, empty, foreign and oversized captures and preserves existing evidence",
    async (t) => {
    const root = mkdtempSync(join(tmpdir(), "veriq-video-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const folder = join(root, "tmp", "video");
    const evidence = join(root, "evidence");
    mkdirSync(folder, { recursive: true });
    mkdirSync(evidence);
    const target = join(evidence, "video.webm");
    const file = join(folder, "page.webm");
    const foreign = join(root, "private.webm");
    writeFileSync(foreign, "private");
    await assert.rejects(archiveVideo(foreign, root));
    await assert.rejects(archiveVideo(file, root));
    writeFileSync(file, "");
    await assert.rejects(archiveVideo(file, root));
    truncateSync(file, 64 * 1024 * 1024 + 1);
    await assert.rejects(archiveVideo(file, root));
    assert.equal(existsSync(target), false);
    writeFileSync(file, "webm");
    await archiveVideo(file, root);
    writeFileSync(file, "other");
    await assert.rejects(archiveVideo(file, root));
    assert.equal(readFileSync(target, "utf8"), "webm");
});
