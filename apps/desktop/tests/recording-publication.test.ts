import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { PlatformComponents } from "@veriq/contracts";

type Draft = PlatformComponents["schemas"]["DraftDTO"];

// Unit runs precede the desktop bundle. Resolve the public adapter entry
// to its TypeScript source for this test process only, keeping one transport.
test("recording only accepts an existing candidate after an explicit choice and a fresh read", async () => {
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier === "@veriq/web/adapters")
                return { url: new URL("../../web/src/desktop-adapters.ts", import.meta.url).href, shortCircuit: true };
            return next(specifier, context);
        },
    });
    try {
        const { createRecordingServices, ExistingPublication } = await import(
            "../src/renderer/features/recording/services"
        );
        const { installHostTransport, canonicalBytes } = await import("@veriq/web/adapters");
        const { createHash } = await import("node:crypto");
        const prior = { kind: "CASE", document: { caseKey: "EXISTING_KEY" } } as Draft["content"];
        const hash = createHash("sha256").update(canonicalBytes(prior)).digest("hex");
        const saved = { resourceId: "case", revision: 3, documentHash: "document" } as Draft;
        const preview = { ...saved, candidateVersionId: "version", sourceHash: "source", engineVersion: "1.0.0" };
        const version = { id: "version", sha256: "document", workspaceId: "workspace", resourceId: "case" };
        let exists = true;
        let lost = false;
        let changed = false;
        const writes: string[] = [];
        const unexpected = async (): Promise<never> => {
            throw new Error("Unexpected operation");
        };
        installHostTransport({
            json: async (path, method) => {
                if (path.endsWith("/resources/case/draft")) {
                    assert.equal(method, "GET");
                    return { ...saved, content: prior, documentHash: hash };
                }
                if (method === "POST") writes.push(path);
                if (path.endsWith("/validation-preview"))
                    return changed && writes.length ? { ...preview, engineVersion: "2.0.0" } : preview;
                if (path.endsWith("/resources/case"))
                    return { workspaceId: "workspace", id: "case", latestVersionId: exists ? "version" : undefined };
                if (path.endsWith("/versions/version")) return version;
                if (path.endsWith("/validate")) return { id: "job" };
                if (path.endsWith("/jobs/job")) return { id: "job", state: "FINISHED", outcome: "PASSED" };
                if (path.endsWith("/validation-receipt"))
                    return { ...preview, id: "proof", workspaceId: "workspace", jobId: "job" };
                if (path.endsWith("/publish")) {
                    if (lost) throw new Error("Connection lost");
                    return version;
                }
                throw new Error(path);
            },
            binary: unexpected,
            stream: unexpected,
        });
        const services = createRecordingServices("workspace");
        const restored = await services.saveDraft({
            clientDraftId: crypto.randomUUID(),
            key: "CASE_NEW",
            name: "Existing",
            content: { kind: "CASE", document: { caseKey: "CASE_NEW" } } as Draft["content"],
            existing: { resourceId: "case", revision: saved.revision },
        });
        assert.deepEqual(restored.content, prior);
        const publish = (choice?: string) =>
            services.publishDraft(saved, new AbortController().signal, () => {}, choice);
        await assert.rejects(publish(), ExistingPublication);
        assert.deepEqual(await publish("version"), version);
        exists = false;
        await assert.rejects(publish("version"), /STALE_REVISION/);
        assert.equal(writes.length, 0);
        assert.deepEqual(await publish(), version);
        assert.deepEqual(
            writes.map((path) => path.split("/").at(-1)),
            ["validate", "publish"],
        );
        lost = true;
        await assert.rejects(publish(), ExistingPublication);
        assert.equal(writes.length, 4);
        changed = true;
        writes.length = 0;
        await assert.rejects(publish(), /STALE_REVISION/);
        assert.equal(writes.length, 1);
    } finally {
        hooks.deregister();
    }
});
