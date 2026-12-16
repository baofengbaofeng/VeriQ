// Exercise already signed candidate archives using only the pinned public key.
// Usage: node distribution/archive.test.mjs /path/to/packages /path/to/test.pub
import { strict as assert } from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { managedFixture } from "./managed-fixture.mjs";
import { native } from "./platform.mjs";
import { test } from "node:test";

const folder = resolve(process.argv[2]);
const key = resolve(process.argv[3]);
const products = JSON.parse(fs.readFileSync(join(import.meta.dirname, "products.json")));
const release = join(import.meta.dirname, "release.mjs");

function unpack(t, product) {
    const scratch = fs.mkdtempSync(join(tmpdir(), "veriq-candidate-"));
    const root = join(scratch, "verified");
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const file = `veriq-${product}-${products[product].version}-${native.label}.tar.gz`;
    const args = [release, "verify", "--archive", join(folder, file), "--key", key];
    execFileSync(process.execPath, [...args, "--out", root], { stdio: "inherit" });
    assert.ok(fs.existsSync(join(root, "sbom.cdx.json")));
    assert.ok(fs.existsSync(join(root, "locks/Cargo.lock")));
    return { root, file, args };
}

test("CLI is browser independent and modified payloads cannot pass signature verification", (t) => {
    const { root, file, args } = unpack(t, "cli");
    assert.equal(fs.existsSync(join(root, "engines")), false);
    const result = execFileSync(join(root, "bin/veriq" + native.suffix), ["--version"], {
        cwd: root,
        env: {},
        encoding: "utf8",
    });
    assert.equal(result.trim(), `veriq ${products.cli.version}`);
    for (const suffix of ["", ".sig", ".sha256"])
        fs.copyFileSync(join(folder, file + suffix), join(root, file + suffix));
    fs.appendFileSync(join(root, file), "tampered");
    args[3] = join(root, file);
    const bad = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /archive hash mismatch/);
});

test("relocated Runtime loads bundled Node, compiler and browser from a clean environment", async (t) => {
    const { root } = unpack(t, "runtime");
    if (native.platform === "linux") {
        fs.accessSync(join(root, "bin/veriq-agent-delegated"), fs.constants.X_OK);
        fs.accessSync(join(root, "deploy/linux/isolation/build-image"), fs.constants.X_OK);
        fs.accessSync(join(root, "deploy/linux/isolation/guest.mjs"), fs.constants.R_OK);
        for (const unit of ["veriq-agent.service", "worker-limits.conf"]) {
            fs.accessSync(join(root, "deploy/linux/systemd", unit), fs.constants.R_OK);
        }
    } else {
        fs.accessSync(
            join(root, native.windows ? "deploy/windows/services/install.ps1" : "deploy/macos/launchd/manage.sh"),
        );
    }
    const source = `export default async function test({page,data,expect}) {
        await page.setContent("<h1>OK</h1>");
        await expect(page.locator("h1")).toHaveText(data.title);
    }`;
    const built = JSON.parse(
        execFileSync(
            join(root, "engines/node/bin/node" + native.suffix),
            [join(root, "engines/packages/compiler/src/control.mjs")],
            {
                cwd: root,
                input: source,
                env: {},
                encoding: "utf8",
            },
        ),
    );
    assert.deepEqual(built.diagnostics, []);
    const run = async (script, data, secret) => {
        const supervisor = spawn(
            join(
                root,
                native.platform === "linux" ? "libexec/veriq-supervisor" : "bin/veriq-supervisor" + native.suffix,
            ),
            [],
            {
                cwd: root,
                stdio: ["pipe", "pipe", "inherit"],
                env: {
                    SystemRoot: process.env.SystemRoot,
                    PATH: native.windows ? join(process.env.SystemRoot, "System32") : "/usr/bin:/bin",
                    VERIQ_WORKER: join(root, "missing-worker.ts"),
                    PLAYWRIGHT_BROWSERS_PATH: join(root, "missing-browser"),
                    VERIQ_TRUSTED_TESTS: process.env.VERIQ_TRUSTED_TESTS ?? "",
                },
            },
        );
        t.after(() => supervisor.stdin.end());
        const done = once(supervisor, "exit");
        const send = (message) => supervisor.stdin.write(`${JSON.stringify(message)}\n`);
        const dir = join(root, randomUUID());
        send({
            type: "PREPARE",
            attempt_id: randomUUID(),
            device_id: "release-test",
            nonce: randomUUID(),
            fence: 1,
            script,
            data,
            dir,
        });
        const messages = [];
        for await (const line of createInterface({ input: supervisor.stdout })) {
            const event = JSON.parse(line);
            messages.push(event);
            if (event.type === "READY") {
                if (secret) assert.equal(event.locationVersion, 1);
                send({
                    type: "START",
                    budget_ms: 55000,
                    ...(secret ? { editor_secret: secret, location_version: 1 } : {}),
                });
            }
        }
        assert.deepEqual(await done, [0, null]);
        assert.deepEqual(
            messages.map((m) => m.type),
            ["READY", "STOPPED"],
        );
        const result = messages[1];
        assert.equal(result.outcome, "PASSED", result.reason);
        assert.equal(result.proof.drained, true);
        return { result, dir };
    };
    const { result } = await run(built.script, { title: "OK" });
    assert.deepEqual(
        result.artifacts.map((e) => e.name),
        ["trace.zip", "screenshot.png"],
    );
    const managed = await managedFixture(
        t,
        join(root, "engines/node/bin/node" + native.suffix),
        join(root, "engines/packages"),
    );
    const observed = await run(managed.script, managed.data, managed.secret);
    const events = fs
        .readFileSync(join(observed.dir, "events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const summary = events.find((e) => e.type === "CASE_RESULT").result;
    assert.equal(summary.locations.v, 1);
    assert.deepEqual(
        summary.locations.steps.map((s) => s.node),
        [1, 2],
    );
    assert.deepEqual(
        summary.steps.map((s) => s.status),
        ["PASSED", "PASSED"],
    );
    assert(!JSON.stringify(summary).includes(managed.secret[0].token));
});
