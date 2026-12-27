// Exercise the deployment entry point without starting a real service on a negative case.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("unapproved CentOS servers never reach compose up, but recovery can still stop them", () => {
    const bin = mkdtempSync(join(tmpdir(), "veriq-image-"));
    try {
        writeFileSync(join(bin, "docker"), '#!/bin/sh\nprintf "%s\\n" "$*"\n', { mode: 0o700 });
        const run = (script) =>
            spawnSync("bash", ["deploy/standalone/" + script + ".sh", "--compose"], {
                env: { PATH: bin + ":" + process.env.PATH, VERIQ_SERVER_IMAGE: "unapproved:latest" },
                encoding: "utf8",
            });
        const start = run("start");
        assert.notEqual(start.status, 0, "unsigned mutable image admitted");
        assert.doesNotMatch(start.stdout, /up -d/);
        const stop = run("stop");
        assert.equal(stop.status, 0);
        assert.match(stop.stdout, /compose .* stop/);
    } finally {
        rmSync(bin, { recursive: true, force: true });
    }
});

import { generateKeyPairSync, sign } from "node:crypto";
import { authenticate } from "../../../deploy/centos/images.mjs";

const keys = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
const trust = keys.map(({ publicKey }) => publicKey.export({ type: "spki", format: "der" }).subarray(-32));
const image = "registry.fixture.internal/veriq/server@sha256:" + "1".repeat(64);
const record = {
    version: 1,
    role: "server",
    image,
    imageId: "sha256:" + "2".repeat(64),
    baseDigest: "sha256:a1801b843b1bfaf77c501e7a6d3f709401a1e0c83863037fa3aab063a7fdb9dc",
    owner: "Fixture maintainer",
    patchSource: "https://packages.fixture.internal/snapshot",
    rollbackImage: "registry.fixture.internal/veriq/server@sha256:" + "3".repeat(64),
    issuedAt: 100,
    expiresAt: 200,
    rpms: ["centos-linux-release-0:8.4-1.2105.el8.noarch\tRSA/SHA256, Key ID 05b555b38483c65d"],
};
const encode = (data) => Buffer.from(JSON.stringify(data) + "\n");
const signed = (bytes) => keys.map(({ privateKey }) => sign(null, bytes, privateKey));

test("two independent image signers bind the role, immutable pin, inventory and expiry", () => {
    const bytes = encode(record);
    const signatures = signed(bytes);
    assert.deepEqual(authenticate(bytes, signatures, trust, "server", image, 100), record);
    for (const now of [99, 200, 201]) assert.throws(() => authenticate(bytes, signatures, trust, "server", image, now));
    assert.throws(() => authenticate(bytes, signatures, trust, "skill", image, 101));
    assert.throws(() => authenticate(bytes, signatures, trust, "server", record.rollbackImage, 101));
    assert.throws(() => authenticate(bytes, signatures, [trust[0], trust[0]], "server", image, 101));
    assert.throws(() => authenticate(bytes, signatures.slice().reverse(), trust, "server", image, 101));
    const tampered = encode({ ...record, rpms: [...record.rpms, "extra"] });
    assert.throws(() => authenticate(tampered, signatures, trust, "server", image, 101));
    const self = generateKeyPairSync("ed25519");
    assert.throws(() =>
        authenticate(bytes, [sign(null, bytes, self.privateKey), signatures[1]], trust, "server", image, 101),
    );
});

test("even signed placeholders, Vault-only records and unsigned package headers fail closed", () => {
    for (const change of [
        { owner: "  " },
        { owner: "TODO" },
        { owner: "placeholder" },
        { patchSource: "https://vault.centos.org/8.4.2105/" },
        { patchSource: "https://example.com/unmaintained" },
        { patchSource: "http://patches.internal/set" },
        { patchSource: "https://user@patches.internal/set" },
        { rpms: [] },
        { rpms: [...record.rpms, "z-0:1.x86_64\t(none)"] },
        { rollbackImage: image },
        { imageId: "latest" },
        { baseDigest: record.imageId },
        { key: trust[0] },
    ]) {
        const bytes = encode({ ...record, ...change });
        assert.throws(() => authenticate(bytes, signed(bytes), trust, "server", image, 101));
    }
});
