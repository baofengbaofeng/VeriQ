// Native candidate packages. A build consumes already compiled native binaries,
// the frozen source checkout, its installed pnpm graph and explicit signing key.
// The signing key is never stored in an archive or passed to a subprocess.
import { validatedTarget, archiveTools, browserLink, native, portable, launcher } from "./platform.mjs";
import { manage } from "./lifecycle.mjs";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

const root = resolve(import.meta.dirname, "..");
import inventory from "./engines.generated.json" with { type: "json" };
const { runtimeFiles, ...productMap } = JSON.parse(fs.readFileSync(join(root, "distribution/products.json")));
const supplementalNotices = JSON.parse(fs.readFileSync(join(root, "distribution/licenses/supplements.json")));
const { target, suffix } = native;
const optionNames = [
    "root",
    "product",
    "out",
    "key",
    "archive",
    "bin",
    "desktop",
    "supervisor",
    "browsers",
    "web",
    "verified",
];
const {
    positionals: [command],
    values: opts,
} = parseArgs({
    allowPositionals: true,
    options: {
        ...Object.fromEntries(optionNames.map((key) => [key, { type: "string" }])),
        help: { type: "boolean", short: "h" },
    },
});
if (opts.help) {
    console.log(
        `Build or verify a native candidate archive

  node distribution/release.mjs build --product PRODUCT --key PRIVATE.pem --out DIRECTORY
      [--bin DIR] [--desktop EXE] [--supervisor EXE] [--web DIR] [--browsers DIR] [--verified NEW_DIRECTORY]
  node distribution/release.mjs verify --archive ARCHIVE.tar.gz --key PUBLIC.pem [--out NEW_DIRECTORY]

  node distribution/release.mjs install|upgrade|rollback --root ABSOLUTE_DIR --product PRODUCT ` +
            `--archive ARCHIVE.tar.gz --key PUBLIC.pem
  node distribution/release.mjs uninstall --root ABSOLUTE_DIR --product PRODUCT

Use a private directory per product. Stop services and drain jobs before upgrading.
Keep state, credentials, logs and backups outside releases/. Uninstall only removes
unmodified product trees. Run database maintenance separately before starting a new Server.

PRODUCT is cli, runtime, server or desktop. Build reads frozen Cargo and pnpm
inputs and defaults to target/release for Rust executables. Non-CLI products
require Node 24. Server, runtime and desktop use PLAYWRIGHT_BROWSERS_PATH unless
--browsers is set. Keep the external Ed25519 private key outside the checkout.
Verification expects the .sig and .sha256 files beside the archive. Supply a
public key from a trusted source. Only verified files reach NEW_DIRECTORY.`,
    );
    process.exit(0);
}
function locatePackage(source, name) {
    let base = source;
    while (!fs.existsSync(join(base, "node_modules", name, "package.json"))) {
        assert.notEqual(dirname(base), base, `unresolved dependency ${name}`);
        base = dirname(base);
    }
    return fs.realpathSync(join(base, "node_modules", name));
}

// Include the installed front-end dependency closure as a conservative
// inventory. A bundler may remove unused exports from the generated assets.
function frontendInventory(product, stage, components) {
    const seen = new Set();
    function visit(dir) {
        if (seen.has(dir)) return;
        seen.add(dir);
        const pkg = read(join(dir, "package.json"));
        const ref = `pkg:npm/${pkg.name.replace("@", "%40")}@${pkg.version}`;
        if (!components.has(ref)) {
            const licenseDir = join(stage, "licenses", "npm", `${pkg.name}-${pkg.version}`);
            notices(dir, licenseDir, ref);
            components.set(ref, {
                type: "library",
                name: pkg.name,
                version: pkg.version,
                license: pkg.license ?? "NOASSERTION",
                licenseFiles: fs.existsSync(licenseDir) ? portable(relative(stage, licenseDir)) : null,
            });
        }
        for (const name of Object.keys(pkg.dependencies ?? {}).sort()) visit(locatePackage(dir, name));
    }
    visit(join(root, product === "server" ? "apps/web" : "apps/desktop"));
}

