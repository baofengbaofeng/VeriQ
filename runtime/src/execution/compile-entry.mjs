/**
 * This file is the compile entry bridge module inside the worker, loading only the compiler in the pinned release and
 * accepting no DSL or out-of-bundle path to choose the compiler (compile-entry/ASSET_VALIDATION_FAILED).
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import * as compiler from "./engine/compiler/src/index.ts";
import { canonicalBytes } from "@veriq/contracts";
const invocation = JSON.parse(await readFile(new URL("./invocation.json", import.meta.url), "utf8"));
const root = invocation.work;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const release = JSON.parse(await readFile(join(root, "release.json"), "utf8"));
const vendor = {};
for (const file of release.files)
    if (file.path.startsWith("vendor/")) vendor[file.path] = await readFile(join(root, file.path));
const distribution = {
    engineVersion: release.engineVersion,
    runnerSdkVersion: release.runnerSdkVersion,
    dependencies: release.dependencies,
    packageJson: await readFile(join(root, "package.json")),
    packageLock: await readFile(join(root, "package-lock.json")),
    files: vendor,
};
let result;
let diagnostics;
if (invocation.kind === "CLEANUP") result = { kind: "READY" };
else
    try {
        if (invocation.datasetProtected && (await import("@veriq/runner-sdk")).datasetEvidencePolicyVersion !== 2)
            throw new Error("DATASET_EVIDENCE_POLICY_REQUIRED");
        const projected = JSON.parse(await readFile(join(root, "source/asset-snapshot.json"), "utf8"));
        const connected = projected.schemaVersion === "2.0";
        if (connected && typeof compiler.projectConnectedSource !== "function")
            throw new Error("CONNECTED_COMPILER_REQUIRED");
        const provider = connected ? await import("./provider.mjs") : undefined;
        const source = !connected
            ? projected
            : invocation.kind === "VALIDATE"
              ? await provider.readStaticDataset({ selection: "VALIDATION_SOURCE" }, projected.originalSha256)
              : await provider.hydrateSource(projected);
        if (
            connected &&
            source.assets.some((a) => a.kind === "DATASET" && a.document.source?.kind === "HTTP") &&
            typeof (await import("@veriq/runner-sdk")).connectedDatasetResolver !== "function"
        )
            throw new Error("DATASET_PROVIDER_REQUIRED");
        if (
            connected &&
            hash(canonicalBytes(compiler.projectConnectedSource(source))) !== hash(canonicalBytes(projected))
        )
            throw new Error("COMPILED_PROVENANCE_MISMATCH");
        // An old approved engine may not provide structured diagnostics, so only its own compiler is called; when the
        // diagnostics interface is missing, analysis details cannot be fabricated.
        if (typeof compiler.safeDiagnostics === "function") {
            diagnostics = compiler.safeDiagnostics(compiler.analyze(source).issues);
            if (diagnostics.length) throw new Error("ASSET_VALIDATION_FAILED");
        }
        const output = compiler.compileFiles(source, distribution, { connected });
        if (invocation.online && invocation.kind === "TEST") {
            const supplied = JSON.parse(await readFile(join(root, "bundle.json"), "utf8"));
            if (hash(canonicalBytes(supplied)) !== hash(canonicalBytes(output.bundle)))
                throw new Error("COMPILED_PROVENANCE_MISMATCH");
            const frozen = JSON.parse(await readFile(join(root, "execution.json"), "utf8"));
            compiler.assembleExecution(
                supplied,
                connected ? await provider.hydrateExecution(frozen) : frozen,
                output.files,
                connected ? source : undefined,
            );
        }
        if (invocation.online || invocation.kind === "VALIDATE" || invocation.localDraftCompile === true) {
            for (const [path, bytes] of Object.entries(output.files)) {
                await mkdir(dirname(join(root, path)), { recursive: true });
                await writeFile(join(root, path), bytes, { mode: 0o600 });
            }
            await writeFile(join(root, "bundle.json"), canonicalBytes(output.bundle), {
                mode: 0o600,
            });
        }
        if (invocation.kind === "VALIDATE") {
            result = { kind: "VALIDATE", businessOutcome: "PASSED", cleanupStatus: "NOT_REQUIRED" };
        } else if (invocation.online) {
            if (connected) await provider.contact({ type: "compiled" });
            result = { kind: "READY" };
        } else {
            const supplied = JSON.parse(await readFile(join(root, "bundle.json"), "utf8"));
            if (hash(canonicalBytes(supplied)) !== hash(canonicalBytes(output.bundle)))
                throw new Error("COMPILED_PROVENANCE_MISMATCH");
            const files = {};
            for (const entry of supplied.files) files[entry.path] = await readFile(join(root, entry.path));
            for (const [path, bytes] of Object.entries(output.files))
                if (hash(bytes) !== hash(files[path])) throw new Error("COMPILED_PROVENANCE_MISMATCH");
            compiler.assembleExecution(
                supplied,
                JSON.parse(await readFile(join(root, "execution.json"), "utf8")),
                files,
                connected ? source : undefined,
            );
            result = { kind: "READY" };
        }
    } catch (error) {
        if (invocation.kind !== "VALIDATE" && invocation.localDraftCompile !== true)
            throw new Error("COMPILED_PROVENANCE_MISMATCH");
        const code = diagnostics?.[0]?.code ?? "COMPILATION_FAILED";
        // The disk compile log writes only the structured error code, avoiding saving raw exceptions and diagnostic
        // text
        // that may contain source literals, addresses, or credentials.
        await writeFile(join(root, "compiler.log"), `VeriQ compiler failed: ${code}\n`, {
            mode: 0o600,
        });
        result = {
            kind: invocation.kind,
            businessOutcome: "ERROR",
            cleanupStatus: "NOT_REQUIRED",
            failureCode: code,
            ...(diagnostics?.length ? { diagnostics } : {}),
        };
    }
await writeFile(join(root, "worker-result.json"), JSON.stringify(result), { mode: 0o600 });
