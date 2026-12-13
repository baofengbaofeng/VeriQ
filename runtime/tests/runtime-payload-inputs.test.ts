import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import {
    parseRuntimePayloadInputs as parse,
    verifyRuntimePayloadInputs as verify,
    RuntimePayloadError,
    admitRuntimePayloadInputs,
} from "../scripts/runtime-payload-inputs.ts";
import { fixture, model, bytes, hash } from "./fixtures/runtime-payload.ts";

/**
 * Error assertions must go through the formal exception type and fixed classification; an arbitrary TypeError or
 * module load failure must not substitute for the expected behavior. Messages contain only stable classification,
 * and it also verifies that the input stage fabricates no candidate directory or cleanup success.
 */
export function rejects(code: string) {
    return (e: unknown) =>
        e instanceof RuntimePayloadError &&
        e.code === code &&
        e.phase === "INPUTS" &&
        e.cleanup === "NOT_NEEDED" &&
        e.candidateDirectory === null &&
        e.message === code;
}
for (const arch of ["x64", "arm64"] as const)
    test(`complete ${arch} directories return frozen inspection with all pending boundaries`, async () =>
        fixture(async (f) => {
            const recipeBytes = await f.save();
            const parsed = parse(recipeBytes, f.expected);
            assert.equal(parsed.target.arch, arch);
            assert.ok(Object.isFrozen(parsed.tools));
            const report = await verify(recipeBytes, f.expected, { inputRoot: f.root });
            assert.equal(report.kind, "MAC_RUNTIME_INPUT_INSPECTION");
            assert.equal(report.graphStatus, "STATIC_REFERENCES_VERIFIED");
            assert.deepEqual(report.pending, [
                "ARCHIVE_MEMBERS",
                "NPM_ARCHIVE_CONTENT_AND_GRAPH",
                "CHROME_PHYSICAL_LAYOUT",
                "TARGET_EXECUTION_AND_PROVENANCE",
                "FINAL_PAYLOAD_V2",
            ]);
            assert.equal(report.trees.execution.fileCount, 8);
            assert.ok(Object.isFrozen(report.trees.entries.inventory.files));
            assert.ok(Object.isFrozen(report.checkedEvidence));
            assert.equal(new Set(report.checkedEvidence.map((r) => r.path)).size, report.checkedEvidence.length);
            assert.ok(report.checkedEvidence.some((r) => r.path === "archives/node.tar.gz"));
        }, model(arch)));

test("recipe schema rejects missing unknown wrong-type malformed hashes and declaration limits", () => {
    for (const change of [
        (r: Record<string, unknown>) => delete r.kind,
        (r: Record<string, unknown>) => (r.extra = true),
        (r: Record<string, unknown>) => (r.tools = null),
        (r: Record<string, unknown>) => ((r.source as Record<string, unknown>).commit = "secret"),
    ]) {
        const f = model();
        const r = JSON.parse(bytes(f.recipe).toString()) as Record<string, unknown>;
        change(r);
        const input = bytes(r);
        assert.throws(
            () => parse(input, { ...f.expected, recipeSha256: hash(input) }),
            rejects("PAYLOAD_INPUT_INVALID"),
        );
    }
    const f = model();
    f.recipe.node.file.sizeBytes = 2 ** 31 + 1;
    const b = f.seal();
    assert.throws(() => parse(b, f.expected), rejects("PAYLOAD_LIMIT"));
});

test("independent expected fields cannot be self-bootstrapped from recipe", () => {
    const f = model(),
        b = f.seal();
    for (const key of [
        "recipeSha256",
        "commit",
        "sourceBindingSha256",
        "pnpmLockSha256",
        "chromeLayoutSha256",
    ] as const) {
        const expected = structuredClone(f.expected);
        expected[key] = key === "commit" ? "b".repeat(40) : "e".repeat(64);
        assert.throws(() => parse(b, expected), rejects("PAYLOAD_EXPECTED_MISMATCH"));
    }
    for (const key of ["productVersion", "nodeVersion", "engineVersion", "arch"] as const) {
        const expected = structuredClone(f.expected);
        if (key === "arch") expected.target.arch = "arm64";
        else expected.target[key] = "24.0.1";
        assert.throws(() => parse(b, expected), rejects("PAYLOAD_EXPECTED_MISMATCH"));
    }
});

test("caller mutation after admission cannot change bytes expected or root policy", async () =>
    fixture(async (f) => {
        const b = await f.save(),
            expected = structuredClone(f.expected),
            options = { inputRoot: f.root };
        const task = verify(b, expected, options);
        b.fill(0);
        expected.target.arch = "arm64";
        expected.pnpmLockSha256 = "e".repeat(64);
        options.inputRoot = "/unrelated";
        assert.equal((await task).recipe.target.arch, "x64");
    }));

/**
 * The CLI child process runs only the local Node and the formal inspect file and launches no executable input
 * content; stdout must be a single complete report, and stderr errors must not leak parameters, paths, or secret
 * text from the recipe.
 */