const releaseName = (product) => `veriq-${product}-${productMap[product].version}-${native.label}.tar.gz`;
const json = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const directory = (path) => fs.mkdirSync(path, { recursive: true });
const run = (file, args, options = {}) =>
    execFileSync(file, args, {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, LC_ALL: "C", TAR_OPTIONS: "", GZIP: "" },
        ...options,
    });

// Hash files serially so even large archives need only a single read buffer.
const buffer = Buffer.alloc(1 << 20);
function digest(path) {
    const hash = createHash("sha256");
    const fd = fs.openSync(path, "r");
    try {
        for (;;) {
            const size = fs.readSync(fd, buffer, 0, buffer.length, null);
            if (!size) break;
            hash.update(buffer.subarray(0, size));
        }
    } finally {
        fs.closeSync(fd);
    }
    return hash.digest("hex");
}

function copy(source, dest, mode = 0o644) {
    assert(fs.lstatSync(source).isFile(), `expected regular file: ${source}`);
    directory(dirname(dest));
    fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(dest, mode);
}

function tree(source, dest, exclude = [], framework) {
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
        if (exclude.includes(entry.name)) continue;
        const from = join(source, entry.name);
        const to = join(dest, entry.name);
        if (entry.isDirectory()) tree(from, to, exclude, framework);
        else if (framework && entry.isSymbolicLink()) {
            directory(dirname(to));
            fs.symlinkSync(browserLink(from, framework), to);
        } else copy(from, to, fs.lstatSync(from).mode & 0o111 ? 0o755 : 0o644);
    }
}

function collect(dir, base = dir) {
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            files.push(...collect(path, base));
            continue;
        }
        const name = portable(relative(base, path));
        if (native.platform === "darwin" && entry.isSymbolicLink()) {
            const folder = [inventory.chromium, ...inventory.historicalChromium]
                .map((r) => "engines/browsers/chromium-" + r)
                .find((folder) => name.startsWith(folder + "/"));
            assert(folder, "unapproved browser framework");
            files.push({ path: name, link: browserLink(path, join(base, folder)) });
            continue;
        }
        assert(entry.isFile(), "links and devices are forbidden");
        const { size, mode } = fs.statSync(path);
        files.push({
            path: name,
            size,
            executable: native.windows ? name.endsWith(".exe") : Boolean(mode & 0o111),
            sha256: digest(path),
        });
    }
    return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function notices(source, dest, ref) {
    for (const file of fs.readdirSync(source, { withFileTypes: true })) {
        if (!/^(license|licence|copying|copyright|notice|thirdpartynotices)/i.test(file.name)) continue;
        const name = join(source, file.name);
        if (file.isFile()) copy(name, join(dest, file.name));
        else if (file.isDirectory()) tree(name, join(dest, file.name));
    }
    // A few upstream repositories publish a license at their root but omit it
    // from the package tarball. Never infer attribution from a license name.
    const extra = supplementalNotices[ref];
    if (!fs.existsSync(dest) && extra) {
        tree(join(root, "distribution/licenses/upstream", extra.directory), dest);
        json(join(dest, "provenance.json"), { purl: ref, source: extra.source });
    }
}

