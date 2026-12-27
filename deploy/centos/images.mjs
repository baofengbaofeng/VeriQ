// Only the host can bind a registry digest to a local image ID. The server checks the same
// external approvals again at startup. Neither a build context nor a candidate supplies keys.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const directory = "/etc/veriq/centos";
const base = "sha256:a1801b843b1bfaf77c501e7a6d3f709401a1e0c83863037fa3aab063a7fdb9dc";
const roles = { server: "65534:65534", skill: "65534:65534", "executor-base": "", executor: "65532:65532" };
const digest = /^sha256:[0-9a-f]{64}$/;
const registry = /^[a-z0-9][a-z0-9.\-_:]*(?:\/[a-z0-9][a-z0-9._-]*)+(?::[a-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const release = "centos-linux-release-0:8.4-1.2105.el8.noarch\t";
const query = ["-qa", "--qf", "%{NAME}-%{EPOCHNUM}:%{VERSION}-%{RELEASE}.%{ARCH}\\t%{RSAHEADER:pgpsig}\\n"];
const self = fileURLToPath(import.meta.url);
const docker = (...args) =>
    execFileSync("docker", args, { timeout: 30000, encoding: "utf8", maxBuffer: 1024 * 1024 }).trimEnd();

function packages(text) {
    const list = text.trimEnd().split("\n").sort();
    assert(
        list.some((line) => line.startsWith(release)),
        "Expected CentOS Linux 8.4.2105",
    );
    for (const line of list) {
        // RPM records imported verification keys as metadata. Keep them in the signed list.
        if (/^gpg-pubkey-0:[a-f0-9]{8}-[a-f0-9]{8}\.\(none\)\t\(none\)$/.test(line)) continue;
        assert(/^[^\s]+\t.+Key ID [a-f0-9]{16}$/.test(line), "Unsigned or unrecognized RPM header");
    }
    return list;
}

function pinned(role, image) {
    assert(Object.hasOwn(roles, role));
    assert(typeof image === "string" && (role === "executor" ? digest : registry).test(image));
}

// The candidate runs with a read-only root, no capabilities, no networking and no host mounts.
// These are inventory observations. Signature authorization is separate.
export function inventory(image, role) {
    assert(digest.test(image) || registry.test(image));
    const [info] = JSON.parse(docker("image", "inspect", image));
    assert(info.Os === "linux" && info.Architecture === "amd64" && digest.test(info.Id));
    assert(!info.Config.Volumes && !info.Config.OnBuild);
    if (role) {
        pinned(role, image);
        assert.equal(info.Config.Labels?.["org.opencontainers.image.base.digest"], base);
        assert.equal(info.Config.Labels?.["org.veriq.image.role"], role);
        assert.equal(info.Config.User ?? "", roles[role]);
        assert(image === info.Id || info.RepoDigests.includes(image));
    }
    const rpm = docker(
        "run",
        "--rm",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user=65534:65534",
        "--pids-limit=32",
        "--memory=128m",
        "--cpus=1",
        "--env=LC_ALL=C",
        "--env=TZ=UTC",
        "--entrypoint=/usr/bin/rpm",
        info.Id,
        ...query,
    );
    return { imageId: info.Id, rpms: packages(rpm) };
}

function source(url, owner) {
    assert(typeof owner === "string" && owner.trim() === owner && owner.length > 0 && owner.length <= 160);
    assert(!/^(?:unknown|tbd|none|test|owner|todo|example|placeholder|待定|示例|占位)(?:\b|$)/i.test(owner));
    assert(!/[<>\p{Cc}]/u.test(owner));
    const parsed = new URL(url);
    assert(url === parsed.href && parsed.protocol === "https:" && !parsed.username && !parsed.password);
    assert(!parsed.search && !parsed.hash && parsed.pathname !== "/" && parsed.hostname.includes("."));
    assert(!/^[0-9.]+$/.test(parsed.hostname));
    assert(
        !/(^|\.)(vault\.centos\.org|example\.(net|com|org)|example|test|invalid|localhost)\.?$/i.test(parsed.hostname),
    );
}

function check(record, role, image, now) {
    pinned(role, image);
    const { owner, patchSource, rollbackImage, issuedAt, expiresAt, imageId, rpms } = record;
    const fields = [
        "version",
        "role",
        "image",
        "imageId",
        "baseDigest",
        "owner",
        "patchSource",
        "rollbackImage",
        "issuedAt",
        "expiresAt",
        "rpms",
    ];
    assert.deepEqual(Object.keys(record).sort(), fields.sort());
    assert.equal(record.version, 1);
    assert(record.role === role && record.image === image && record.baseDigest === base);
    assert(digest.test(imageId) && (role !== "executor" || image === imageId));
    pinned(role, rollbackImage);
    assert(rollbackImage.split("@").pop() !== image.split("@").pop());
    assert(Number.isSafeInteger(issuedAt) && Number.isSafeInteger(expiresAt));
    assert(issuedAt > 0 && issuedAt <= now && now < expiresAt, "Expired or future approval");
    source(patchSource, owner);
    assert.deepEqual(packages(rpms.join("\n")), rpms);
}

// Both signatures bind the complete RPM inventory and the exact image, including its rollback pin.
// Use independent raw Ed25519 public keys. Never accept a public key from the signed record.
export function authenticate(record, signatures, keys, role, image, now) {
    assert(record.length <= 1024 * 1024 && keys.length === 2 && !keys[0].equals(keys[1]));
    for (const [i, bytes] of keys.entries()) {
        assert(bytes.length === 32 && signatures[i].length === 64);
        const key = createPublicKey({
            key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), bytes]),
            type: "spki",
            format: "der",
        });
        assert(verify(null, record, key, signatures[i]), "Invalid image approval");
    }
    const parsed = JSON.parse(record);
    assert.equal(JSON.stringify(parsed) + "\n", record.toString("utf8"));
    check(parsed, role, image, now);
    return parsed;
}

