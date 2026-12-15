// Run after the pinned native release builds. This entry point makes disposable
// test candidates only. No production signing material is accepted here.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { native, launcher } from "./platform.mjs";

const scratch = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "veriq-native-"));
const products = JSON.parse(fs.readFileSync(join(import.meta.dirname, "products.json")));
const out = resolve(process.argv[2]);
const release = join(import.meta.dirname, "release.mjs");
const node = (...args) => execFileSync(process.execPath, args, { stdio: "inherit" });
const bin = resolve(process.env.CARGO_TARGET_DIR ?? "target", "release");
try {
    fs.mkdirSync(out);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const key = join(scratch, "test.pem");
    const pub = join(out, "test.pub");
    fs.writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    fs.writeFileSync(pub, publicKey.export({ type: "spki", format: "pem" }));
    for (const product of ["cli", "runtime", "desktop"]) {
        node(
            release,
            "build",
            "--product",
            product,
            "--key",
            key,
            "--out",
            out,
            "--bin",
            bin,
            "--desktop",
            join(bin, "veriq-desktop" + native.suffix),
        );
        const archive = join(out, `veriq-${product}-${products[product].version}-${native.label}.tar.gz`);
        const root = join(scratch, product + " installation");
        const stable = ["--root", root, "--product", product];
        node(release, "install", ...stable, "--archive", archive, "--key", pub);
        const current = join(root, "current");
        for (const role of products[product].roles) assert(fs.statSync(join(current, "bin", launcher(role))).isFile());
        fs.writeFileSync(join(root, "keep"), "operator data");
        node(release, "uninstall", ...stable);
        assert(!fs.existsSync(current));
        assert.equal(fs.readFileSync(join(root, "keep"), "utf8"), "operator data");
    }
    node(join(import.meta.dirname, "archive.test.mjs"), out, pub);
} finally {
    fs.rmSync(scratch, { force: true, recursive: true });
}