function cargoInventory(manifest, roles, stage, components) {
    const meta = JSON.parse(
        run("cargo", [
            "metadata",
            "--format-version",
            "1",
            "--locked",
            "--offline",
            "--filter-platform",
            target,
            "--manifest-path",
            manifest,
            ...(roles.includes("veriq-server")
                ? ["--features", "veriq-server/s3,veriq-server/mongodb,veriq-server/oracle"]
                : []),
        ]),
    );
    const packages = new Map(meta.packages.map((p) => [p.id, p]));
    const graph = new Map(meta.resolve.nodes.map((n) => [n.id, n.deps]));
    const seen = new Set();
    function visit(id) {
        if (seen.has(id)) return;
        seen.add(id);
        const pkg = packages.get(id);
        const ref = `pkg:cargo/${pkg.name}@${pkg.version}`;
        if (!components.has(ref)) {
            const dir = join(stage, "licenses", "cargo", `${pkg.name}-${pkg.version}`);
            notices(dirname(pkg.manifest_path), dir, ref);
            components.set(ref, {
                type: "library",
                name: pkg.name,
                version: pkg.version,
                license: pkg.license ?? "NOASSERTION",
                licenseFiles: fs.existsSync(dir) ? portable(relative(stage, dir)) : null,
            });
        }
        for (const dep of graph.get(id) ?? []) if (dep.dep_kinds.some((d) => d.kind !== "dev")) visit(dep.pkg);
    }
    for (const role of roles) {
        const pkg = meta.packages.find(
            (p) => meta.workspace_members.includes(p.id) && p.targets.some((t) => t.name === role),
        );
        assert(pkg, `missing Cargo entry point ${role}`);
        visit(pkg.id);
    }
}

// Materialize each production package from the resolved pnpm links. The
// flattened graph is allowed only when each name resolves to one exact version.
// Imported TypeScript workspace entry points stay outside node_modules.
export function javascript(packages, stage, components) {
    const seen = new Map();
    const engines = join(stage, "engines");
    function visit(dir, dest) {
        const source = fs.realpathSync(dir);
        const pkg = read(join(source, "package.json"));
        if (seen.has(pkg.name)) {
            assert.equal(pkg.version, seen.get(pkg.name), `conflicting dependency ${pkg.name}`);
            return;
        }
        seen.set(pkg.name, pkg.version);
        if (pkg.name.startsWith("@veriq/")) {
            assert(Object.hasOwn(runtimeFiles, pkg.name), "unlisted package " + pkg.name);
            for (const file of runtimeFiles[pkg.name]) {
                const from = join(source, file);
                assert.equal(portable(relative(source, from)), file);
                assert(!file.split("/").includes("..") && fs.realpathSync(from) === from, "unexpected runtime path");
                copy(from, join(dest, file));
            }
        } else tree(source, dest, ["node_modules", ".git", "coverage", ".cache"]);
        const licenseDir = join(stage, "licenses", "npm", `${pkg.name}-${pkg.version}`);
        const ref = `pkg:npm/${pkg.name.replace("@", "%40")}@${pkg.version}`;
        notices(source, licenseDir, ref);
        components.set(ref, {
            type: "library",
            name: pkg.name,
            version: pkg.version,
            license: pkg.license ?? "NOASSERTION",
            licenseFiles: fs.existsSync(licenseDir) ? portable(relative(stage, licenseDir)) : null,
        });
        for (const name of Object.keys(pkg.dependencies ?? {}).sort()) {
            visit(locatePackage(source, name), join(engines, "node_modules", name));
        }
    }
    for (const name of packages) visit(join(root, "packages", name), join(engines, "packages", name));
    for (const name of ["@playwright/test", "playwright", "playwright-core"])
        assert.equal(seen.get(name), inventory.playwright);
    assert.equal(seen.get("typescript")?.split(".")[0], "5");
    assert.equal(process.versions.node.split(".")[0], String(inventory.node));
    const node = join(engines, "node/bin/node" + suffix);
    copy(fs.realpathSync(process.execPath), node, 0o755);
    // Use the notices from the actual Node distribution when packaging another 24.x build.
    const runtimeDir = dirname(fs.realpathSync(process.execPath));
    const license =
        process.versions.node === "24.22.3"
            ? join(root, "distribution/licenses/node/LICENSE-v24.22.3")
            : join(runtimeDir, native.windows ? "." : "..", "LICENSE");
    if (process.versions.node === "24.22.3")
        assert.equal(digest(license), "5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace");
    else assert.match(fs.readFileSync(license, "utf8"), /Node\.js/iu, "Missing Node distribution license");
    copy(license, join(stage, "licenses/node/LICENSE"));
    components.set("pkg:generic/node@" + process.versions.node, {
        type: "application",
        name: "node",
        version: process.versions.node,
        license: "MIT",
        licenseFiles: "licenses/node",
    });
    // The protected worker must resolve the packaged SDK and the contract
    // types without a development loader or access to the source checkout.
    if (packages.includes("runner-worker")) {
        const probe = `import {installed} from "./engine.ts";
            import "./execution.ts";
            if(!installed(true)) throw Error("worker engine mismatch");
            const {run}=await import("@veriq/runner-sdk/managed");
            if(typeof run!=="function") throw Error("managed SDK missing");`;
        run(node, ["--input-type=module", "-e", probe], {
            cwd: join(engines, "packages/runner-worker/src"),
            env: {},
            timeout: 30000,
        });
    }
    // Resolution is exercised in the staging root without NODE_PATH or source links.
    const sample = "export default async function test({page,data,expect}) { expect(1).toBe(1); }";
    const compiled = JSON.parse(
        run(node, ["engines/packages/compiler/src/control.mjs"], {
            input: sample,
            cwd: stage,
            env: {},
            timeout: 90000,
        }),
    );
    assert.equal(compiled.diagnostics.length, 0, JSON.stringify(compiled.diagnostics));
    assert(compiled.script?.length, "no emitted compiler output");
    // Exercise TypeScript module resolution in the relocated engine without
    // a workspace symlink or a development loader. Fail on a changed digest.
    const snapshot = {
        schemaVersion: "1.0",
        workspaceId: "00000000-0000-4000-8000-000000000001",
        engineVersion: "0.1.0",
        entryCaseVersionIds: [],
        assets: [
            {
                kind: "ELEMENT_CATALOG",
                document: {
                    schemaVersion: "1.0",
                    elements: [{ key: "name", locator: { by: "veriqId", value: "name" } }],
                },
                resourceId: "00000000-0000-4000-8000-000000000002",
                versionId: "00000000-0000-4000-8000-000000000003",
                sha256: "9152d1146cfdc2160fe55da0068e3f58bcd3853fb8a6d45420535d66589d17ea",
            },
        ],
        sourceHash: "ad3b7d87b0ab08d368745aad3ad55afe9cc1269526949785abc5805d09764afc",
        validationTarget: {
            resourceId: "00000000-0000-4000-8000-000000000002",
            versionId: "00000000-0000-4000-8000-000000000003",
            revision: 1,
        },
    };
    const compileSnapshot = () =>
        JSON.parse(
            run(node, ["engines/packages/compiler/src/editor.mjs"], {
                input: JSON.stringify(snapshot),
                cwd: stage,
                env: {},
                timeout: 90000,
            }),
        );
    const first = compileSnapshot();
    assert.deepEqual(first.diagnostics, []);
    const bundle = JSON.parse(first.bundle);
    assert.equal(bundle.sourceHash, snapshot.sourceHash);
    assert.ok(bundle.files["source/context.js"]);
    assert.equal(compileSnapshot().bundle, first.bundle, "non-reproducible editor compilation");
}