async function cli(args: string[]) {
    return await new Promise<{ code: number | null; out: string; err: string }>((done) => {
        const p = spawn(
            process.execPath,
            ["--import", "tsx", resolve(import.meta.dirname, "../scripts/inspect-macos-runtime-inputs.mjs"), ...args],
            { cwd: resolve(import.meta.dirname, ".."), stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "",
            err = "";
        p.stdout.on("data", (b) => (out += b));
        p.stderr.on("data", (b) => (err += b));
        p.on("close", (code) => done({ code, out, err }));
    });
}
test("actual inspect CLI emits complete JSON and rejects duplicate unknown missing flags", async () =>
    fixture(async (f) => {
        await writeFile(join(f.root, "inputs.json"), await f.save());
        await writeFile(join(f.root, "expected.json"), bytes(f.expected));
        const args = [
            "--inputs",
            join(f.root, "inputs.json"),
            "--expected",
            join(f.root, "expected.json"),
            "--input-root",
            f.root,
        ];
        const ok = await cli(args);
        assert.equal(ok.code, 0, ok.err);
        assert.equal(JSON.parse(ok.out).pending.length, 5);
        assert.equal(ok.err, "");
        for (const bad of [[...args, "--unknown", "secret"], [...args, "--inputs", "secret"], args.slice(0, -1)]) {
            const result = await cli(bad);
            assert.notEqual(result.code, 0);
            assert.equal(result.out, "");
            assert.match(result.err, /PAYLOAD_INPUT_INVALID.*INPUTS.*NOT_NEEDED/);
            assert.ok(!result.err.includes("secret"));
        }
    }));

/**
 * Exact DTO acceptance selects nested objects one by one from a complete sample, respectively deleting a required
 * field, adding an unknown field, or replacing it with the wrong type; the outer byte digest is rebound each time,
 * ensuring rejection comes from structural validation rather than an unrelated recipe hash threshold.
 */
test("every populated recipe DTO rejects required unknown and wrong-type mutations", () => {
    const seed = model(),
        locations: (string | number)[][] = [];
    const visit = (value: unknown, path: (string | number)[]) => {
        if (Array.isArray(value)) {
            if (value.length) visit(value[0], [...path, 0]);
        } else if (value && typeof value === "object") {
            locations.push(path);
            for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
        }
    };
    visit(seed.recipe, []);
    for (const location of locations)
        for (const action of ["missing", "unknown", "type"]) {
            const value = JSON.parse(bytes(seed.recipe).toString()) as Record<string, unknown>;
            let selected: unknown = value;
            for (const key of location) selected = (selected as Record<string | number, unknown>)[key];
            const object = selected as Record<string, unknown>,
                key = requirePresent(Object.keys(object)[0]);
            if (action === "missing") delete object[key];
            else if (action === "unknown") object.unexpected = "secret";
            else object[key] = false;
            const b = bytes(value);
            assert.throws(
                () => parse(b, { ...seed.expected, recipeSha256: hash(b) }),
                rejects("PAYLOAD_INPUT_INVALID"),
            );
        }
});

/**
 * The bounded CLI cancellation carrier observes the archive's first real read block before signaling the same
 * inspect process, without relying on sleep to guess startup time; an optional stalled close is used only to observe
 * the second signal and INCOMPLETE after the deadline, and the host closes resources after all carriers exit.
 */
async function cancellation(
    root: string,
    signal: "SIGINT" | "SIGTERM",
    closeMode: "normal" | "second" | "timeout" = "normal",
) {
    const hold = closeMode !== "normal";
    const source =
        `process.argv.splice(1,0,'inspect');import fs from 'node:fs/promises';import{syncBuiltinESMExpor` +
        `ts}from'node:module';const alive=setInterval(()=>{},1000);const original=fs.open;fs.open=async(...args)=>{` +
        `const handle=await original(...args);if(String(args[0]).endsWith('/archives/node.tar.gz')){` +
        `${
            hold
                ? "handle.close=()=>{process.stderr.write('TEST_C" +
                  ["LOSE_STARTED\\n');retur" + "n new Promise(()=>{});};"]
                : ""
        }` +
        `const originalStream=handle.createReadStream.bind(handle);handle.createReadStream=options=` +
        `>{const stream=originalStream({...options,highWaterMark:1});stream.once('data',()=>{st` +
        `ream._read=()=>{};process.stderr.write('TEST_READ_STARTED\\n');});return stream;};}ret` +
        `urn handle;};syncBuiltinESMExports();try{await import(` +
        `${JSON.stringify(
            resolve(import.meta.dirname, "../scripts/inspect-macos-runtime-inputs" + ".mjs"),
        )});}finally{clearInterval(alive);}`;
    return await new Promise<{ code: number | null; out: string; err: string }>((done, reject) => {
        const child = spawn(
            process.execPath,
            [
                "--import",
                "tsx",
                "--input-type=module",
                "-e",
                source,
                "--",
                "--inputs",
                join(root, "inputs.json"),
                "--expected",
                join(root, "expected.json"),
                "--input-root",
                root,
            ],
            { cwd: resolve(import.meta.dirname, ".."), stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "",
            err = "",
            sent = false,
            second = false;
        let timedOut: "setup" | "cancellation" | undefined;
        const stopAfter = (phase: "setup" | "cancellation", duration: number) =>
            setTimeout(() => {
                timedOut = phase;
                child.kill("SIGKILL");
            }, duration);
        // The fixture sends the first signal only after receiving the real read-start marker and then enables
        // eight-second exit observation, while source loading and file readiness have their own preparation limits.
        let timer = stopAfter("setup", 30000);
        child.stdout.on("data", (b) => (out += b));
        child.stderr.on("data", (b) => {
            err += b;
            if (timedOut) return;
            if (!sent && err.includes("TEST_READ_STARTED")) {
                sent = true;
                clearTimeout(timer);
                timer = stopAfter("cancellation", 8000);
                child.kill(signal);
            }
            if (closeMode === "second" && !second && err.includes("TEST_CLOSE_STARTED")) {
                second = true;
                child.kill(signal);
            }
        });
        child.on("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            if (timedOut) reject(new Error(`CLI cancellation test timed out during ${timedOut}`));
            else done({ code, out, err });
        });
    });
}

/**
 * Both normal interruptions occur during an actual file read, and the exit codes respectively correspond to standard
 * SIGINT and SIGTERM, so the report can only be a cancellation error; the carrier controls only read scheduling and
 * executes no input program or forwards signals to other processes.
 */
test("actual inspect CLI cancels mid-read with no success report", async () =>
    fixture(async (f) => {
        await writeFile(join(f.root, "inputs.json"), await f.save());
        await writeFile(join(f.root, "expected.json"), bytes(f.expected));
        for (const signal of ["SIGINT", "SIGTERM"] as const) {
            const result = await cancellation(f.root, signal);
            assert.equal(result.code, signal === "SIGINT" ? 130 : 143, result.err);
            assert.equal(result.out, "");
            assert.match(result.err, /PAYLOAD_CANCELLED phase=INPUTS cleanup=NOT_NEEDED/);
            assert.ok(!result.err.includes("INCOMPLETE"));
        }
    }));

/**
 * When handle closure cannot be confirmed, the second signal and five-second deadline must honestly retain
 * INCOMPLETE, and cleanup must not be declared complete just because input verification has no scratch; the test
 * carrier's blocking close does not modify the input, and forcing the child process to exit affects only its own
 * handles.
 */
test("actual inspect CLI second signal and close deadline report incomplete", async () =>
    fixture(async (f) => {
        await writeFile(join(f.root, "inputs.json"), await f.save());
        await writeFile(join(f.root, "expected.json"), bytes(f.expected));
        for (const mode of ["second", "timeout"] as const) {
            const result = await cancellation(f.root, "SIGTERM", mode);
            assert.equal(result.code, 143, result.err);
            assert.equal(result.out, "");
            assert.match(result.err, /TEST_CLOSE_STARTED/);
            assert.match(result.err, /PAYLOAD_CANCELLED phase=INPUTS cleanup=INCOMPLETE/);
        }
    }));

/**
 * The new trailing context copies only stage and directory scalars, and the original three arguments still keep
 * their input-stage and empty-candidate semantics; shared admission must create independent bytes and policy for
 * each call, so later caller mutation cannot affect binding between real consumers.
 */
test("intake error context copies scalars while legacy constructor stays compatible", () => {
    const context = { phase: "INTAKE" as const, candidateDirectory: "/controlled/candidate" };
    const error = new RuntimePayloadError("PAYLOAD_IO", "EIO", "CONFIRMED", context);
    context.candidateDirectory = "/changed";
    assert.equal(error.phase, "INTAKE");
    assert.equal(error.candidateDirectory, "/controlled/candidate");
    assert.equal(new RuntimePayloadError("PAYLOAD_IO").phase, "INPUTS");
    assert.equal(new RuntimePayloadError("PAYLOAD_IO").candidateDirectory, null);
    assert.ok(Object.isFrozen(error));
});

/**
 * Internal shared admission still copies caller bytes and an independent expected policy on every call, and parse
 * and verify do not depend on a reusable old admission object; the read-only policy does not freeze the caller, while
 * a TypedArray retains private ownership rather than pretending Object.freeze can protect writes to its elements.
 */
test("shared consumed admission returns independent bytes and policy each call", () => {
    const f = model(),
        input = f.seal(),
        expected = structuredClone(f.expected);
    const one = admitRuntimePayloadInputs(input, expected),
        two = admitRuntimePayloadInputs(input, expected);
    one.bytes.fill(0);
    input.fill(0);
    expected.target.arch = "arm64";
    assert.equal(hash(two.bytes), f.expected.recipeSha256);
    assert.equal(two.expected.target.arch, "x64");
    assert.ok(Object.isFrozen(two.expected.target));
    assert.notEqual(one.expected, two.expected);
});
