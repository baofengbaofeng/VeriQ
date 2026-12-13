import { requirePresent } from "@veriq/contracts/required";
import { createServer } from "node:net";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import { chmod, link, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { verifyRuntimePayloadInputs as verify, RuntimePayloadError } from "../scripts/runtime-payload-inputs.ts";
import { fixture } from "./fixtures/runtime-payload.ts";
import { EvidenceBudget, InputReader, limits } from "../scripts/runtime-payload-tree.ts";
/**
 * Tree rejection tests check stable product errors rather than string errors, and all changes occur in a real
 * directory after the declaration has been sealed; therefore a missing full enumeration, permission check, or link
 * identity check causes the corresponding counterexample to be wrongly accepted.
 */
const failure = (e: unknown) => e instanceof RuntimePayloadError;
for (const [name, mutate] of Object.entries({
    missing: async (root: string) => rm(join(root, "trees/entries/agent.js")),
    extra: async (root: string) => writeFile(join(root, "trees/entries/extra.js"), "extra"),
    emptyDirectory: async (root: string) => mkdir(join(root, "trees/entries/empty")),
    mode: async (root: string) => chmod(join(root, "trees/entries/agent.js"), 0o666),
    hash: async (root: string) => writeFile(join(root, "trees/entries/agent.js"), "mutated"),
    symlink: async (root: string) => {
        await rm(join(root, "trees/entries/agent.js"));
        await symlink("cli.js", join(root, "trees/entries/agent.js"));
    },
    hardlink: async (root: string) => {
        await rm(join(root, "trees/entries/agent.js"));
        await link(join(root, "trees/entries/cli.js"), join(root, "trees/entries/agent.js"));
    },
}))
    test(`real tree rejects ${name}`, async () =>
        fixture(async (f) => {
            const b = await f.save();
            await mutate(f.root);
            await assert.rejects(verify(b, f.expected, { inputRoot: f.root }), failure);
        }));
test("abort before admission stops read-only verification", async () =>
    fixture(async (f) => {
        const controller = new AbortController();
        controller.abort();
        await assert.rejects(
            verify(await f.save(), f.expected, { inputRoot: f.root, signal: controller.signal }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_CANCELLED",
        );
    }));
test("recipe rejects overlapping trees and evidence inside a tree", async () =>
    fixture(async (f) => {
        f.recipe.execution.root = f.recipe.entries.root;
        await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
    }));
test("inventory rejects case collisions missing parents and unsafe member paths", async () => {
    for (const path of ["Agent.js", "missing/child.js", "../escape.js", "bad.asar/file"]) {
        await fixture(async (f) => {
            f.inventories.entries.files.push({ ...requirePresent(f.inventories.entries.files[0]), path });
            await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
        });
    }
});

/**
 * Every ancestor level of the root directory must be genuinely visible, and resolve must not hide a symlink or
 * ASAR component; the Chinese-with-spaces temporary root is already covered by the success sample, so this case
 * only adds a test-owned alias and ensures the link itself is finally deleted.
 */
test("symlink ancestor and ASAR root are rejected", async () =>
    fixture(async (f) => {
        const alias = join(f.root, "alias");
        await symlink("trees", alias);
        await assert.rejects(verify(await f.save(), f.expected, { inputRoot: join(alias, "entries") }), failure);
        const asar = join(f.root, "payload.asar");
        await mkdir(asar);
        await assert.rejects(verify(await f.save(), f.expected, { inputRoot: asar }), failure);
    }));

/**
 * The local Unix-domain socket is used only to produce an inode that is neither a regular file nor a directory, with
 * no TCP, remote address, or any connection traffic; product verification must reject this special file before
 * opening it, and finally closes only the test's own listener.
 */
test("special Unix socket inode is rejected without opening it", async () =>
    fixture(async (f) => {
        const server = createServer(),
            path = join(f.root, "trees/entries/special.sock");
        await new Promise<void>((done, reject) => {
            server.once("error", reject);
            server.listen(path, done);
        });
        try {
            const template = requirePresent(f.inventories.entries.files[0]);
            f.inventories.entries.files.push({ ...template, path: "special.sock" });
            await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
        } finally {
            await new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())));
        }
    }));

/**
 * The source is really rewritten after the held FD read completes, and even if some lstat returns an old snapshot,
 * the final observation must detect the change; the test intercepts only the local fs boundary to arrange a
 * deterministic race and never adds retry logic or a test-only injection hook to the product.
 */
