import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { create } from "tar";

/**
 * Archive checks call directly into the mature tar adapter actually used at runtime and do not perform a full
 * engine build; identical content must produce identical bytes after source timestamps change, and extracted paths
 * containing Chinese characters and spaces must preserve the original content without relying on the host tar
 * program.
 */
test("portable engine archive is deterministic and extracts actual files", async () => {
    const { archive, extractCompiler } = await import(new URL("../src/execution/archive.mjs", import.meta.url).href);
    const root = await mkdtemp(join(tmpdir(), "veriq-archive-"));
    try {
        const source = join(root, "input"),
            output = join(root, "output");
        await mkdir(join(source, "src"), { recursive: true });
        await mkdir(output);
        await writeFile(join(source, "src/测试 file.ts"), "export const value = 7;\n");
        await archive(source, ["src"], join(root, "nested/first.tgz"));
        await utimes(join(source, "src/测试 file.ts"), new Date(), new Date());
        await archive(source, ["src"], join(root, "second.tgz"));
        assert.deepEqual(await readFile(join(root, "nested/first.tgz")), await readFile(join(root, "second.tgz")));
        await extractCompiler(join(root, "nested/first.tgz"), output);
        assert.equal(await readFile(join(output, "src/测试 file.ts"), "utf8"), "export const value = 7;\n");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * A verified archive still must not introduce a link that can escape the compilation directory, and the
 * scan-before-write boundary must reject before any actual member is written to disk; the test uses mature tar to
 * generate a real link archive, avoiding mocks that bypass parser behavior.
 */
test("compiler extraction rejects links before writing any member", async () => {
    const { extractCompiler } = await import(new URL("../src/execution/archive.mjs", import.meta.url).href);
    const root = await mkdtemp(join(tmpdir(), "veriq-archive-link-"));
    try {
        await mkdir(join(root, "output"));
        await writeFile(join(root, "ordinary"), "must not extract");
        await symlink("ordinary", join(root, "linked"));
        await create({ cwd: root, file: join(root, "bad.tgz"), gzip: true }, ["ordinary", "linked"]);
        await assert.rejects(extractCompiler(join(root, "bad.tgz"), join(root, "output")), /UNSAFE_ENGINE_ARCHIVE/);
        await assert.rejects(readFile(join(root, "output/ordinary")), { code: "ENOENT" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
