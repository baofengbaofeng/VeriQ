import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { loadRuntimeDistribution, assertRuntimeRole } from "../src/distribution/runtime.ts";

/**
 * Installation path tests create only a few bytes of synthetic distribution files to check host resolution boundaries,
 * neither forging Node or browser acceptance nor downloading actual payloads; real launch execution still requires
 * independent verification of role versions and the complete engine inventory.
 */
async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "veriq distribution 中文 "));
    const names = [
        "roles/agent/veriq_agent",
        "roles/runner/veriq_runner",
        "roles/cli/veriq_cli",
        "native/veriq_runner",
        "entry/agent.js",
        "entry/cli.js",
        "execution/worker.mjs",
        "execution/provider.mjs",
        "execution/compile-entry.mjs",
        "execution/controlled-command.mjs",
        "execution/controlled-child.mjs",
        "execution/controlled-child-protocol.mjs",
        "execution/controlled-child-preload.mjs",
        "npm/bin/npm-cli.js",
        "node_modules/tsx/dist/loader.mjs",
        "browser/chrome-linux64/chrome",
        "engines/1.0.3-t20/inventory.json",
    ];
    names.push("execution/archive.mjs");
    const files = [];
    for (const path of names) {
        const value = Buffer.from(path);
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), value);
        files.push({
            path,
            sizeBytes: value.length,
            sha256: createHash("sha256").update(value).digest("hex"),
        });
    }
    const manifest = {
        schemaVersion: 1,
        productVersion: "1.0.0-dev.t20",
        nodeVersion: "24.22.1",
        platform: "linux",
        arch: "x64",
        engineVersion: "1.0.3-t20",
        files,
    };
    await writeFile(join(root, "runtime-manifest.json"), JSON.stringify(manifest));
    return { root, manifest };
}

/**
 * Real file inventory must be verified before deriving an execution path, and a component version must not be
 * substituted for the product version; a missing or modified role file should be rejected immediately, rather than
 * discovering after device enrollment that the actual executable is unavailable.
 */