function browsers(stage, components, headed) {
    const base = opts.browsers ?? process.env.PLAYWRIGHT_BROWSERS_PATH;
    assert(base, "--browsers or PLAYWRIGHT_BROWSERS_PATH is required");
    const builds = read(join(stage, "engines/node_modules/playwright-core/browsers.json"));
    const revision = String(inventory.chromium);
    for (const [name, pin, folder, binary] of [
        ["chromium-headless-shell", revision, "chromium_headless_shell-" + revision, native.shell],
        ["ffmpeg", String(inventory.ffmpeg), "ffmpeg-" + inventory.ffmpeg, native.ffmpeg],
        ...(headed ? [["chromium", revision, "chromium-" + revision, native.headed]] : []),
    ]) {
        const record = builds.browsers.find((b) => b.name === name);
        assert.equal(record.revision, pin);
        if (name.startsWith("chromium")) assert.equal(record.browserVersion, inventory.browserVersion);
        const source = fs.realpathSync(join(base, folder));
        assert(fs.statSync(join(source, binary)).isFile(), "missing pinned engine executable " + binary);
        tree(
            source,
            join(stage, "engines/browsers", folder),
            ["DEPENDENCIES_VALIDATED"],
            native.platform === "darwin" && name === "chromium" ? source : undefined,
        );
        const licenseDir = join(stage, "licenses", name);
        notices(source, licenseDir);
        if (name.startsWith("chromium")) {
            const dir = dirname(join(source, binary));
            notices(dir, licenseDir);
            if (fs.existsSync(join(dir, "ABOUT"))) copy(join(dir, "ABOUT"), join(licenseDir, "ABOUT"));
            if (name === "chromium" && native.platform === "darwin") notices(join(dir, "../Resources"), licenseDir);
        }
        components.set(`pkg:generic/${name}@${pin}`, {
            type: "application",
            name,
            version: record.browserVersion ?? pin,
            license: "NOASSERTION",
            licenseFiles: fs.existsSync(licenseDir) ? `licenses/${name}` : null,
        });
    }
}

