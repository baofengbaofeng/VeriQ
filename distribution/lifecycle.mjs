// Linux offline lifecycle. Use a private, operator-controlled root per product.
// Application state, secrets and database migrations remain outside releases/.
import { strict as assert } from "node:assert";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, resolve } from "node:path";

function realFolder(path, create = false) {
    if (create) fs.mkdirSync(path, { recursive: true, mode: 0o750 });
    assert.equal(fs.realpathSync(path), path, "linked installation path");
    const stat = fs.lstatSync(path);
    assert.ok(
        stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o022),
        "private installation directory required",
    );
}

function entry(path) {
    return fs.lstatSync(path, { throwIfNoEntry: false });
}

function inactive(releases) {
    for (const pid of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(pid)) continue;
        let exe;
        try {
            exe = fs.readlinkSync("/proc/" + pid + "/exe");
        } catch (error) {
            if (["ENOENT", "EACCES", "EPERM", "ESRCH"].includes(error.code)) continue;
            throw error;
        }
        assert.ok(!exe.startsWith(releases + "/"), "active product process");
    }
}

function newer(next, old) {
    const a = next.split(".").map(BigInt);
    const b = old.split(".").map(BigInt);
    const first = a.findIndex((part, i) => part !== b[i]);
    return first !== -1 && a[first] > b[first];
}

function safeTree(path, manifest, collect) {
    assert.deepEqual(
        collect(path).filter((f) => f.path !== "manifest.json"),
        manifest.files,
        "modified installation",
    );
    // Refuse to remove even empty directories outside the authenticated file inventory.
    const dirs = new Set();
    for (const file of manifest.files) {
        for (let dir = dirname(file.path); dir !== "."; dir = dirname(dir)) dirs.add(dir);
    }
    for (const name of fs.readdirSync(path, { recursive: true })) {
        if (fs.lstatSync(join(path, name)).isDirectory()) assert.ok(dirs.has(name), "unmanaged directory");
    }
}

export function manage({ command, opts, productMap, target, verify, digest, collect }) {
    assert.equal(process.platform, "linux");
    assert.equal(process.arch, "x64");
    assert.ok(Object.hasOwn(productMap, opts.product), "specify one product");
    assert.ok(isAbsolute(opts.root) && resolve(opts.root) !== "/", "absolute installation root required");
    const root = resolve(opts.root),
        releases = join(root, "releases"),
        current = join(root, "current");
    realFolder(root, command === "install");
    const lock = fs.openSync(root, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
        // flock on an inherited descriptor remains held on our open file description.
        assert.equal(
            spawnSync("flock", ["-xn", "3"], { stdio: ["ignore", "ignore", "inherit", lock] }).status,
            0,
            "active installation or service",
        );
        realFolder(releases, command === "install");
        const previous = entry(current);
        const names = fs.readdirSync(releases);
        if (command === "install") {
            assert.ok(!previous && !names.length, "installation already exists");
        } else {
            assert.ok(previous?.isSymbolicLink(), "managed current link required");
        }
        inactive(releases);
        const old = previous && fs.readlinkSync(current);
        let from;
        for (const name of names) {
            const path = join(releases, name);
            realFolder(path);
            const file = join(path, "manifest.json");
            assert.ok(entry(file)?.isFile(), "missing manifest");
            const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
            assert.equal(manifest.schema, 1);
            assert.equal(manifest.product, opts.product);
            assert.equal(manifest.target, target);
            assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
            assert.equal(name, [manifest.product, manifest.version, digest(file)].join("-"), "unmanaged release");
            safeTree(path, manifest, collect);
            if (old === "releases/" + name) from = manifest.version;
        }
        if (previous) assert.ok(from, "unmanaged current link");
        if (command === "uninstall") {
            fs.unlinkSync(current);
            for (const name of names) fs.rmSync(join(releases, name), { recursive: true });
            console.log("Removed verified releases. External state retained.");
            return;
        }
        const stage = fs.mkdtempSync(join(root, ".verify-"));
        try {
            const path = join(stage, "candidate");
            const manifest = verify(stage, path);
            assert.equal(manifest.product, opts.product, "wrong product");
            assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
            if (command === "rollback") assert.ok(newer(from, manifest.version), "rollback must decrease the version");
            else if (from) assert.ok(newer(manifest.version, from), "upgrade must increase the version");
            for (const role of manifest.roles) fs.accessSync(join(path, "bin", role), fs.constants.X_OK);
            if (opts.product === "server") assert.ok(fs.statSync(join(path, "web/index.html")).size > 0);
            const name = [manifest.product, manifest.version, digest(join(path, "manifest.json"))].join("-");
            // A rollback can only reactivate an installed tree. Both its signed
            // candidate and every retained file were verified in this lock.
            const retained = names.includes(name);
            if (command === "rollback") assert.ok(retained, "rollback requires an installed verified release");
            if (!retained) assert.ok(!entry(join(releases, name)));
            const next = join(stage, "current");
            fs.symlinkSync("releases/" + name, next);
            inactive(releases);
            if (!retained) fs.renameSync(path, join(releases, name));
            try {
                fs.renameSync(next, current);
            } catch (error) {
                if (!retained) fs.renameSync(join(releases, name), path);
                throw error;
            }
            console.log("Activated " + opts.product + " " + manifest.version);
        } finally {
            fs.rmSync(stage, { recursive: true, force: true });
        }
    } finally {
        fs.closeSync(lock);
    }
}
