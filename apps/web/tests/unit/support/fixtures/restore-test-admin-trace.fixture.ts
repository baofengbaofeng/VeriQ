/**
 * This fixture is started by an isolated configuration to run the real test runner, deliberately retaining
 * traces of body failures to check whether recovery-request authentication content enters the final artifact.
 * The file name does not participate in ordinary GUI or Node unit-test matching; synthetic sentinels are
 * generated at runtime, and the private sidecar lets the outer layer audit byte by byte.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test, expect } from "@playwright/test";
import { restoreTestAdmin } from "../../../../../../tests/e2e/browser/support/restore-test-admin";

/**
 * Cleanup after failure really performs the handshake, login, and fixed-target patch, with one success case and
 * one network-interruption case; the server accepts only credentials and tokens generated in the current round.
 * The final sidecar is written only after both the recovery promise and service shutdown have settled, so the
 * audit covers the retained trace after cleanup completes.
 */
test.afterEach(async () => {
    const testInfo = test.info();
    const mode = testInfo.title;
    const directory = process.env.VERIQ_RECOVERY_PROBE_DIR;
    if (!directory) throw new Error("Missing isolated recovery probe directory");

    /**
     * Successful responses must pass the repository's existing interface contract before entering the
     * recovery fixture; an ordinary signed-in user must not carry administrator fields, preventing synthetic
     * data from masking real differences. The validator reuses the dependencies and original definitions
     * already locked by the contracts package and does not create a second user-field table; diagnostics report
     * only the validation result and never output authentication content.
     */
    const contractRequire = createRequire(import.meta.resolve("@veriq/contracts"));
    const { Ajv2020 } = contractRequire("ajv/dist/2020.js");
    const addFormats = contractRequire("ajv-formats");
    const parser = contractRequire("@apidevtools/swagger-parser");
    const contractRoot = new URL("../", import.meta.resolve("@veriq/contracts"));
    const api = await parser.parse(fileURLToPath(new URL("openapi/platform.yaml", contractRoot)));
    const validator = new Ajv2020({ strict: true, allErrors: true });
    addFormats(validator);
    validator.addSchema(JSON.parse(await readFile(new URL("schemas/platform-v1.schema.json", contractRoot), "utf8")));
    const apiId = "https://veriq.dev/openapi/platform.yaml";
    validator.addSchema({
        $id: apiId,
        $defs: JSON.parse(
            JSON.stringify(api.components.schemas, (key, value: unknown) =>
                key === "$ref" && typeof value === "string"
                    ? value.replace(/^#\/components\/schemas\//, "#/$defs/")
                    : value,
            ),
        ),
    });
    const backupUser = {
        id: "22222222-2222-4222-8222-222222222222",
        email: "backup@example.test",
        displayName: "Backup administrator",
        disabled: false,
    };
    const accountUser = { ...backupUser, systemAdmin: true, createdAt: "2026-11-17T00:00:00Z" };
    const session = { user: backupUser, csrfToken: "authenticated-csrf", expiresAt: "2026-11-18T00:00:00Z" };
    assert.equal(validator.getSchema(`${apiId}#/$defs/SessionDTO`)(session), true);
    assert.equal(validator.getSchema(`${apiId}#/$defs/AdminUserDTO`)(accountUser), true);
    assert.equal(validator.getSchema(`${apiId}#/$defs/UserDTO`)({ ...backupUser, systemAdmin: true }), false);
    const password = `${randomUUID()}"\\`;
    const anonymousCsrf = randomUUID();
    const authenticatedCsrf = randomUUID();
    const anonymousCookie = randomUUID();
    const authenticatedCookie = randomUUID();
    const targetId = "11111111-1111-4111-8111-111111111111";
    let origin = "";
    let protocolValid = true;
    let patched = false;
    let requests = 0;
    const server = createServer(async (incoming, outgoing) => {
        requests += 1;
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const data = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
        outgoing.setHeader("Content-Type", "application/json");
        if (incoming.url === "/api/v1/setup" && incoming.method === "GET") {
            protocolValid &&= !incoming.headers.cookie;
            outgoing.setHeader("Set-Cookie", `fixture=${anonymousCookie}; Path=/; HttpOnly`);
            return void outgoing.end(JSON.stringify({ data: { initialized: true, csrfToken: anonymousCsrf } }));
        }
        protocolValid &&= incoming.headers.origin === origin;
        if (incoming.url === "/api/v1/auth/login" && incoming.method === "POST") {
            protocolValid &&= incoming.headers.cookie === `fixture=${anonymousCookie}`;
            protocolValid &&= incoming.headers["x-csrf-token"] === anonymousCsrf;
            protocolValid &&= data.email === "backup@example.test" && data.password === password;
            outgoing.setHeader("Set-Cookie", `fixture=${authenticatedCookie}; Path=/; HttpOnly`);
            return void outgoing.end(
                JSON.stringify({
                    data: {
                        ...session,
                        csrfToken: authenticatedCsrf,
                    },
                }),
            );
        }
        if (incoming.url === "/api/v1/account" && incoming.method === "GET") {
            protocolValid &&= incoming.headers.cookie === `fixture=${authenticatedCookie}`;
            return void outgoing.end(JSON.stringify({ data: accountUser }));
        }
        if (incoming.url === `/api/v1/admin/users/${targetId}` && incoming.method === "PATCH") {
            protocolValid &&= incoming.headers.cookie === `fixture=${authenticatedCookie}`;
            protocolValid &&= incoming.headers["x-csrf-token"] === authenticatedCsrf;
            protocolValid &&= JSON.stringify(data) === JSON.stringify({ systemAdmin: true });
            if (mode === "network-failure") return outgoing.destroy();
            patched = true;
            return void outgoing.end(
                JSON.stringify({
                    data: {
                        id: targetId,
                        email: "owner@example.test",
                        displayName: "Recovery owner",
                        disabled: false,
                        systemAdmin: true,
                        createdAt: "2026-11-16T00:00:00Z",
                    },
                }),
            );
        }
        protocolValid = false;
        outgoing.statusCode = 404;
        outgoing.end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing probe listener");
    origin = `http://127.0.0.1:${address.port}`;
    let recovered = false;
    let fixedFailure = false;
    try {
        await restoreTestAdmin({
            origin,
            targetId,
            targetEmail: "owner@example.test",
            backupEmail: "backup@example.test",
            backupPassword: password,
        });
        recovered = true;
    } catch (error) {
        fixedFailure = error instanceof Error && error.message === "Test admin recovery role restore: request failed";
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        await writeFile(
            join(directory, `${mode}.json`),
            JSON.stringify({
                sentinels: [password, anonymousCsrf, authenticatedCsrf, anonymousCookie, authenticatedCookie],
                recovered,
                fixedFailure,
                patched,
                protocolValid,
                requests,
                cleanupSettled: true,
            }),
            { mode: 0o600 },
        );
    }
    expect(protocolValid && requests === 4).toBe(true);
    expect(recovered === (mode === "success") && patched === recovered).toBe(true);
    expect(fixedFailure === (mode === "network-failure")).toBe(true);
});

/**
 * The body deliberately fails to trigger the native afterEach and retain-on-failure; the two fixed errors
 * should be recognized by the outer layer and must not be misreported as a browser pass. Explicit step markers
 * prove that an actual trace exists and contains runner events; an empty ZIP or a result without a trace must
 * be rejected.
 */
for (const mode of ["success", "network-failure"]) {
    test(mode, async () => {
        await test.step("trace-positive-control", async () => {});
        throw new Error("Controlled recovery trace probe failure");
    });
}