const wrapper = `#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
export VERIQ_NODE="$root/engines/node/bin/node"
export PATH="$root/engines/node/bin:$PATH"
export VERIQ_WORKER="$root/engines/packages/runner-worker/src/main.ts"
export VERIQ_COMPILER="$root/engines/packages/compiler/src/control.mjs"
export PLAYWRIGHT_BROWSERS_PATH="$root/engines/browsers"
exec "$root/libexec/$(basename -- "$0")" "$@"
`;

function stageProduct(product, stage) {
    const { roles, version, packages } = productMap[product];
    const components = new Map();
    const desktopCrate = "apps/desktop/src-tauri";
    const bin = resolve(opts.bin ?? "target/release");
    // A verified installation can manage later signed candidates without the source checkout.
    // The incoming release still needs its own trusted version inventory for upgrades.
    for (const name of [
        "release.mjs",
        "platform.mjs",
        "lifecycle.mjs",
        "engines.generated.json",
        "products.json",
        "licenses/supplements.json",
    ]) {
        copy(join(root, "distribution", name), join(stage, "distribution", name));
    }
    copy(join(root, "LICENSE"), join(stage, "LICENSE"));
    copy(join(root, "Cargo.lock"), join(stage, "locks/Cargo.lock"));
    copy(join(root, "rust-toolchain.toml"), join(stage, "locks/rust-toolchain.toml"));
    cargoInventory(
        "Cargo.toml",
        roles.filter((r) => r !== "veriq-desktop"),
        stage,
        components,
    );
    if (product === "desktop") {
        copy(join(root, desktopCrate, "Cargo.lock"), join(stage, "locks/desktop/Cargo.lock"));
        cargoInventory(`${desktopCrate}/Cargo.toml`, ["veriq-desktop"], stage, components);
    }
    for (const role of roles) {
        let path = join(bin, role + suffix);
        if (role === "veriq-supervisor" && opts.supervisor) path = opts.supervisor;
        if (role === "veriq-desktop") path = opts.desktop ?? join(root, desktopCrate, "target/release", role + suffix);
        const launch =
            role === "veriq-desktop" ||
            role === "veriq-compiler" ||
            (native.platform === "linux" && role === "veriq-supervisor");
        const executableDir = role === "veriq-desktop" ? "engines/packages/desktop" : launch ? "libexec" : "bin";
        copy(path, join(stage, executableDir, role + suffix), 0o755);
        if (launch) {
            directory(join(stage, "bin"));
            const script = native.windows
                ? '@echo off\r\n"%~dp0..\\engines\\packages\\desktop\\veriq-desktop.exe"\r\n'
                : wrapper.replace("$root/libexec/", `$root/${executableDir}/`);
            fs.writeFileSync(join(stage, "bin", launcher(role)), script, {
                mode: 0o755,
            });
        }
    }
    if (packages.length) {
        copy(join(root, "pnpm-lock.yaml"), join(stage, "locks/pnpm-lock.yaml"));
        javascript(packages, stage, components);
    }
    if (product === "server" || product === "desktop") frontendInventory(product, stage, components);
    if (product === "server" || (product === "runtime" && native.platform === "linux")) {
        const file = "deploy/centos/images.mjs";
        copy(join(root, file), join(stage, file));
    }
    if (product === "server") {
        const web = opts.web ?? join(root, "apps/web/dist");
        assert(fs.existsSync(join(web, "index.html")), "missing web build");
        tree(web, join(stage, "web"));
        tree(join(root, "database/mysql"), join(stage, "migrations/mysql"));
        tree(join(root, "deploy/recovery"), join(stage, "deploy/recovery"));
        // Local deployment folders can contain operator credentials and overrides.
        for (const file of [
            "config/server/profiles/development.toml",
            "config/server/profiles/standalone.toml",
            "config/server/profiles/cluster.toml",
            "config/observability/logging.toml",
            "config/observability/metrics.toml",
            "config/observability/tracing.toml",
            "deploy/cluster/compose.yaml",
            "deploy/centos/vault.repo",
            "deploy/cluster/Dockerfile",
            "deploy/cluster/Dockerfile.dockerignore",
            "deploy/cluster/nginx/upstream.conf",
            "deploy/cluster/storage/s3.example.toml",
        ])
            copy(join(root, file), join(stage, file));
        for (const role of ["server", "scheduler", "worker", "compiler"]) {
            const unit = "deploy/linux/systemd/veriq-" + role + ".service";
            copy(join(root, unit), join(stage, unit));
        }
        copy(join(root, "deploy/standalone/compose.yaml"), join(stage, "deploy/standalone/compose.yaml"));
        for (const name of ["start.sh", "stop.sh", "install.sh", "install-oracle.sh", "enroll-agent.sh"]) {
            copy(join(root, "deploy/standalone", name), join(stage, "deploy/standalone", name), 0o755);
        }
    }
    if (product === "desktop") {
        for (const name of ["default", "enterprise"]) {
            const file = "config/desktop/policies/" + name + ".toml";
            copy(join(root, file), join(stage, file));
        }
        const recorder = join(stage, "engines/packages/desktop/recorder");
        tree(join(root, "apps/desktop/recorder"), recorder);
        run(process.execPath, [join(root, "apps/desktop/scripts/recorder.mjs"), recorder], { cwd: root });
    }
    if (roles.includes("veriq-agent") && product !== "desktop" && native.platform === "linux") {
        tree(join(root, "deploy/linux/isolation"), join(stage, "deploy/linux/isolation"));
        copy(join(root, "deploy/linux/veriq-agent-delegated"), join(stage, "bin/veriq-agent-delegated"), 0o755);
        for (const unit of ["veriq-agent.service", "worker-limits.conf"]) {
            copy(join(root, "deploy/linux/systemd", unit), join(stage, "deploy/linux/systemd", unit));
        }
    }
    if (roles.includes("veriq-agent")) {
        if (native.platform !== "linux") {
            const folder = native.windows ? "deploy/windows/services" : "deploy/macos/launchd";
            tree(join(root, folder), join(stage, folder));
        }
        for (const name of [
            "desktop",
            "headless",
            "dedicated-runner",
            ...(product !== "desktop" ? ["server-node"] : []),
        ]) {
            const file = "config/runtime/profiles/" + name + ".toml";
            copy(join(root, file), join(stage, file));
        }
        browsers(stage, components, product === "desktop");
        tree(join(root, "database/sqlite/runtime"), join(stage, "migrations/runtime"));
    }
    const inventory = [...components.keys()].sort().map((purl) => {
        const { type, name, version, license, licenseFiles } = components.get(purl);
        return {
            type,
            name,
            version,
            purl,
            licenses: [{ license: { name: typeof license === "string" ? license : "NOASSERTION" } }],
            properties: [{ name: "veriq:licenseFiles", value: licenseFiles ?? "review required" }],
        };
    });
    json(join(stage, "sbom.cdx.json"), {
        bomFormat: "CycloneDX",
        specVersion: "1.5",
        version: 1,
        metadata: { component: { type: "application", name: `veriq-${product}`, version } },
        components: inventory,
    });
    const files = collect(stage);
    json(join(stage, "manifest.json"), { schema: 1, product, version, target, roles, files });
}

