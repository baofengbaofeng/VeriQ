import { expect, type Page } from "@playwright/test";
import { managedCompiler, type EditorScope } from "./editor-fixture";

// The same isolated, published dependencies back the plan editor and Agent approvals.
export async function planAssets(page: Page, scope: EditorScope, apiBaseURL = "https://business.test") {
    const base = "/api/v1/workspaces/" + scope.workspaceId;
    // Compilation tasks have moved to the server; the test independently prepares an actually persisted cloud
    // device through the registration API, without starting a test browser engine or forging run results.
    const enrollmentAccount = await page.request.post(base + "/service-accounts", {
        headers: scope.headers,
        data: { name: "Enrollment fixture" },
    });
    expect(enrollmentAccount.status()).toBe(201);
    const accountId: string = (await enrollmentAccount.json()).id;
    const enrollment = await page.request.post(`${base}/service-accounts/${accountId}/tokens`, {
        headers: scope.headers,
        data: { purpose: "RUNTIME_ENROLLMENT" },
    });
    expect(enrollment.status()).toBe(201);
    const registered = await page.request.post("/api/v1/runtime/enrollments/service", {
        headers: { Authorization: `Bearer ${(await enrollment.json()).token}` },
        data: {
            name: "Plan browser fixture",
            sharedWithWorkspace: true,
            capabilities: { engineVersion: "0.1.0", os: process.platform, arch: process.arch, browsers: ["chromium"] },
        },
    });
    expect(registered.status()).toBe(201);
    const runtimeId: string = (await registered.json()).runnerId;
    const trusted = await page.request.put(`${base}/devices/${runtimeId}/trust`, {
        headers: scope.headers,
        data: { trustStatus: "MANAGED" },
    });
    expect(trusted.status()).toBe(200);
    const delivery = await page.request.put(base + "/devices/" + runtimeId + "/credential-delivery", {
        headers: scope.headers,
        data: { allowCredentialDelivery: true },
    });
    expect(delivery.status()).toBe(200);
    const compiler = await managedCompiler(page, scope, "t16");
    async function publish(kind: string, key: string, document: unknown) {
        const created = await page.request.post(base + "/resources", {
            headers: scope.headers,
            data: { kind, key: key.toUpperCase(), name: key, content: { kind, document } },
        });
        expect(created.status(), await created.text()).toBe(201);
        const resource = await created.json(),
            path = base + "/resources/" + resource.id;
        const preview = await (await page.request.get(path + "/validation-preview")).json();
        const queued = await page.request.post(path + "/validate", {
            headers: scope.headers,
            data: { revision: preview.revision, sourceHash: preview.sourceHash },
        });
        expect(queued.status()).toBe(202);
        const job = await queued.json();
        expect((await compiler.compileValidation(job.id)).outcome).toBe("PASSED");
        const proof = await page.request.get(base + "/jobs/" + job.id + "/validation-receipt");
        expect(proof.status(), await proof.text()).toBe(200);
        const receipt = await proof.json();
        const published = await page.request.post(path + "/publish", {
            headers: scope.headers,
            data: { revision: preview.revision, validationReceiptId: receipt.id },
        });
        expect(published.status(), await published.text()).toBe(201);
        return { resource, version: await published.json() };
    }
    try {
        const catalog = await publish("ELEMENT_CATALOG", "catalog", {
            schemaVersion: "1.0",
            elements: [{ key: "name", locator: { by: "veriqId", value: "name" } }],
        });
        const caseVersion = await publish("CASE", "case", {
            schemaVersion: "1.0",
            caseKey: "CASE",
            title: "Plan case",
            kind: "READ",
            roleKey: "reader",
            catalogVersionId: catalog.version.id,
            steps: [{ id: "open", action: "goto", path: "/" }],
        });
        const suite = await publish("SUITE", "suite", {
            schemaVersion: "1.0",
            cases: [{ versionId: caseVersion.version.id }],
        });
        const secret = await (
            await page.request.post(base + "/credentials", {
                headers: scope.headers,
                data: {
                    secretRef: "reader",
                    value: { token: "synthetic-ui-ci-secret" },
                    allowedIdentityIds: ["reader"],
                },
            })
        ).json();
        const adapter = await (
            await page.request.post(base + "/auth-adapters", {
                headers: scope.headers,
                data: {
                    configuration: {
                        kind: "HTTP_BEARER",
                        identityPath: "/me",
                        identityPointer: "/id",
                    },
                },
            })
        ).json();
        const environment = await publish("ENVIRONMENT", "environment", {
            schemaVersion: "1.0",
            baseURL: "https://business.test",
            apiBaseURL,
            allowedOrigins: [...new Set(["https://business.test", apiBaseURL])],
            locale: "en-US",
            timezone: "UTC",
            roles: [
                {
                    roleKey: "reader",
                    authAdapterVersionId: adapter.versionId,
                    secretRef: "reader",
                    secretVersionId: secret.versionId,
                    allowedIdentityIds: ["reader"],
                },
            ],
        });
        return { environment, suite, runtimeId, caseVersion };
    } finally {
        await compiler.close();
    }
}
