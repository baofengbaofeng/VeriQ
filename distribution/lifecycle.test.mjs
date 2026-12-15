// Independent test releases. No system-wide installation, networking or persistent keys.
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture(t) {
    const folder = fs.mkdtempSync(join(tmpdir(), "veriq-install-test-"));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const key = join(folder, "test.pub");
    fs.writeFileSync(key, publicKey.export({ type: "spki", format: "pem" }));
    const root = join(folder, "app");
    fs.mkdirSync(root);
    fs.writeFileSync(join(root, "keep"), "operator data");
    // A new installer carries the version of the matching release.
    const installer = join(folder, "distribution");
    fs.cpSync(import.meta.dirname, installer, { recursive: true });
    const release = join(installer, "release.mjs");
    const prepare = (version) => {
        const file = join(installer, "products.json");
        const products = JSON.parse(fs.readFileSync(file));
        products.cli.version = version;
        fs.writeFileSync(file, JSON.stringify(products));
        const tree = fs.mkdtempSync(join(folder, "tree-"));
        fs.mkdirSync(join(tree, "bin"));
        const body = Buffer.from("#!/bin/sh\necho " + version + "\n");
        fs.writeFileSync(join(tree, "bin/veriq"), body, { mode: 0o755 });
        const manifest = {
            schema: 1,
            product: "cli",
            version,
            target: "x86_64-unknown-linux-gnu",
            roles: ["veriq"],
            files: [{ path: "bin/veriq", size: body.length, executable: true, sha256: hash(body) }],
        };
        fs.writeFileSync(join(tree, "manifest.json"), JSON.stringify(manifest));
        const name = "veriq-cli-" + version + "-linux-x64.tar.gz";
        const archive = join(folder, name);
        execFileSync("tar", ["-czf", archive, "-C", tree, "."]);
        const digest = Buffer.from(hash(fs.readFileSync(archive)) + "  " + name + "\n");
        fs.writeFileSync(archive + ".sha256", digest);
        fs.writeFileSync(archive + ".sig", sign(null, digest, privateKey));
        return archive;
    };
    const call = (action, archive, success = true, product = "cli") => {
        const args = [release, action, "--root", root, "--product", product];
        if (archive) args.push("--archive", archive, "--key", key);
        const result = spawnSync(process.execPath, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        assert.equal(result.status === 0, success, result.stderr);
        return result.stderr;
    };
    return { root, prepare, call, current: join(root, "current") };
}

test("upgrade and uninstall preserve state and refuse active, foreign and modified trees", (t) => {
    const { root, prepare, call, current } = fixture(t);
    const first = prepare("0.1.0");
    call("install", first, false, "server");
    call("install", first);
    call("install", first, false);
    const old = fs.readlinkSync(current);
    const next = prepare("0.2.0");
    const file = join(current, "bin/veriq");
    const version = () => execFileSync(file, { encoding: "utf8" }).trim();
    assert.equal(version(), "0.1.0");
    fs.appendFileSync(next, "tamper");
    call("upgrade", next, false);
    assert.equal(fs.readlinkSync(current), old);
    prepare("0.2.0");
    const lock = fs.openSync(root, "r");
    execFileSync("flock", ["-sn", "3"], { stdio: ["ignore", "pipe", "pipe", lock] });
    try {
        assert.match(call("upgrade", next, false), /active/);
        assert.match(call("uninstall", null, false), /active/);
    } finally {
        fs.closeSync(lock);
    }
    call("upgrade", next);
    assert.ok(fs.existsSync(join(root, old)));
    assert.equal(version(), "0.2.0");
    call("upgrade", prepare("0.1.0"), false);
    assert.equal(version(), "0.2.0");
    call("uninstall", null, false, "server");
    const extra = join(current, "user-data");
    fs.writeFileSync(extra, "extra");
    call("uninstall", null, false);
    assert.equal(fs.readFileSync(extra, "utf8"), "extra");
    fs.unlinkSync(extra);
    call("uninstall");
    assert.equal(fs.existsSync(current), false);
    assert.deepEqual(fs.readdirSync(join(root, "releases")), []);
    assert.equal(fs.readFileSync(join(root, "keep"), "utf8"), "operator data");
});

test("unmanaged links are not followed", (t) => {
    const { root, prepare, call, current } = fixture(t);
    fs.symlinkSync("..", current);
    call("install", prepare("0.1.0"), false);
    call("uninstall", null, false);
    assert.equal(fs.readlinkSync(current), "..");
    assert.ok(fs.existsSync(join(root, "keep")));
});

test("rollback only activates a retained, reauthenticated release and preserves the newer tree", (t) => {
    const { root, prepare, call, current } = fixture(t);
    call("install", prepare("0.1.0"));
    const first = fs.readlinkSync(current);
    call("upgrade", prepare("0.2.0"));
    const second = fs.readlinkSync(current);
    call("rollback", prepare("0.2.0"), false);
    call("rollback", prepare("0.0.9"), false);
    const candidate = prepare("0.1.0");
    fs.appendFileSync(candidate, "tampered");
    call("rollback", candidate, false);
    assert.equal(fs.readlinkSync(current), second);
    call("rollback", prepare("0.1.0"));
    assert.equal(fs.readlinkSync(current), first);
    assert.ok(fs.existsSync(join(root, second)));
    call("upgrade", prepare("0.2.0"));
    assert.equal(fs.readlinkSync(current), second);
    assert.equal(fs.readFileSync(join(root, "keep"), "utf8"), "operator data");
});
