import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import {
    chmod,
    cp,
    copyFile,
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    realpath,
    rename,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { canonicalBytes } from "@veriq/contracts";
import { ArchiveTransaction } from "../scripts/runtime-payload-transaction.ts";
import { InputReader, sha } from "../scripts/runtime-payload-tree.ts";
import { document, schemas } from "../scripts/runtime-payload-receipts.ts";
import {
    withEntryInputViews,
    type EntryInputOptions,
    type HostBuildObservation,
} from "../scripts/runtime-payload-entries.ts";
import type {
    EntriesReceipt,
    ExecutionReceipt,
    Ref,
    SourceBindingV1,
    TreeInventory,
} from "../scripts/runtime-payload-inputs.ts";

// The bounded CLI manager already provides types through an independent declaration file, and the test reuses only
// the admission and close observation of its real MJS implementation, neither copying the implementation nor
// forging the process settlement path.
import { runBoundedAssetCli } from "../scripts/runtime-assets-ci-process.mjs";

/**
 * The fixture uses only the host build tools declared by the current repository and eight real execution sources;
 * the two entries and workspace modules are written separately, all paths are placed in the caller's private
 * temporary root, and no built entry code is loaded.
 */
const repository = resolve(import.meta.dirname, "../.."),
    producer = "runtime/scripts/runtime-payload-entries.ts",
    config = "runtime/runtime.vite.config.mjs",
    names = [
        "worker",
        "provider",
        "compile-entry",
        "archive",
        "controlled-command",
        "controlled-child",
        "controlled-child-protocol",
        "controlled-child-preload",
    ].map((n) => `${n}.mjs`);

/**
 * Each behavioral case exclusively owns its source, transaction parent directory, and empty build directory, copying
 * real configuration and execution files without modifying host dependencies; the test's outermost layer owns
 * cleanup, so when the production function returns it can still verify that its directory remains.
 */
async function fixture(
    run: (f: {
        root: string;
        sourceRoot: string;
        work: ArchiveTransaction;
        options: EntryInputOptions;
        put(path: string, value: string | Uint8Array): Promise<void>;
    }) => Promise<void>,
    entry = "",
    emitAsset = false,
    extraSources: Record<string, string> = {},
    clientConsumer = false,
) {
    const root = await mkdtemp(join(tmpdir(), "veriq-entry-"));
    await chmod(root, 0o700);
    const sourceRoot = join(root, "source"),
        parent = join(root, "transactions"),
        buildRoot = join(root, "build");
    for (const path of [sourceRoot, parent, buildRoot]) await mkdir(path, { mode: 0o700 });
    const put = async (path: string, value: string | Uint8Array) => {
        await mkdir(dirname(join(sourceRoot, path)), { recursive: true, mode: 0o755 });
        await writeFile(join(sourceRoot, path), value, { mode: 0o644 });
        await chmod(join(sourceRoot, path), 0o644);
    };
    const files: string[] = [
        producer,
        config,
        "pnpm-lock.yaml",
        "package.json",
        "pnpm-workspace.yaml",
        "runtime/package.json",
        "runtime/src/agent/desktop-entry.ts",
        "runtime/src/cli.ts",
        "packages/contracts/package.json",
        "packages/contracts/src/index.ts",
        "packages/contracts/src/transitive.ts",
        "packages/contracts/schemas/test.json",
        ...names.map((name) => `runtime/src/execution/${name}`),
        ...Object.keys(extraSources),
    ];
    await put(producer, await readFile(join(repository, producer)));
    const configBytes = await readFile(join(repository, config), "utf8");
    await put(
        config,
        emitAsset || clientConsumer
            ? configBytes.replace("export default {", "const fixtureConfig = {") +
                  (emitAsset
                      ? '\nfixtureConfig.plugins.unshift({name:"fixture-json-asset", async generateBundle(){' +
                        'this.emitFile({type:"asset",fileName:"assets/schema.json",source:await(await import(' +
                        '"node:fs/promises")).readFile(resolve(sourceRoot,"packages/contracts/schemas/test.json"))});' +
                        "}});\n"
                      : "") +
                  (clientConsumer ? "\nfixtureConfig.build.ssr = false;\n" : "") +
                  "\nexport default fixtureConfig;\n"
            : configBytes,
    );
    await put("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    await put("pnpm-workspace.yaml", "packages:\n  - packages/*\n  - runtime\n");
    await put("package.json", JSON.stringify({ name: "fixture", private: true, type: "module" }));
    await put(
        "runtime/package.json",
        JSON.stringify({
            name: "@veriq/runtime",
            type: "module",
            devDependencies: { vite: "6.4.5" },
        }),
    );
    await put(
        "packages/contracts/package.json",
        JSON.stringify({
            name: "@veriq/contracts",
            version: "1.2.3",
            type: "module",
            exports: "./src/index.ts",
        }),
    );
    await put(
        "packages/contracts/src/index.ts",
        'import schema from "../schemas/test.json"; import { suffix } from "./transitive.js"; export function shared' +
            "(value: string) { return schema.title + value + suffix; }",
    );
    await put("packages/contracts/src/transitive.ts", 'export const suffix: string = "-transitive";');
    await put("packages/contracts/schemas/test.json", '{"title":"bound-schema"}');
    await put(
        "runtime/src/agent/desktop-entry.ts",
        entry ||
            'import { shared } from "@veriq/contracts"; import external from "fixture-external"; console.log(shared(' +
                '"agent"), external);',
    );
    await put("runtime/src/cli.ts", 'import { shared } from "@veriq/contracts"; console.log(shared("cli"));');
    for (const name of names)
        await put(`runtime/src/execution/${name}`, await readFile(join(repository, "runtime/src/execution", name)));
    for (const [path, bytes] of Object.entries(extraSources)) await put(path, bytes);
    await mkdir(join(sourceRoot, "node_modules/@veriq"), { recursive: true });
    await symlink("../../packages/contracts", join(sourceRoot, "node_modules/@veriq/contracts"));
    await mkdir(join(sourceRoot, "runtime/node_modules"), { recursive: true });
    await symlink(
        await realpath(join(repository, "runtime/node_modules/vite")),
        join(sourceRoot, "runtime/node_modules/vite"),
    );
    const refs: Ref[] = [];
    for (const path of files) {
        const bytes = await readFile(join(sourceRoot, path));
        refs.push({ path, sizeBytes: bytes.length, sha256: sha(bytes) });
    }
    const source: SourceBindingV1 = {
        schemaVersion: 1,
        kind: "SOURCE_BINDING",
        commit: "1".repeat(40),
        files: refs,
    };
    const build = {
        commit: source.commit,
        sourceBindingSha256: sha(canonicalBytes(source)),
        pnpmLockSha256: requirePresent(refs.find((f) => f.path === "pnpm-lock.yaml")).sha256,
        target: { platform: "darwin" as const, arch: "arm64" as const },
        producer: requirePresent(refs.find((f) => f.path === producer)),
        config: requirePresent(refs.find((f) => f.path === config)),
    };
    const options: EntryInputOptions = {
        source,
        entries: { ...build, toolNames: ["node", "vite"] },
        execution: { ...build, config: build.producer, toolNames: ["node"] },
        buildRoot,
        hostBuild: {
            executable: process.execPath,
            viteCli: join(sourceRoot, "runtime/node_modules/vite/bin/vite.js"),
            timeoutMs: 30000,
            run: runBoundedAssetCli,
        },
    };
    const work = new ArchiveTransaction(sourceRoot, parent, "entry-fixture", undefined, "work");
    await work.initialize();
    try {
        await run({ root, sourceRoot, work, options, put });
    } finally {
        await work.cleanup();
        await rm(root, { recursive: true, force: true });
    }
}

/**
 * The tool permission regression copies real Vite into the fixture's own directory and borrows only existing
 * dependency resolution; changing the permissions of the three qualification files does not touch the host
 * installation, and the test still runs the real CLI and reads final command evidence, ensuring it passes through
 * the actual file identity gate.
 */
async function privateVite(root: string, sourceRoot: string, mode: number) {
    const installed = await realpath(join(repository, "runtime/node_modules/vite")),
        owned = join(root, "host-tools/vite"),
        linked = join(sourceRoot, "runtime/node_modules/vite"),
        paths = ["bin/vite.js", "dist/node/index.js", "package.json"];
    await cp(installed, owned, { recursive: true });
    await symlink(dirname(installed), join(root, "host-tools/node_modules"));
    await rm(linked);
    await symlink(owned, linked);
    for (const path of paths) await chmod(join(owned, path), mode);
    const fixed = await realpath(owned);
    return paths.map((path) => join(fixed, path));
}

/**
 * Real Node source fallback triggers the old client asset transformation through three execution-module URLs, and
 * the adjacent import also verifies the ordinary module closure; the independent execution tree still keeps eight
 * original sources, and the workspace embedding, ordinary external packages, data assets, and final observation
 * digests must all pass the original producer's verification before entering the consume callback.
 */
test("real host Node consumer preserves execution URLs and strict independent trees", async () =>
    fixture(
        async ({ sourceRoot, work, options }) => {
            const original = options.hostBuild.run;
            let declared: { sources: string[]; outputs: (Ref & { kind: string })[] } | undefined;
            const modified = {
                ...options,
                hostBuild: {
                    ...options.hostBuild,
                    run: async (invocation: Parameters<typeof original>[0]) => {
                        const result = await original(invocation);
                        assert.equal(result.admitted, true);
                        assert.equal(result.closeConfirmed, true);
                        assert.equal(result.exit, 0);
                        declared = JSON.parse(
                            await readFile(join(options.buildRoot, ".veriq-entry-trace.json"), "utf8"),
                        );
                        assert(declared);
                        for (const output of declared.outputs) {
                            const bytes = await readFile(join(options.buildRoot, output.path));
                            assert.equal(bytes.length, output.sizeBytes, output.path);
                            assert.equal(sha(bytes), output.sha256, output.path);
                        }
                        return result;
                    },
                },
            };
            let consumed = false;
            await withEntryInputViews(work, modified, async (inputRoot, trees) => {
                assert(declared);
                for (const path of [
                    "runtime/src/execution/paths.ts",
                    "runtime/src/execution/fallback-label.ts",
                    "packages/contracts/src/index.ts",
                    "packages/contracts/src/transitive.ts",
                    "packages/contracts/schemas/test.json",
                ])
                    assert(declared.sources.includes(path), path);
                const reader = new InputReader(inputRoot, undefined, ["entries", "execution"]);
                await reader.initialize();
                const entries = await document<EntriesReceipt>(reader, trees.entries.buildReceipt, schemas.entries),
                    execution = await document<ExecutionReceipt>(
                        reader,
                        trees.execution.buildReceipt,
                        schemas.execution,
                    );
                assert.deepEqual(entries.entrypoints, { agent: "agent.js", cli: "cli.js" });
                assert(entries.embeddedWorkspaces.some((workspace) => workspace.name === "@veriq/contracts"));
                const imports = entries.outputs.flatMap((output) => output.imports);
                assert(imports.some((edge) => edge.specifier === "fixture-external"));
                assert(imports.every((edge) => !edge.specifier.startsWith("@veriq/")));
                assert.deepEqual(
                    entries.outputs.filter((output) => output.kind === "asset"),
                    [{ path: "assets/schema.json", kind: "asset", imports: [] }],
                );
                assert.equal(
                    await readFile(join(inputRoot, "entries/assets/schema.json"), "utf8"),
                    '{"title":"bound-schema"}',
                );
                const agent = await readFile(join(inputRoot, "entries/agent.js"), "utf8");
                for (const name of ["worker", "provider", "controlled-child-preload"])
                    assert(agent.includes(`new URL("./${name}.mjs", import.meta.url)`), name);
                assert.deepEqual(execution.members.map((member) => member.path).sort(), [...names].sort());
                for (const member of execution.members) {
                    const bytes = await readFile(join(sourceRoot, member.sourcePath));
                    assert.equal(sha(bytes), member.sha256);
                    assert.deepEqual(await readFile(join(inputRoot, "execution", member.path)), bytes);
                }
                for (const kind of ["entries", "execution"] as const) {
                    const inventory = await document<TreeInventory>(reader, trees[kind].inventory, schemas.inventory);
                    await reader.tree(trees[kind], inventory, kind);
                }
                await reader.finish();
                await work.audit();
                consumed = true;
            });
            assert.equal(consumed, true);
        },
        'import { shared } from "@veriq/contracts"; import external from "fixture-external"; ' +
            'import { fallbacks } from "../../../runtime/src/execution/paths.js"; ' +
            'console.log(shared("agent"), external, fallbacks);',
        true,
        {
            "runtime/src/execution/paths.ts":
                'import { label } from "./fallback-label.js"; export const fallbacks = [label, ' +
                'new URL("./worker.mjs", import.meta.url), new URL("./provider.mjs", import.meta.url), ' +
                'new URL("./controlled-child-preload.mjs", import.meta.url)];',
            "runtime/src/execution/fallback-label.ts": 'export const label: string = "source-only";',
        },
    ));

/**
 * Only this regression explicitly uses a client consumer to trigger the real local lazy-load preload rewrite, and the
 * compiler declaration digest must match the independent disk read after close. The variable import also retains the
 * runtime dynamic edge; the test only builds and checks artifacts, without executing an entry or borrowing host
 * target-platform eligibility.
 */
test("real host Vite observes final local dynamic import bytes before strict intake", async () =>
    fixture(
        async ({ work, options }) => {
            const original = options.hostBuild.run;
            let declared: { sources: string[]; outputs: (Ref & { kind: string })[] } | undefined;
            const modified = {
                ...options,
                hostBuild: {
                    ...options.hostBuild,
                    run: async (invocation: Parameters<typeof original>[0]) => {
                        const result = await original(invocation);
                        assert.equal(result.admitted, true);
                        assert.equal(result.closeConfirmed, true);
                        assert.equal(result.exit, 0);
                        declared = JSON.parse(
                            await readFile(join(options.buildRoot, ".veriq-entry-trace.json"), "utf8"),
                        );
                        assert(declared);
                        assert(declared.sources.includes("runtime/src/agent/lazy.ts"));
                        assert(declared.outputs.some((output) => output.kind === "chunk" && /lazy-/.test(output.path)));
                        for (const output of declared.outputs) {
                            const bytes = await readFile(join(options.buildRoot, output.path));
                            assert.equal(bytes.includes(Buffer.from("__VITE_PRELOAD__")), false);
                            assert.deepEqual(
                                { sizeBytes: output.sizeBytes, sha256: output.sha256 },
                                { sizeBytes: bytes.length, sha256: sha(bytes) },
                                output.path,
                            );
                        }
                        return result;
                    },
                },
            };
            let consumed = false;
            await withEntryInputViews(work, modified, async (inputRoot, trees) => {
                assert(declared);
                const reader = new InputReader(inputRoot, undefined, ["entries", "execution"]);
                await reader.initialize();
                const receipt = await document<EntriesReceipt>(reader, trees.entries.buildReceipt, schemas.entries),
                    inventory = await document<TreeInventory>(reader, trees.entries.inventory, schemas.inventory);
                await reader.tree(trees.entries, inventory, "entries");
                for (const output of declared.outputs) {
                    const file = inventory.files.find((file) => file.path === output.path);
                    assert(file);
                    assert.equal(file.sizeBytes, output.sizeBytes);
                    assert.equal(file.sha256, output.sha256);
                    assert.equal(receipt.outputs.find((file) => file.path === output.path)?.kind, output.kind);
                }
                await reader.finish();
                await work.audit();
                consumed = true;
            });
            assert.equal(consumed, true);
            // Request transaction cleanup only after consumption and the final audit succeed, while verifying that
            // the staging root has disappeared, avoiding mistaking callback return for proof of descriptor closure
            // and directory reclamation.
            assert.equal(await work.cleanup(), "CONFIRMED");
            await assert.rejects(lstat(work.scratch), { code: "ENOENT" });
        },
        'import { shared } from "@veriq/contracts"; console.log(shared("agent")); ' +
            'async function load(name: string) { return [await import("./lazy.js"), await import(name)]; } ' +
            'console.log(load("fixture-external"));',
        false,
        { "runtime/src/agent/lazy.ts": 'export const lazy: string = "local-lazy";' },
        true,
    ));

test("real host tool qualification preserves private executable mode", async () =>
    fixture(async ({ root, sourceRoot, work, options }) => {
        const paths = await privateVite(root, sourceRoot, 0o700);
        await withEntryInputViews(work, options, async (inputRoot, trees) => {
            const reader = new InputReader(inputRoot, undefined, ["entries", "execution"]);
            await reader.initialize();
            const receipt = await document<EntriesReceipt>(reader, trees.entries.buildReceipt, schemas.entries);
            const command = JSON.parse((await reader.ref(receipt.build.commandEvidence, true)).toString());
            assert.equal(command.observation.exit, 0);
            assert.equal(command.observation.closeConfirmed, true);
            const files = command.tools.find((tool: { name: string }) => tool.name === "vite").files;
            assert.equal(files.length, 3);
            for (const path of paths) {
                const file = files.find((file: { path: string }) => file.path === path);
                assert.equal(file.mode, 0o700);
                assert.equal(file.sha256, sha(await readFile(path)));
                assert.equal(Number((await lstat(path)).mode & 0o7777), 0o700);
            }
            await reader.finish();
        });
    }));

/**
 * The new private executable mode of tool files must not expand into a general execute-permission mask, and
 * dangerous write permissions and special bits must still be rejected while the real host action count is zero; a
 * read-only private execute mode that has not been observed as required also keeps the existing rejection behavior.
 */
for (const mode of [0o500, 0o770, 0o777, 0o1700, 0o2700, 0o4700])
    test(`host tool rejects unapproved mode ${mode.toString(8)} before build`, async () =>
        fixture(async ({ root, sourceRoot, work, options }) => {
            await privateVite(root, sourceRoot, mode);
            let invoked = false;
            const modified = {
                ...options,
                hostBuild: {
                    ...options.hostBuild,
                    run: async () => {
                        invoked = true;
                        throw new Error("unexpected host build");
                    },
                },
            };
            await assert.rejects(
                withEntryInputViews(work, modified, async () => assert.fail("consumer called")),
                /PAYLOAD_LIMIT/,
            );
            assert.equal(invoked, false);
        }));

/**
 * Private execute permission changes only mode admission, and the tool package's name and bound version must still
 * really match; these cases write wrong metadata into an owned copy, confirming that the host build did not start and
 * that passing a file permission check does not skip tool role validation.
 */
for (const patch of [{ name: "unexpected-tool" }, { version: "0.0.0" }])
    test(`private host tool rejects wrong metadata ${JSON.stringify(patch)}`, async () =>
        fixture(async ({ root, sourceRoot, work, options }) => {
            const paths = await privateVite(root, sourceRoot, 0o700),
                manifest = paths[2];
            assert(manifest);
            const pkg = JSON.parse(await readFile(manifest, "utf8"));
            await writeFile(manifest, JSON.stringify({ ...pkg, ...patch }));
            let invoked = false;
            await assert.rejects(
                withEntryInputViews(
                    work,
                    {
                        ...options,
                        hostBuild: {
                            ...options.hostBuild,
                            run: async () => {
                                invoked = true;
                                throw new Error("unexpected host build");
                            },
                        },
                    },
                    async () => assert.fail("consumer called"),
                ),
                /PAYLOAD_RECEIPT_MISMATCH/,
            );
            assert.equal(invoked, false);
        }));

/**
 * Passing the private execute mode at the tool's first read does not exempt later identity re-verification; after the
 * real build closes, changing the mode to another allowed value must still be rejected, preventing a check of only
 * the final mode set that loses the file identity observed earlier.
 */
test("private host tool rejects identity change after real build", async () =>
    fixture(async ({ root, sourceRoot, work, options }) => {
        const paths = await privateVite(root, sourceRoot, 0o700),
            cli = paths[0],
            original = options.hostBuild.run;
        assert(cli);
        let changed = false;
        await assert.rejects(
            withEntryInputViews(
                work,
                {
                    ...options,
                    hostBuild: {
                        ...options.hostBuild,
                        run: async (invocation) => {
                            const result = await original(invocation);
                            assert.equal(result.exit, 0);
                            assert.equal(result.closeConfirmed, true);
                            await chmod(cli, 0o600);
                            changed = true;
                            return result;
                        },
                    },
                },
                async () => undefined,
            ),
            /PAYLOAD_SOURCE_CHANGED/,
        );
        assert.equal(changed, true);
    }));

/**
 * The success case uses a real Vite shared chunk and JSON import to verify the original path snapshot, complete
 * inventory, and strict mode, while an independent reader re-reads all documents and trees during the callback, and
 * after return confirms the directory is still owned by the external caller.
 */
test("real host Vite creates live strict entry and exact unchanged execution views", async () =>
    fixture(async ({ work, options, sourceRoot }) => {
        const result = await withEntryInputViews(work, options, async (inputRoot, trees) => {
            assert.equal(inputRoot, join(work.scratch, "views"));
            assert.equal(trees.entries.root, "entries");
            assert.equal(trees.execution.root, "execution");
            const reader = new InputReader(inputRoot, undefined, ["entries", "execution"]);
            await reader.initialize();
            for (const ref of options.source.files) {
                await reader.ref(ref, false, 2 * 1024 ** 3, false);
                assert.equal(Number((await lstat(join(inputRoot, ref.path))).mode & 0o777), 0o644);
            }
            const entries = await document<EntriesReceipt>(reader, trees.entries.buildReceipt, schemas.entries);
            const execution = await document<ExecutionReceipt>(reader, trees.execution.buildReceipt, schemas.execution);
            const command = JSON.parse((await reader.ref(entries.build.commandEvidence, true)).toString());
            assert.equal(command.operation, "VITE_BUILD");
            assert.equal(command.observation.admitted, true);
            assert.equal(command.observation.closeConfirmed, true);
            assert.equal(command.observation.exit, 0);
            assert.equal(command.observation.signal, null);
            assert.equal(command.observation.error, null);
            assert.equal(command.observation.timedOut, false);
            assert.equal(command.observation.truncated, false);
            assert.equal(command.invocation.executable, await realpath(process.execPath));
            assert.equal(command.invocation.cwd, join(sourceRoot, "runtime"));
            assert.equal(command.host.platform, process.platform);
            assert(command.started <= command.finished);
            assert.deepEqual(
                command.tools.map((tool: { name: string }) => tool.name),
                ["node", "vite"],
            );
            assert.equal(command.tools[1].version, "6.4.5");
            assert.equal(command.tools[1].files.length, 3);
            await reader.ref(command.observation.stdout);
            await reader.ref(command.observation.stderr);
            const copied = JSON.parse((await reader.ref(execution.build.commandEvidence, true)).toString());
            assert.equal(copied.operation, "IN_PROCESS_SOURCE_COPY");
            assert.equal(copied.host.pid, process.pid);
            assert.equal("exit" in copied, false);
            assert.deepEqual(entries.entrypoints, { agent: "agent.js", cli: "cli.js" });
            assert(entries.outputs.some((o) => o.kind === "chunk"));
            assert(
                entries.outputs.some((o) =>
                    o.imports.some((i) => i.specifier === "fixture-external" && i.target === "fixture-external"),
                ),
            );
            assert.deepEqual(entries.embeddedWorkspaces, [
                {
                    name: "@veriq/contracts",
                    version: "1.2.3",
                    sourcePaths: [
                        "packages/contracts/schemas/test.json",
                        "packages/contracts/src/index.ts",
                        "packages/contracts/src/transitive.ts",
                    ],
                },
            ]);
            for (const kind of ["entries", "execution"] as const) {
                const inventory = await document<TreeInventory>(reader, trees[kind].inventory, schemas.inventory);
                await reader.tree(trees[kind], inventory, kind);
                assert.deepEqual(inventory.links, []);
                assert(inventory.files.every((f) => f.mode === 0o644));
                await reader.ref((kind === "entries" ? entries : execution).build.commandEvidence);
            }
            assert.deepEqual(execution.members.map((m) => m.path).sort(), [...names].sort());
            for (const member of execution.members) {
                const original = await readFile(join(sourceRoot, member.sourcePath));
                assert.equal(sha(original), member.sha256);
                assert.deepEqual(await readFile(join(inputRoot, "execution", member.path)), original);
            }
            await reader.finish();
            await work.audit();
            return 73;
        });
        assert.equal(result, 73);
        assert((await lstat(join(work.scratch, "views/entries/agent.js"))).isFile());
        assert.equal(work.committed, false);
    }));

/**
 * Source and lock changes occur at the boundary after the producer has observed sources and the real build has just
 * closed, and byte changes must not be ignored through an old Ref or a successful exit; here the real files are
 * changed directly, and whether the callback ran is verified by an external variable.
 */
for (const path of ["pnpm-lock.yaml", "packages/contracts/src/transitive.ts", "packages/contracts/schemas/test.json"])
    test(`source mutation after build rejects ${path}`, async () =>
        fixture(async ({ options, work, put }) => {
            const original = options.hostBuild.run;
            let mutated = false;
            const modified = {
                ...options,
                hostBuild: {
                    ...options.hostBuild,
                    run: async (invocation: Parameters<typeof original>[0]) => {
                        const result = await original(invocation);
                        assert.equal(result.exit, 0);
                        await put(path, "changed");
                        mutated = true;
                        return result;
                    },
                },
            };
            let consumed = false;
            await assert.rejects(
                withEntryInputViews(work, modified, async () => {
                    consumed = true;
                }),
            );
            assert.equal(consumed, false);
            assert.equal(mutated, true);
        }));

/**
 * When the caller mutates arrays and scalars after the first wait, this may affect only the original object it holds,
 * and the snapshotted build policy and action identity must keep their original values; the test mutates the source
 * array and target architecture when the real host action starts and checks the final receipt.
 */
test("caller metadata and action are snapshotted before first await", async () =>
    fixture(async ({ options, work }) => {
        const original = options.hostBuild.run;
        const copied = {
            ...options,
            source: { ...options.source, files: [...options.source.files] },
            entries: { ...options.entries, target: { ...options.entries.target } },
            hostBuild: { ...options.hostBuild, run: original },
        };
        const pending = withEntryInputViews(work, copied, async (inputRoot, trees) => {
            const reader = new InputReader(inputRoot, undefined, ["entries", "execution"]);
            await reader.initialize();
            const receipt = await document<EntriesReceipt>(reader, trees.entries.buildReceipt, schemas.entries);
            assert.equal(receipt.build.target.arch, "arm64");
            await reader.finish();
        });
        copied.source.files.length = 0;
        copied.entries.target.arch = "x64";
        copied.hostBuild.run = async () => {
            throw new Error("late action");
        };
        await pending;
    }));

/**
 * Two real renames through a confirmed-nonexistent intermediate name leave a different actual directory spelling
 * from the build observation even on a case-insensitive volume, while the original observed bytes remain unchanged.
 */
async function mismatchEntryCase(root: string) {
    const tracePath = join(root, ".veriq-entry-trace.json"),
        traceBytes = await readFile(tracePath, "utf8"),
        trace = JSON.parse(traceBytes),
        intermediate = "case-fixture-intermediate.js",
        before = await readdir(root);
    assert.deepEqual(
        trace.outputs
            .filter((output: { path: string }) => output.path.toLowerCase() === "agent.js")
            .map((output: { path: string }) => output.path),
        ["agent.js"],
    );
    assert.deepEqual(
        before.filter((name) => name.toLowerCase() === "agent.js"),
        ["agent.js"],
    );
    assert.equal(before.includes(intermediate), false);
    await rename(join(root, "agent.js"), join(root, intermediate));
    const between = await readdir(root);
    assert.equal(between.includes(intermediate), true);
    assert.deepEqual(
        between.filter((name) => name.toLowerCase() === "agent.js"),
        [],
    );
    await rename(join(root, intermediate), join(root, "Agent.js"));
    const after = await readdir(root);
    assert.deepEqual(
        after.filter((name) => name.toLowerCase() === "agent.js"),
        ["Agent.js"],
    );
    assert.equal(after.includes(intermediate), false);
    assert.equal(await readFile(tracePath, "utf8"), traceBytes);
}

/**
 * Post-tamper cases retain the real Vite build and real close and change only the on-disk output or internal
 * observation before observation; missing chunks, extra files, links, and case conflicts all reject consumption, and
 * hidden imports use a real extra asset and the corresponding internal observation.
 */
for (const mutation of [
    "missing-entry",
    "missing-chunk",
    "extra",
    "link",
    "case",
    "case-mismatch",
    "trace-case-collision",
    "hidden-asset",
    "asset-import",
    "modified-entry",
    "unbundled-workspace",
    "escape",
    "empty-directory",
])
    test(`settled output rejects ${mutation}`, async () =>
        fixture(async ({ options, work }) => {
            const original = options.hostBuild.run;
            let mutated = false;
            let expectedCaseCode = mutation === "case-mismatch" ? "PAYLOAD_TREE_MISMATCH" : "PAYLOAD_COLLISION";
            const modified = {
                ...options,
                hostBuild: {
                    ...options.hostBuild,
                    run: async (invocation: Parameters<typeof original>[0]) => {
                        const result = await original(invocation);
                        assert.equal(result.exit, 0);
                        const root = options.buildRoot;
                        if (mutation === "missing-entry") await rm(join(root, "agent.js"));
                        if (mutation === "missing-chunk") {
                            const chunks = await readdir(join(root, "chunks"));
                            await rm(join(root, "chunks", requirePresent(chunks[0])));
                        }
                        if (mutation === "extra") await writeFile(join(root, "extra.json"), "{}");
                        if (mutation === "link") {
                            await rm(join(root, "agent.js"));
                            await symlink("cli.js", join(root, "agent.js"));
                        }
                        if (mutation === "case") {
                            const trace = JSON.parse(await readFile(join(root, ".veriq-entry-trace.json"), "utf8"));
                            assert.deepEqual(
                                trace.outputs
                                    .filter((output: { path: string }) => output.path.toLowerCase() === "agent.js")
                                    .map((output: { path: string }) => output.path),
                                ["agent.js"],
                            );
                            await copyFile(join(root, "agent.js"), join(root, "Agent.js"));
                            const pair = (await readdir(root)).filter((name) => name.toLowerCase() === "agent.js"),
                                lower = await lstat(join(root, "agent.js"), { bigint: true }),
                                upper = await lstat(join(root, "Agent.js"), { bigint: true });
                            // Directory spelling and file identity together determine collision or aliasing, and the
                            // test branch uses only disk facts without reading the product's rejection result.
                            if (pair.length === 2) {
                                assert.deepEqual(pair.sort(), ["Agent.js", "agent.js"]);
                                assert.notDeepEqual([lower.dev, lower.ino], [upper.dev, upper.ino]);
                            } else {
                                assert.deepEqual(pair, ["agent.js"]);
                                assert.deepEqual([lower.dev, lower.ino], [upper.dev, upper.ino]);
                                await mismatchEntryCase(root);
                                expectedCaseCode = "PAYLOAD_TREE_MISMATCH";
                            }
                        }
                        if (mutation === "case-mismatch") await mismatchEntryCase(root);
                        if (mutation === "trace-case-collision") {
                            const tracePath = join(root, ".veriq-entry-trace.json"),
                                trace = JSON.parse(await readFile(tracePath, "utf8")),
                                agent = trace.outputs.find((output: { path: string }) => output.path === "agent.js");
                            assert.ok(agent);
                            assert.deepEqual(
                                (await readdir(root)).filter((name) => name.toLowerCase() === "agent.js"),
                                ["agent.js"],
                            );
                            trace.outputs.push({ ...agent, path: "Agent.js" });
                            assert.deepEqual(
                                trace.outputs
                                    .filter((output: { path: string }) => output.path.toLowerCase() === "agent.js")
                                    .map((output: { path: string }) => output.path)
                                    .sort(),
                                ["Agent.js", "agent.js"],
                            );
                            await writeFile(tracePath, JSON.stringify(trace));
                        }
                        if (mutation === "modified-entry")
                            await writeFile(join(root, "agent.js"), "console.log('changed');");
                        if (mutation === "empty-directory") await mkdir(join(root, "empty"));
                        if (mutation === "escape" || mutation === "unbundled-workspace") {
                            const tracePath = join(root, ".veriq-entry-trace.json"),
                                trace = JSON.parse(await readFile(tracePath, "utf8"));
                            if (mutation === "escape") trace.outputs[0].path = "../escaped.js";
                            else {
                                const bytes = Buffer.from('import "@veriq/unbundled";');
                                await writeFile(join(root, "agent.js"), bytes);
                                Object.assign(
                                    trace.outputs.find((output: { path: string }) => output.path === "agent.js"),
                                    { sizeBytes: bytes.length, sha256: sha(bytes) },
                                );
                            }
                            await writeFile(tracePath, JSON.stringify(trace));
                        }
                        if (mutation === "hidden-asset" || mutation === "asset-import") {
                            const bytes = Buffer.from(
                                mutation === "hidden-asset" ? 'import "electron";' : 'import "node:path";',
                            );
                            await writeFile(join(root, "hidden.js"), bytes);
                            const tracePath = join(root, ".veriq-entry-trace.json");
                            const trace = JSON.parse(await readFile(tracePath, "utf8"));
                            trace.outputs.push({
                                path: "hidden.js",
                                kind: "asset",
                                sizeBytes: bytes.length,
                                sha256: sha(bytes),
                            });
                            await writeFile(tracePath, JSON.stringify(trace));
                        }
                        mutated = true;
                        return result;
                    },
                },
            };
            let consumed = false;
            const pending = withEntryInputViews(work, modified, async () => {
                consumed = true;
            });
            if (["case", "case-mismatch", "trace-case-collision"].includes(mutation))
                await assert.rejects(
                    pending,
                    (error: unknown) =>
                        !!error && typeof error === "object" && "code" in error && error.code === expectedCaseCode,
                );
            else await assert.rejects(pending);
            assert.equal(consumed, false);
            assert.equal(mutated, true);
        }));

/**
 * An ordinary JSON import is usually embedded by Vite into a shared module, and another fixture-only plugin emits a
 * real JSON asset to cover the asset inventory boundary; its config and the original JSON are both bound to sources
 * first, a missing asset must be rejected before consumption, and it must not be claimed that every schema lands on
 * disk.
 */
for (const missing of [false, true])
    test(`real emitted JSON asset is complete: missing=${missing}`, async () =>
        fixture(
            async ({ options, work }) => {
                const original = options.hostBuild.run;
                let built = false,
                    consumed = false;
                const modified = {
                    ...options,
                    hostBuild: {
                        ...options.hostBuild,
                        run: async (invocation: Parameters<typeof original>[0]) => {
                            const result = await original(invocation);
                            assert.equal(result.exit, 0);
                            built = true;
                            if (missing) await rm(join(options.buildRoot, "assets/schema.json"));
                            return result;
                        },
                    },
                };
                const pending = withEntryInputViews(work, modified, async (inputRoot, trees) => {
                    consumed = true;
                    const reader = new InputReader(inputRoot, undefined, ["entries", "execution"]);
                    await reader.initialize();
                    const receipt = await document<EntriesReceipt>(reader, trees.entries.buildReceipt, schemas.entries);
                    assert.deepEqual(
                        receipt.outputs.find((output) => output.path === "assets/schema.json"),
                        { path: "assets/schema.json", kind: "asset", imports: [] },
                    );
                    assert.equal(
                        await readFile(join(inputRoot, "entries/assets/schema.json"), "utf8"),
                        '{"title":"bound-schema"}',
                    );
                    await reader.finish();
                });
                if (missing) await assert.rejects(pending);
                else await pending;
                assert.equal(built, true);
                assert.equal(consumed, !missing);
            },
            "",
            true,
        ));

/**
 * The close-unknown case comes from a host action that has really executed and settled, then conservatively
 * downgrades its close fact and replaces the build root with a non-traversable link; it must report INCOMPLETE first
 * and must not overwrite the original failure or attempt to clean the directory after scanning that path.
 */
test("unknown close prevents output observation and preserves scratch", async () =>
    fixture(async ({ options, work }) => {
        const original = options.hostBuild.run;
        const modified = {
            ...options,
            hostBuild: {
                ...options.hostBuild,
                run: async (invocation: Parameters<typeof original>[0]): Promise<HostBuildObservation> => {
                    const result = await original(invocation);
                    assert.equal(result.exit, 0);
                    await rm(options.buildRoot, { recursive: true });
                    await symlink("missing-output-root", options.buildRoot);
                    return { ...result, closeConfirmed: false, error: "OBSERVED_CLOSE_UNKNOWN" };
                },
            },
        };
        await assert.rejects(
            withEntryInputViews(work, modified, async () => assert.fail("consumer called")),
            (error: unknown) =>
                !!error &&
                typeof error === "object" &&
                "cleanup" in error &&
                error.cleanup === "INCOMPLETE" &&
                "causeCode" in error &&
                error.causeCode === "OBSERVED_CLOSE_UNKNOWN",
        );
        assert((await lstat(options.buildRoot)).isSymbolicLink());
        assert.deepEqual(await readdir(join(work.scratch, "views")), []);
    }));

/**
 * A real build failure and a forbidden Electron external import verify the process and graph rejection points
 * respectively, and input source stays parseable so a missing dependency does not pose as a policy test; the producer
 * must not call the consume callback on either failure path.
 */
for (const [name, entry] of [
    ["build failure", "export const broken = ;"],
    ["electron external", 'import electron from "electron"; console.log(electron);'],
    ["bare builtin", 'import fs from "fs"; console.log(fs);'],
])
    test(`rejects ${name}`, async () =>
        fixture(async ({ options, work }) => {
            const original = options.hostBuild.run;
            let observed: HostBuildObservation | undefined;
            const modified = {
                ...options,
                hostBuild: {
                    ...options.hostBuild,
                    run: async (invocation: Parameters<typeof original>[0]) => {
                        observed = await original(invocation);
                        return observed;
                    },
                },
            };
            await assert.rejects(
                withEntryInputViews(work, modified, async () => assert.fail("consumer called")),
                (error: unknown) =>
                    !!error &&
                    typeof error === "object" &&
                    "code" in error &&
                    error.code === (name === "build failure" ? "PAYLOAD_IO" : "PAYLOAD_GRAPH_MISMATCH"),
            );
            assert.equal(observed?.admitted, true);
            assert.equal(observed?.closeConfirmed, true);
            assert.equal(observed?.exit, name === "build failure" ? 1 : 0);
            if (name === "build failure") assert(observed.stderr.length > 0);
        }, entry));

/**
 * The independent entry must not introduce another product through an already bound source. Real Vite compilation
 * observes it, confirming the rejection is caused by module ownership.
 */
test("independent Vite entry refuses a bound Desktop source", async () =>
    fixture(
        async ({ options, work }) => {
            const run = options.hostBuild.run;
            const modified = {
                ...options,
                hostBuild: {
                    ...options.hostBuild,
                    run: async (invocation: Parameters<typeof run>[0]) => {
                        const result = await run(invocation);
                        assert.equal(result.exit, 1);
                        assert.match(result.stderr.toString(), /Unbound entry input/);
                        return result;
                    },
                },
            };
            await assert.rejects(
                withEntryInputViews(work, modified, async () => assert.fail("consumer called")),
                { code: "PAYLOAD_IO" },
            );
        },
        'import { value } from "../../../desktop/src/private.ts"; console.log(value);',
        false,
        { "desktop/src/private.ts": 'export const value = "desktop private module";' },
    ));

/**
 * A real workspace module not listed in the source bindings cannot obtain a legitimate source identity from a
 * readable path even if host Vite can still resolve it successfully; the case removes only the binding and recomputes
 * the existing build header, keeping the real module file present to trigger source-coverage rejection independently.
 */
test("resolved workspace source absent from SourceBinding is rejected", async () =>
    fixture(async ({ options, work }) => {
        const source = {
                ...options.source,
                files: options.source.files.filter((ref) => ref.path !== "packages/contracts/src/transitive.ts"),
            },
            binding = sha(canonicalBytes(source)),
            original = options.hostBuild.run;
        let built = false;
        const modified = {
            ...options,
            source,
            entries: { ...options.entries, sourceBindingSha256: binding },
            execution: { ...options.execution, sourceBindingSha256: binding },
            hostBuild: {
                ...options.hostBuild,
                run: async (invocation: Parameters<typeof original>[0]) => {
                    const result = await original(invocation);
                    assert.equal(result.exit, 0);
                    built = true;
                    return result;
                },
            },
        };
        await assert.rejects(withEntryInputViews(work, modified, async () => assert.fail("consumer called")));
        assert.equal(built, true);
    }));

/**
 * The nearest physical manifest in the actual workspace still participates in real Vite export resolution even if it
 * is not listed in the bindings, and a farther binding decoy must not replace its name and version; the two decoys
 * verify that both silently dropped ownership and wrong ownership are rejected after a real successful build.
 */
for (const name of ["fixture-decoy", "@veriq/decoy"])
    test(`actual nearest workspace manifest rejects farther bound decoy ${name}`, async () =>
        fixture(async ({ options, work, sourceRoot, put }) => {
            const path = "packages/package.json",
                bytes = Buffer.from(JSON.stringify({ name, version: "9.9.9", type: "module" }));
            await put(path, bytes);
            assert((await lstat(join(sourceRoot, "packages/contracts/package.json"))).isFile());
            const source = {
                    ...options.source,
                    files: [
                        ...options.source.files.filter((ref) => ref.path !== "packages/contracts/package.json"),
                        { path, sizeBytes: bytes.length, sha256: sha(bytes) },
                    ],
                },
                sourceBindingSha256 = sha(canonicalBytes(source)),
                original = options.hostBuild.run;
            let built = false,
                consumed = false;
            const modified = {
                ...options,
                source,
                entries: { ...options.entries, sourceBindingSha256 },
                execution: { ...options.execution, sourceBindingSha256 },
                hostBuild: {
                    ...options.hostBuild,
                    run: async (invocation: Parameters<typeof original>[0]) => {
                        const result = await original(invocation);
                        assert.equal(result.admitted, true);
                        assert.equal(result.closeConfirmed, true);
                        assert.equal(result.exit, 0);
                        built = true;
                        return result;
                    },
                },
            };
            await assert.rejects(
                withEntryInputViews(work, modified, async () => {
                    consumed = true;
                }),
                (error: unknown) =>
                    !!error &&
                    typeof error === "object" &&
                    "code" in error &&
                    error.code === "PAYLOAD_RECEIPT_MISMATCH",
            );
            assert.equal(built, true);
            assert.equal(consumed, false);
        }));

/**
 * The fixed views namespace must be reserved by portable rules even on a case-sensitive host, and the case-varied
 * pair case keeps the real source file and correct build binding; rejection must happen before the host action and
 * consumption, and must not be satisfied by a later build error by chance.
 */
for (const prefix of ["entries", "Entries", "execution", "ExEcUtIoN", "input-evidence", "INPUT-EVIDENCE"])
    test(`reserved view namespace rejects before host action: ${prefix}`, async () =>
        fixture(async ({ options, work, put }) => {
            const path = `${prefix}/extra.ts`,
                bytes = Buffer.from("export const reserved = true;");
            await put(path, bytes);
            const source = {
                    ...options.source,
                    files: [...options.source.files, { path, sizeBytes: bytes.length, sha256: sha(bytes) }],
                },
                sourceBindingSha256 = sha(canonicalBytes(source)),
                original = options.hostBuild.run;
            let admitted = false,
                consumed = false;
            const modified = {
                ...options,
                source,
                entries: { ...options.entries, sourceBindingSha256 },
                execution: { ...options.execution, sourceBindingSha256 },
                hostBuild: {
                    ...options.hostBuild,
                    run: async (invocation: Parameters<typeof original>[0]) => {
                        admitted = true;
                        return original(invocation);
                    },
                },
            };
            await assert.rejects(
                withEntryInputViews(work, modified, async () => {
                    consumed = true;
                }),
                (error: unknown) =>
                    !!error && typeof error === "object" && "code" in error && error.code === "PAYLOAD_PATH",
            );
            assert.equal(admitted, false);
            assert.equal(consumed, false);
        }));

/**
 * Build directory admission is separate from the host action, and a root that already has content or overlaps the
 * source and transaction must be rejected before the real command starts; the test retains an empty action count,
 * avoiding counting a later build failure as proof that ownership validation took effect.
 */
for (const invalid of ["nonempty", "source", "work"])
    test(`build root ownership rejects ${invalid}`, async () =>
        fixture(async ({ options, work, sourceRoot }) => {
            let admitted = false;
            if (invalid === "nonempty") await writeFile(join(options.buildRoot, "existing"), "owned");
            const modified = {
                ...options,
                buildRoot:
                    invalid === "source"
                        ? sourceRoot
                        : invalid === "work"
                          ? join(work.scratch, "build")
                          : options.buildRoot,
                hostBuild: {
                    ...options.hostBuild,
                    run: async () => {
                        admitted = true;
                        throw new Error("unexpected action");
                    },
                },
            };
            await assert.rejects(withEntryInputViews(work, modified, async () => assert.fail("consumer called")));
            assert.equal(admitted, false);
        }));

/**
 * Source copies in the wrong root directory use the transaction's existing private 0600 permissions, and the strict
 * reader must reject them; the same rule also requires the producer to provide original-path source only under the
 * views root, and relaxing the reader mode must not hide a placement error.
 */
test("a source ref at the private transaction root is rejected", async () =>
    fixture(async ({ work, options }) => {
        const ref = requirePresent(options.source.files.find((r) => r.path === "pnpm-lock.yaml"));
        await work.observeRefs([ref]);
        await work.snapshot(ref, ref.path);
        const reader = new InputReader(work.scratch, undefined, []);
        await reader.initialize();
        await assert.rejects(reader.ref(ref));
    }));

/**
 * After the consumer receives the path it remains in an observed live stage, and tampering with the generated tree or
 * original source must be detected by the final reader and transaction audit before return; a callback having
 * returned must not be taken as authorization to ignore actual content changes that occurred meanwhile.
 */
for (const source of [false, true])
    test(`mutation during consumer is rejected: source=${source}`, async () =>
        fixture(async ({ work, options, sourceRoot }) => {
            let consumed = false;
            await assert.rejects(
                withEntryInputViews(work, options, async (inputRoot) => {
                    consumed = true;
                    await writeFile(
                        source ? join(sourceRoot, "pnpm-lock.yaml") : join(inputRoot, "entries/agent.js"),
                        "changed",
                    );
                    return "must not escape";
                }),
            );
            assert.equal(consumed, true);
        }));