function checksum(path) {
    return Buffer.from(`${digest(path)}  ${basename(path)}\n`);
}

function checkArchive(path, key, work, destination) {
    assert.equal(key.asymmetricKeyType, "ed25519");
    const expected = fs.readFileSync(`${path}.sha256`);
    assert(verify(null, expected, key, fs.readFileSync(`${path}.sig`)), "invalid signature");
    // Verify and extract the same private snapshot. Neither the source archive
    // nor the key is consulted again after authentication succeeds.
    if (command !== "build") {
        const snapshot = join(work, basename(path));
        copy(path, snapshot);
        path = snapshot;
    }
    assert(checksum(path).equals(expected), "archive hash mismatch");
    const stage = join(work, "verify");
    directory(stage);
    archiveTools(run).extract(path, stage);
    const manifest = read(join(stage, "manifest.json"));
    assert.equal(manifest.schema, 1);
    validatedTarget(manifest);
    assert(Object.hasOwn(productMap, manifest.product));
    assert.equal(manifest.version, productMap[manifest.product].version);
    assert.equal(basename(path), releaseName(manifest.product));
    assert.deepEqual(manifest.roles, productMap[manifest.product].roles);
    assert.deepEqual(
        collect(stage).filter((item) => item.path !== "manifest.json"),
        manifest.files,
    );
    if (destination) {
        assert(!fs.existsSync(destination), "installation path already exists");
        fs.renameSync(stage, destination);
    }
    console.log(`Verified ${basename(path)} with ${manifest.files.length} files`);
    return manifest;
}