function trusted(name) {
    const file = join(directory, name);
    const meta = lstatSync(file);
    assert(meta.isFile() && meta.uid === 0 && !(meta.mode & 0o022) && meta.size <= 1024 * 1024);
    return readFileSync(file);
}

function approve(role, image, inside = false) {
    pinned(role, image);
    const signers = ["maintainer", "release"];
    const approved = authenticate(
        trusted(role + ".json"),
        signers.map((s) => trusted(role + "." + s + ".sig")),
        signers.map((s) => trusted(s + ".pub")),
        role,
        image,
        Date.now() / 1000,
    );
    if (inside) {
        const rpm = execFileSync("/usr/bin/rpm", query, {
            env: { LC_ALL: "C", TZ: "UTC" },
            encoding: "utf8",
            timeout: 15000,
        });
        assert.deepEqual(packages(rpm), approved.rpms);
    } else {
        const actual = inventory(image, role);
        assert.equal(actual.imageId, approved.imageId);
        assert.deepEqual(actual.rpms, approved.rpms);
    }
    assert(Date.now() / 1000 < approved.expiresAt, "Image approval expired during verification");
}

function main([action, role, image, owner, patchSource, expiry, rollbackImage]) {
    if (action === "inventory") {
        console.log(JSON.stringify(inventory(role)));
    } else if (action === "propose") {
        const issuedAt = Math.floor(Date.now() / 1000);
        const record = {
            version: 1,
            role,
            image,
            ...inventory(image, role),
            baseDigest: base,
            owner,
            patchSource,
            rollbackImage,
            issuedAt,
            expiresAt: Number(expiry),
        };
        check(record, role, image, issuedAt);
        console.log(JSON.stringify(record));
    } else if (action === "verify") {
        approve(role, image);
        console.log(image);
    } else if (action === "entrypoint") {
        approve("server", process.env.VERIQ_SERVER_IMAGE, true);
    } else if (action === "compose") {
        assert(["cluster", "standalone"].includes(role));
        const ref = process.env.VERIQ_SERVER_IMAGE;
        const args = ["compose", "-f", join(dirname(self), "..", role, "compose.yaml")];
        approve("server", ref);
        const images = docker(...args, "config", "--images").split("\n");
        assert(images.length > 0 && images.every((item) => item === ref));
        execFileSync("docker", [...args, "up", "--pull", "never", "--no-build", "-d"], { stdio: "inherit" });
    } else throw new Error("Unknown image action");
}

// Early Node 24 builds lack import.meta.main. Always recognize the installed current symlink.
const entry = process.argv[1];
if (entry && (resolve(entry) === self || (existsSync(entry) && realpathSync(entry) === self))) {
    try {
        main(process.argv.slice(2));
    } catch {
        console.error(
            "CentOS image admission failed. Check local digest, role, RPM inventory and both current approvals.",
        );
        process.exitCode = 1;
    }
}
