/**
 * Prepare only the real locked engine release for editor tests; the cache hits by source and lockfile
 * fingerprint, and verification receipts and publication still go through the official execution flow.
 */
import {
    mkdirSync,
    writeFileSync,
    readFileSync,
    copyFileSync,
    rmSync,
    readdirSync,
    lstatSync,
    realpathSync,
} from "node:fs";
import { resolve, dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
const root = resolve(".superpowers/cache/t11");
const hash = createHash("sha256");
function sources(path) {
    for (const file of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const p = join(path, file.name);
        if (file.isDirectory()) sources(p);
        else {
            hash.update(p);
            hash.update(readFileSync(p));
        }
    }
}
for (const pkg of ["compiler", "runner-sdk", "contracts"]) {
    sources("packages/" + pkg + "/src");
    hash.update(readFileSync("packages/" + pkg + "/package.json"));
}
sources("packages/contracts/schemas");
hash.update(readFileSync("pnpm-lock.yaml"));
const fingerprint = hash.digest("hex");
const stamp = join(root, "fingerprint");
const build = join(root, "build");
const release = join(root, "release");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
mkdirSync(root, { recursive: true });
// Linux claims dependencies through the native guardian; other hosts are prepared by their own native
// entries, and the editor candidate must not invoke a build script that explicitly rejects the current platform.
if (process.platform === "linux") {
    execFileSync("pnpm", ["--filter", "@veriq/runtime", "build:launcher"], {
        stdio: "inherit",
    });
}
// The cache stamp binds both the source fingerprint and the release manifest digest; before reuse, check each
// manifest member's real path, size, and hash.
function cachedReleaseMatches() {
    try {
        const directory = realpathSync(release);
        const manifest = join(directory, "inventory.json");
        if (!lstatSync(manifest).isFile()) return false;
        const contents = readFileSync(manifest);
        if (readFileSync(stamp, "utf8") !== `${fingerprint}:${sha256(contents)}`) return false;
        const { engines } = JSON.parse(contents.toString("utf8")) ?? {};
        if (!Array.isArray(engines) || engines.length !== 1 || !Array.isArray(engines[0]?.files)) return false;

        const required = new Set(["package.json", "package-lock.json", "dependencies.json", "engine/compiler.tgz"]);
        const seen = new Set();
        for (const file of engines[0].files) {
            const path = file?.path;
            if (
                typeof path !== "string" ||
                seen.has(path) ||
                (!required.has(path) && !/^vendor\/[A-Za-z0-9._-]+\.tgz$/.test(path))
            ) {
                return false;
            }
            const artifact = join(directory, path);
            const metadata = lstatSync(artifact);
            if (
                !metadata.isFile() ||
                metadata.size !== file.sizeBytes ||
                realpathSync(artifact) !== artifact ||
                sha256(readFileSync(artifact)) !== file.sha256
            ) {
                return false;
            }
            seen.add(path);
        }
        return [...required].every((path) => seen.has(path));
    } catch (error) {
        if (error instanceof SyntaxError || error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
        throw error;
    }
}

if (cachedReleaseMatches()) process.exit(0);
// Trigger an expected compilation failure with empty input and collect only the engine archive and manifest.
// Editor cases use the official draft verification flow and publish only after verification passes.
const source = join(root, "source.json");
writeFileSync(source, "{}");
try {
    execFileSync(
        process.execPath,
        [
            "--import",
            "../contracts/node_modules/tsx/dist/loader.mjs",
            "tests/queue-fixture.ts",
            source,
            build,
            "--expect-failure",
        ],
        { cwd: "packages/runner-sdk", stdio: "inherit" },
    );
    const index = JSON.parse(readFileSync(join(build, "index.json"), "utf8"));
    rmSync(release, { recursive: true, force: true });
    mkdirSync(release, { recursive: true });
    for (const file of index.inventory.engines[0].files) {
        const target = join(release, file.path);
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(join(build, file.sha256), target);
    }
    const manifest = JSON.stringify(index.inventory);
    writeFileSync(join(release, "inventory.json"), manifest);
    writeFileSync(stamp, `${fingerprint}:${sha256(manifest)}`);
} finally {
    rmSync(build, { recursive: true, force: true });
    rmSync(source, { force: true });
}