test("source mutation after held read rejects instead of retrying", async () =>
    fixture(async (f) => {
        const input = await f.save(),
            path = join(f.root, "evidence/source-binding.json"),
            original = fs.lstat;
        let calls = 0;
        fs.lstat = (async (...args: Parameters<typeof fs.lstat>) => {
            const result = await original(...args);
            if (String(args[0]) === path && ++calls === 2) await writeFile(path, "changed after read\n");
            return result;
        }) as typeof fs.lstat;
        syncBuiltinESMExports();
        try {
            await assert.rejects(
                verify(input, f.expected, { inputRoot: f.root }),
                (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_SOURCE_CHANGED",
            );
        } finally {
            fs.lstat = original;
            syncBuiltinESMExports();
        }
    }));

test("reference declarations exceed budget before allocating content", async () =>
    fixture(async (f) => {
        f.recipe.node.file.sizeBytes = 2 ** 31 + 1;
        const b = f.seal();
        await assert.rejects(
            verify(b, f.expected, { inputRoot: f.root }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_LIMIT",
        );
    }));

/**
 * The five trees share a forty-thousand-member limit, and an excess total declaration must not be discovered only
 * while scanning the second tree; the test writes only two inventory documents of a few hundred KiB and creates none
 * of the declared forty thousand directories, requiring rejection by the complete declaration rather than a false
 * physical-missing report.
 */
test("combined five-tree entry declarations reject before body traversal", async () =>
    fixture(async (f) => {
        f.inventories.entries.directories = Array.from({ length: 20001 }, (_, i) => `a${i}`);
        f.inventories.execution.directories = Array.from({ length: 20001 }, (_, i) => `b${i}`);
        const input = f.seal();
        for (const kind of ["entries", "execution"] as const)
            for (const ref of [f.recipe[kind].inventory, f.recipe[kind].buildReceipt])
                await writeFile(join(f.root, ref.path), requirePresent(f.data.get(ref.path)));
        await assert.rejects(
            verify(input, f.expected, { inputRoot: f.root }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_LIMIT",
        );
    }));

/**
 * Category limits must be admitted before all trees first read a body, rather than waiting for a package or engine
 * finalization to re-read; here only the declaration is enlarged while keeping real small files, so the distinction
 * between PAYLOAD_LIMIT and a physical length mismatch directly reveals rejection ordering.
 */
for (const [kind, path, limit] of [
    ["dependencies", "node_modules/tsx/package.json", 1024 ** 2],
    ["engine", "package.json", 1024 ** 2],
    ["engine", "package-lock.json", 4 * 1024 ** 2],
    ["engine", "inventory.json", 4 * 1024 ** 2],
    ["engine", "dependencies.json", 4 * 1024 ** 2],
] as const)
    test(`fix1 first tree read enforces ${kind}/${path} category`, async () =>
        fixture(async (f) => {
            requirePresent(f.inventories[kind].files.find((file) => file.path === path)).sizeBytes = limit + 1;
            await assert.rejects(
                verify(await f.save(), f.expected, { inputRoot: f.root }),
                (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_LIMIT",
            );
        }));

/**
 * Large lengths are used only as declarations for the internal production admission component, without creating two
 * forty-MiB files; a source role that appears first and is later consumed as evidence must each count toward the
 * fixed sixty-four MiB, and charges must not be skipped because the path was already read or seen.
 */
test("fix1 source-first evidence admissions consume the cumulative budget", () => {
    const budget = new EvidenceBudget(),
        first = { path: "sources/first.bin", sizeBytes: 40 * 1024 ** 2, sha256: "a".repeat(64) },
        second = { path: "sources/second.bin", sizeBytes: 40 * 1024 ** 2, sha256: "b".repeat(64) };
    budget.admit(first, false);
    budget.admit(first, true);
    budget.admit(second, false);
    assert.throws(
        () => budget.admit(second, true),
        (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_LIMIT",
    );
});

/**
 * A single Ref entering the evidence role multiple times is charged once, the source role itself does not consume
 * evidence budget, and the exact sixty-four-MiB boundary is admissible; adding one more byte must be rejected,
 * preventing a cross-role bypass hidden by changing the limit or double charging.
 */
test("fix1 evidence repeat admissions do not double-charge", () => {
    const budget = new EvidenceBudget(),
        first = { path: "sources/first.bin", sizeBytes: 40 * 1024 ** 2, sha256: "a".repeat(64) },
        rest = { path: "sources/rest.bin", sizeBytes: 24 * 1024 ** 2, sha256: "b".repeat(64) };
    budget.admit({ path: "archives/large.tar.gz", sizeBytes: 2 * 1024 ** 3, sha256: "c".repeat(64) }, false);
    for (let i = 0; i < 4; i++) budget.admit(first, true);
    budget.admit(rest, true);
    assert.throws(
        () => budget.admit({ path: "evidence/last.bin", sizeBytes: 1, sha256: "d".repeat(64) }, true),
        (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_LIMIT",
    );
});

/**
 * A real small file first verifies bytes as the source role, then is re-read several times as evidence, still
 * producing only one successful read record; independently declared charges must not fabricate checkedEvidence or
 * disable the existing same-path digest conflict rejection.
 */
test("fix1 real source evidence reuse preserves exact checked records", async () =>
    fixture(async (f) => {
        const ref = requirePresent(f.recipe.tools[0]).evidence,
            reader = new InputReader(f.root, undefined, []);
        await reader.initialize();
        await reader.ref(ref, false, limits.file);
        await reader.ref(ref);
        await reader.ref(ref);
        assert.equal(reader.checked.size, 1);
        assert.deepEqual(reader.checked.get(ref.path), ref);
        await assert.rejects(
            reader.ref({ ...ref, sha256: "f".repeat(64) }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_RECEIPT_MISMATCH",
        );
        await reader.finish();
    }));
