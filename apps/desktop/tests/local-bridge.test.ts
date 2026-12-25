import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import type { DesktopBridge, LocalOperation } from "../src/shared/bridge";

// Load the Tauri bridge with a transport spy. The renderer entry
// and recording dependencies have no role in the local operation protocol.
test("local operations use only registered host commands and preserve their business fields", async () => {
    const input = await readFile(new URL("../src/renderer/ipc/tauri.ts", import.meta.url), "utf8");
    const code = ts.transpileModule(input, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    });
    const window = {} as { veriq: DesktopBridge };
    const calls: { name: string; request: LocalOperation }[] = [];
    const invoke = async (name: string, args: { request: LocalOperation }) => {
        calls.push({ name, request: args.request });
    };
    runInNewContext(code.outputText, { window, exports: {}, require: () => ({ invoke }) });
    const [bundleId, workspaceId, resourceId, versionId, runId] = Array.from({ length: 5 }, () => crypto.randomUUID());
    const reference = { issuerId: "issuer", workspaceId, secretRef: "local", versionId };
    const file = { path: "source/test.js", sha256: "0".repeat(64), sizeBytes: 100 };
    const requests: LocalOperation[] = [
        { operation: "bundlePage", workspaceId, query: { size: 10, page: 2, debug: false } },
        { operation: "select", workspaceId },
        { operation: "download", bundleId, debug: true },
        { operation: "clearBundle", bundleId },
        { operation: "readResource", workspaceId, bundleId, collection: "resource", resourceId },
        { operation: "source", workspaceId, resourceId, bundleId, versionId, file },
        { operation: "credentials", bundleId },
        { operation: "setCredential", bundleId, reference, value: { username: "test" } },
        { operation: "removeCredential", bundleId, reference },
        { operation: "migrateCredentials" },
        { operation: "recoverCredentialInitialization" },
        { operation: "operationAuditPage", query: { q: "read" } },
        { operation: "run", bundleId, headed: false, retry: false },
        { operation: "cancel", runId },
        { operation: "cancel", startupId: runId },
        { operation: "upload", runId },
    ];
    for (const request of requests) {
        await window.veriq.local(request);
        const name = ["run", "cancel", "upload"].includes(request.operation) ? "local_execution" : "local_catalog";
        assert.deepEqual(calls.pop(), { name, request });
    }
    await assert.rejects(
        window.veriq.local({ operation: "unknown" } as unknown as LocalOperation),
        /HOST_OPERATION_UNAVAILABLE/,
    );
    assert.equal(calls.length, 0);
});

test("attachment preview uses the named native read and rejects other channels and invalid replies", async () => {
    const input = await readFile(new URL("../src/renderer/ipc/tauri.ts", import.meta.url), "utf8");
    const catalog = JSON.parse(
        await readFile(new URL("../src/shared/operations.generated.json", import.meta.url), "utf8"),
    );
    const code = ts.transpileModule(input, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    });
    const window = {} as { veriq: DesktopBridge };
    const command = {
        operation: "downloadLibraryFile" as const,
        params: { workspaceId: crypto.randomUUID(), versionId: crypto.randomUUID() },
    };
    const calls: string[] = [];
    let reply: unknown = new Uint8Array([3, 1, 4]).buffer;
    const invoke = async (name: string, args: { command: unknown }) => {
        calls.push(name);
        assert.equal(args.command, command);
        return reply;
    };
    runInNewContext(code.outputText, {
        window,
        exports: {},
        ArrayBuffer,
        require: (path: string) => (path.endsWith("operations.generated.json") ? { default: catalog } : { invoke }),
    });
    assert.deepEqual(Array.from(await window.veriq.previewDownload(command)), [3, 1, 4]);
    await assert.rejects(
        window.veriq.previewDownload({ ...command, operation: "invalid" } as never),
        /HOST_OPERATION_UNAVAILABLE/,
    );
    assert.deepEqual(calls, ["preview_download"]);
    reply = { path: "unexpected" };
    await assert.rejects(window.veriq.previewDownload(command), /HOST_OPERATION_UNAVAILABLE/);
});