test("distribution resolves physical role paths and refuses changed members", async () => {
    const { root } = await fixture();
    try {
        const value = await loadRuntimeDistribution(root);
        assert.equal(value.productVersion, "1.0.0-dev.t20");
        assert.equal(value.engineVersion, "1.0.3-t20");
        assert.equal(value.execution.runnerExecutable, join(root, "roles/runner/veriq_runner"));
        assert.equal(value.execution.npmCli, join(root, "npm/bin/npm-cli.js"));
        await writeFile(value.execution.runnerExecutable, "changed");
        await assert.rejects(loadRuntimeDistribution(root), /RUNTIME_FILE_MISMATCH/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * The file hash list must form a complete physical closure, because extra JavaScript may change Node's module
 * resolution even without being referenced by the manifest; this check forbids an attacker from inserting an
 * unregistered dependency entry into a verified directory and continuing to use the original distribution identity.
 */
test("distribution refuses an unlisted executable dependency", async () => {
    const { root } = await fixture();
    try {
        await writeFile(join(root, "entry/unlisted.js"), "throw new Error('unexpected');");
        await assert.rejects(loadRuntimeDistribution(root), /RUNTIME_UNLISTED_MEMBER/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * Manifest-relative paths and intermediate directories are part of the installation trust boundary, and an external
 * file must not enter the distribution through a symlink even with a correct content hash; this assertion specifically
 * covers an erroneous implementation that verifies bytes but not the physical dependency closure.
 */
test("distribution rejects linked members and unsafe manifest paths", async () => {
    const { root, manifest } = await fixture();
    try {
        const path = join(root, "roles/runner/veriq_runner");
        const bytes = await readFile(path);
        await writeFile(join(root, "outside"), bytes);
        await rm(path);
        await symlink(join(root, "outside"), path);
        await assert.rejects(loadRuntimeDistribution(root), /RUNTIME_LINK_FORBIDDEN/);
        requirePresent(manifest.files[0]).path = "../escape";
        await writeFile(join(root, "runtime-manifest.json"), JSON.stringify(manifest));
        await assert.rejects(loadRuntimeDistribution(root), /RUNTIME_MANIFEST_INVALID/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * The same complete inventory may explicitly declare different stable Node24 candidates, and version values must be
 * canonical and must not accept another major version or a prerelease; each real manifest is rewritten and passed to
 * the formal loader, and the existing 24.22.1 historical sample remains rather than being bulk-rewritten.
 */
test("distribution validates stable Node24 manifest versions", async () => {
    const cases = JSON.parse(await readFile(new URL("./fixtures/node24-versions.json", import.meta.url), "utf8")) as {
        version: string;
        supported: boolean;
    }[];
    const { root, manifest } = await fixture();
    try {
        for (const { version, supported } of [...cases, { version: "24.20.0\n", supported: false }]) {
            manifest.nodeVersion = version;
            await writeFile(join(root, "runtime-manifest.json"), JSON.stringify(manifest));
            if (supported) {
                const loaded = await loadRuntimeDistribution(root);
                assert.equal((loaded as unknown as { nodeVersion: string }).nodeVersion, version);
            } else await assert.rejects(loadRuntimeDistribution(root), /RUNTIME_MANIFEST_INVALID/);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * Role execution must simultaneously satisfy the original distribution capability, the real path, and the exact version
 * declared by that inventory, and sharing stable Node24 does not replace a precise distribution identity; process
 * attribute substitution is only boundary injection, not real 24.20 execution acceptance, and it does not copy or
 * install another Node binary.
 */
test("installed role binds exact verified Node identity and rejects copied capabilities", async () => {
    const { root, manifest } = await fixture();
    const node = requirePresent(Object.getOwnPropertyDescriptor(process.versions, "node"));
    const executable = process.execPath;
    const electron = Object.getOwnPropertyDescriptor(process.versions, "electron");
    try {
        manifest.nodeVersion = "24.20.0";
        await writeFile(join(root, "runtime-manifest.json"), JSON.stringify(manifest));
        const loaded = await loadRuntimeDistribution(root);
        for (const role of ["agent", "cli"] as const) {
            process.execPath = role === "agent" ? loaded.agentExecutable : loaded.cliExecutable;
            Object.defineProperty(process.versions, "node", { ...node, value: "24.20.0" });
            assert.doesNotThrow(() => assertRuntimeRole(loaded, role));
            assert.throws(() => assertRuntimeRole({ ...loaded }, role), /RUNTIME_ROLE_MISMATCH/);
            Object.defineProperty(process.versions, "node", { ...node, value: "24.22.1" });
            assert.throws(() => assertRuntimeRole(loaded, role), /RUNTIME_ROLE_MISMATCH/);
            assert.throws(
                () => assertRuntimeRole({ ...loaded, nodeVersion: "24.22.1" } as typeof loaded, role),
                /RUNTIME_ROLE_MISMATCH/,
            );
        }
        process.execPath = executable;
        Object.defineProperty(process.versions, "node", { ...node, value: "24.20.0" });
        assert.throws(() => assertRuntimeRole(loaded, "agent"), /RUNTIME_ROLE_MISMATCH/);
        process.execPath = loaded.agentExecutable;
        Object.defineProperty(process.versions, "electron", {
            configurable: true,
            value: "45.3.1",
        });
        assert.throws(() => assertRuntimeRole(loaded, "agent"), /RUNTIME_ROLE_MISMATCH/);
        assert.equal(Object.isFrozen(loaded), true);
    } finally {
        process.execPath = executable;
        Object.defineProperty(process.versions, "node", node);
        if (electron) Object.defineProperty(process.versions, "electron", electron);
        else Reflect.deleteProperty(process.versions, "electron");
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * The Worker's ordinary Node relative imports must all belong to the distribution's physical inventory, and removing
 * each new closure member and its manifest entry must still reject; an old synthetic distribution cannot keep
 * execution-path capability by marking a required member optional.
 */
test("distribution requires the complete controlled command runtime closure", async () => {
    for (const name of [
        "controlled-command.mjs",
        "controlled-child.mjs",
        "controlled-child-protocol.mjs",
        "controlled-child-preload.mjs",
    ]) {
        const { root, manifest } = await fixture();
        try {
            const path = "execution/" + name;
            manifest.files = manifest.files.filter((entry) => entry.path !== path);
            await rm(join(root, path), { force: true });
            await writeFile(join(root, "runtime-manifest.json"), JSON.stringify(manifest));
            await assert.rejects(loadRuntimeDistribution(root), /RUNTIME_MEMBER_MISSING/);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    }
});
