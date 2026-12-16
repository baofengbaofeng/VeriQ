// A local release probe using the staged editor and the SDK's canonicalizer.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";

export async function managedFixture(t, node, packages) {
    const server = createServer((request, response) => {
        if (request.url === "/me") response.end(JSON.stringify({ id: "reader" }));
        else response.end("<html><body>probe</body></html>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const origin = "http://127.0.0.1:" + server.address().port;
    const workspaceId = randomUUID(),
        caseVersionId = randomUUID(),
        catalogVersionId = randomUUID();
    const document = {
        schemaVersion: "1.0",
        caseKey: "probe",
        title: "Probe",
        kind: "READ",
        roleKey: "reader",
        catalogVersionId,
        lifecycle: { prepare: [{ id: "setup", action: "goto", path: "/" }] },
        steps: [{ id: "main", action: "goto", path: "/finish" }],
    };
    const source = {
        schemaVersion: "1.0",
        workspaceId,
        engineVersion: "0.1.0",
        entryCaseVersionIds: [caseVersionId],
        assets: [
            { kind: "CASE", versionId: caseVersionId, resourceId: randomUUID(), document },
            {
                kind: "ELEMENT_CATALOG",
                resourceId: randomUUID(),
                versionId: catalogVersionId,
                document: {
                    schemaVersion: "1.0",
                    elements: [{ key: "text", locator: { by: "veriqId", value: "text" } }],
                },
            },
        ],
        validationTarget: { versionId: caseVersionId, resourceId: null, revision: 1 },
    };
    source.validationTarget.resourceId = source.assets[0].resourceId;
    const configuration = { kind: "HTTP_BEARER", identityPath: "/me", identityPointer: "/id" };
    const options = { cwd: join(packages, "runner-worker/src"), env: {}, timeout: 90000, encoding: "utf8" };
    const probe = `import "@veriq/runner-sdk/managed";
        import {readFileSync} from "node:fs";
        import {createHash} from "node:crypto";
        const {canonicalBytes,assetSourceBytes}=await import("@veriq/contracts");
        const {source,configuration}=JSON.parse(readFileSync(0,"utf8"));
        const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
        for(const asset of source.assets)asset.sha256=hash(canonicalBytes({kind:asset.kind,document:asset.document}));
        source.sourceHash=hash(assetSourceBytes(source));
        console.log(JSON.stringify({source,contentHash:hash(canonicalBytes(configuration))}));`;
    const pinned = JSON.parse(
        execFileSync(node, ["--input-type=module", "-e", probe], {
            ...options,
            input: JSON.stringify({ source, configuration }),
        }),
    );
    const compiled = JSON.parse(
        execFileSync(node, [join(packages, "compiler/src/editor.mjs")], {
            ...options,
            input: JSON.stringify(pinned.source),
        }),
    );
    assert.deepEqual(compiled.diagnostics, []);
    const plan = JSON.parse(compiled.bundle).cases[0];
    const versionId = randomUUID(),
        secretVersionId = randomUUID();
    const execution = {
        schemaVersion: "1.0",
        workspaceId,
        runId: randomUUID(),
        caseExecutionId: randomUUID(),
        caseVersionId,
        assetSourceHash: pinned.source.sourceHash,
        environmentVersionId: randomUUID(),
        environment: {
            schemaVersion: "1.0",
            baseURL: origin,
            apiBaseURL: origin,
            allowedOrigins: [origin],
            locale: "en",
            timezone: "UTC",
            roles: [
                {
                    roleKey: "reader",
                    authAdapterVersionId: versionId,
                    secretRef: "business",
                    secretVersionId,
                    allowedIdentityIds: ["reader"],
                },
            ],
        },
        roleKey: "reader",
        browser: "chromium",
        variables: {},
        secretVersions: [{ secretRef: "business", versionId: secretVersionId }],
        namespace: "attempt",
        attemptNo: 1,
        authAdapters: [{ workspaceId, versionId, configuration, contentHash: pinned.contentHash }],
    };
    return {
        script: "VERIQ_EDITOR_V1\n" + JSON.stringify({ source: pinned.source, plan }),
        data: { identity: "reader", execution },
        secret: [{ token: randomUUID() }],
    };
}