function build(work) {
    const { product } = opts;
    assert(Object.hasOwn(productMap, product), "expected --product server|desktop|runtime|cli");
    assert(product !== "server" || native.platform === "linux", "Server requires Linux x64");
    const key = createPrivateKey(fs.readFileSync(opts.key));
    assert.equal(key.asymmetricKeyType, "ed25519");
    const stage = join(work, "install");
    directory(stage);
    stageProduct(product, stage);
    const path = join(work, releaseName(product));
    archiveTools(run).pack(path, stage);
    const bytes = checksum(path);
    fs.writeFileSync(`${path}.sha256`, bytes);
    fs.writeFileSync(`${path}.sig`, sign(null, bytes, key));
    checkArchive(path, createPublicKey(key), work, opts.verified);
    directory(opts.out);
    for (const suffix of [".sha256", ".sig", ""])
        assert(!fs.existsSync(join(opts.out, basename(path) + suffix)), "output already exists");
    for (const suffix of [".sha256", ".sig", ""]) copy(path + suffix, join(opts.out, basename(path) + suffix));
}

if (import.meta.main) {
    if (["install", "upgrade", "rollback", "uninstall"].includes(command)) {
        manage({
            command,
            opts,
            productMap,
            target,
            digest,
            collect,
            verify: (stage, path) =>
                checkArchive(resolve(opts.archive), createPublicKey(fs.readFileSync(opts.key)), stage, path),
        });
        process.exit(0);
    }
    const destination = command === "verify" ? opts.out : opts.verified;
    const parent = destination ? dirname(resolve(destination)) : tmpdir();
    const work = fs.mkdtempSync(join(parent, "veriq-release-"));
    try {
        if (command === "build" && opts.out && opts.key) build(work);
        else if (command === "verify" && opts.archive && opts.key) {
            checkArchive(resolve(opts.archive), createPublicKey(fs.readFileSync(opts.key)), work, destination);
        } else
            throw Error(
                "Use build --product PRODUCT --out DIR --key PRIVATE.pem or verify --archive FILE --key PUBLIC.pem",
            );
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
}
