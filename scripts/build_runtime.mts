#!/usr/bin/env node
/**
 * The Runtime build command separates real material production from independent Expected verification into explicit
 * actions, and every child process runs under the existing bounded manager; the command does not generate trust
 * expectations, run candidate roles, grant source approval, sign installations, or mark products ready.
 * mac-inputs produces the five trees and original recipe, mac-stage consumes only external independent Expected input
 * and then delegates to the original stage, and v1-inputs uses the existing Linux/Windows release contract.
 * package consumes a completed static candidate and outputs an archive and checksums, preserves the failure scene, and
 * uses stable English categories for all standard logs.
 */
import { requirePresent } from "../packages/contracts/src/required.ts";
import { open, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute } from "node:path";
import {
    produceMacRuntimeInputs,
    stageProducedMacRuntime,
    type MacRuntimeProductionJob,
} from "../runtime/scripts/runtime-release.ts";
import { produceRuntimeV1, type RuntimeV1ProductionJob } from "../runtime/scripts/runtime-release-v1.ts";
import { packageRuntimeCandidate } from "../runtime/scripts/runtime-release-package.ts";
import { runBoundedAssetCli } from "../runtime/scripts/runtime-assets-ci-process.mjs";
import type { ExpectedPayloadInputs } from "../runtime/scripts/runtime-payload-inputs.ts";
import type { MacChromeLayout, MacRuntimeArch } from "../runtime/src/distribution/manifest-v2.ts";

/**
 * The command line accepts only the exact argument set for a fixed action and absolute host paths, and each argument
 * may appear only once; there is no environment-variable fallback, implicit download, default release version, or
 * trusted expectation derived from a candidate manifest. Standalone package requires a separate Mac policy document
 * to allow Framework linking; non-Mac platforms do not provide this document and keep the original no-link contract.
 */
function argumentsFor(command: string | undefined, args: string[]): Map<string, string> {
    const definitions: Record<string, { required: string[]; optional?: string[] }> = {
        "mac-inputs": { required: ["--job"] },
        "v1-inputs": { required: ["--job"] },
        "mac-stage": { required: ["--recipe", "--expected", "--input-root", "--output-parent", "--candidate"] },
        package: {
            required: ["--runtime-root", "--receipt", "--output-parent", "--candidate"],
            optional: ["--mac-policy"],
        },
    };
    const definition = command ? definitions[command] : undefined;
    if (!definition || args.length % 2) throw new Error("RUNTIME_BUILD_ARGUMENTS_INVALID");
    const allowed = [...definition.required, ...(definition.optional ?? [])],
        values = new Map<string, string>();
    for (let index = 0; index < args.length; index += 2) {
        const name = requirePresent(args[index]),
            value = requirePresent(args[index + 1]);
        if (
            !allowed.includes(name) ||
            values.has(name) ||
            !value ||
            value.startsWith("--") ||
            (name !== "--candidate" && !isAbsolute(value))
        )
            throw new Error("RUNTIME_BUILD_ARGUMENTS_INVALID");
        values.set(name, value);
    }
    if (definition.required.some((name) => !values.has(name))) throw new Error("RUNTIME_BUILD_ARGUMENTS_INVALID");
    return values;
}

/**
 * The outer JSON is read with a bounded read on the descriptor and compared for start/end identity, rejecting links,
 * hardlinks, and inputs over four MiB; successful parsing only means the data is readable, while producers and stages
 * still enforce their own exact contracts and source verification.
 * Raw parse exceptions, file contents, or arbitrary paths are never echoed, keeping user configuration material out of
 * build logs.
 */
async function inputBytes(path: string): Promise<Buffer> {
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > 4n * 1024n * 1024n)
        throw new Error("RUNTIME_BUILD_INPUT_INVALID");
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const opened = await handle.stat({ bigint: true });
        if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("RUNTIME_BUILD_INPUT_CHANGED");
        const bytes = await handle.readFile();
        const after = await handle.stat({ bigint: true });
        if (
            bytes.length !== Number(before.size) ||
            after.size !== before.size ||
            after.mtimeNs !== before.mtimeNs ||
            after.ctimeNs !== before.ctimeNs
        )
            throw new Error("RUNTIME_BUILD_INPUT_CHANGED");
        return bytes;
    } finally {
        await handle.close();
    }
}

/**
 * The top level dispatches only explicitly authorized source actions, does not fabricate cleanup or committed state on
 * error, and preserves the stable English category of the first underlying error; interruptions do not recursively
 * delete unknown build scenes, and actual descendant settlement boundaries remain confirmed by each producer and later
 * verification task.
 * This script itself does not call CI, tests, code review, or installers; a real build happens only when the operator
 * later explicitly runs the corresponding action.
 */
try {
    const command = process.argv[2];
    const flags = argumentsFor(command, process.argv.slice(3));
    const get = (name: string) => requirePresent(flags.get(name));
    let result: unknown;
    if (command === "mac-inputs") {
        const job = JSON.parse((await inputBytes(get("--job"))).toString()) as MacRuntimeProductionJob;
        result = await produceMacRuntimeInputs(job, runBoundedAssetCli);
    } else if (command === "v1-inputs") {
        const job = JSON.parse((await inputBytes(get("--job"))).toString()) as RuntimeV1ProductionJob;
        result = await produceRuntimeV1(job, runBoundedAssetCli);
    } else if (command === "mac-stage") {
        const expected = JSON.parse((await inputBytes(get("--expected"))).toString()) as ExpectedPayloadInputs;
        result = await stageProducedMacRuntime(
            await inputBytes(get("--recipe")),
            expected,
            get("--input-root"),
            get("--output-parent"),
            get("--candidate"),
        );
    } else {
        const mac = flags.has("--mac-policy")
            ? (JSON.parse((await inputBytes(get("--mac-policy"))).toString()) as {
                  arch: MacRuntimeArch;
                  layout: MacChromeLayout;
              })
            : undefined;
        result = await packageRuntimeCandidate({
            runtimeDirectory: get("--runtime-root"),
            receiptPath: get("--receipt"),
            outputParent: get("--output-parent"),
            candidateName: get("--candidate"),
            ...(mac ? { mac } : {}),
        });
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
    const code =
        error instanceof Error && /^[A-Z][A-Z0-9_]{1,100}$/.test(error.message)
            ? error.message
            : "RUNTIME_BUILD_FAILED";
    process.stderr.write(`${code}; owned build evidence is retained; no release approval was granted\n`);
    process.exitCode = 1;
}
