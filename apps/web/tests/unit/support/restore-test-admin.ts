/**
 * The administrator recovery regression checks the test cleanup protocol only against an isolated loopback
 * service; real requests are sent by a single-origin-locked client and cookie container, and no browser or
 * database is started. The service verifies the request target, cookie isolation, and CSRF and Origin
 * pass-through; actual control service authentication and administrator approval are covered by the independent browser
 * acceptance.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, type Dispatcher } from "undici";
import { CookieJar } from "tough-cookie";
import { restoreTestAdmin } from "../../../../../tests/e2e/browser/support/restore-test-admin.js";
import { withCleanup } from "../../../../../tests/e2e/browser/support/case-profile-cleanup.js";

/**
 * Successful responses must pass the repository's existing interface contract before entering the recovery
 * fixture; an ordinary signed-in user must not carry administrator fields, preventing synthetic data from
 * masking real differences. The validator reuses the dependencies and original definitions already locked by
 * the contracts package and does not create a second user-field table; diagnostics report only the validation
 * result and never output authentication content.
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

/**
 * Each scenario has its own port and role state; rejected logins, wrong identities, and write failures are all
 * expressed by controlled HTTP responses, without replacing the request client or forging a passing result.
 * All credentials, cookies, and CSRF values are synthetic values internal to that service; assertions output
 * only boolean facts and must not dump authentication bytes into failure diagnostics.
 */
async function fixture(
    mode:
        | "ok"
        | "login-denied"
        | "patch-denied"
        | "wrong-principal"
        | "disabled-login"
        | "invalid-login-id"
        | "missing-login-name"
        | "wrong-account-id"
        | "wrong-account-email"
        | "disabled-account"
        | "non-admin-account"
        | "missing-account-role"
        | "account-denied"
        | "account-redirect"
        | "invalid-json"
        | "network-failure"
        | "setup-redirect"
        | "login-redirect"
        | "patch-redirect"
        | "missing-setup-csrf"
        | "missing-login-csrf"
        | "wrong-target"
        | "cleanup-failure"
        | "slow-body",
) {
    const targetId = "11111111-1111-4111-8111-111111111111";
    let origin = "";
    let promoted = false;
    const paths: string[] = [];
    const violations: string[] = [];
    const resources: {
        client: Client;
        jar: CookieJar;
        bodies: Dispatcher.ResponseData["body"][];
        shutdown: () => Promise<void>;
    }[] = [];
    let foreignRequests = 0;
    const foreign = createServer(async (incoming, outgoing) => {
        foreignRequests += 1;
        for await (const _chunk of incoming) {
        }
        outgoing.setHeader("Content-Type", "application/json");
        outgoing.end(
            JSON.stringify({
                data: {
                    csrfToken: "foreign-csrf",
                    user: backupUser,
                    id: targetId,
                    email: "owner@example.test",
                    systemAdmin: true,
                },
            }),
        );
    });
    foreign.listen(0, "127.0.0.1");
    await once(foreign, "listening");
    const foreignAddress = foreign.address();
    assert.ok(foreignAddress && typeof foreignAddress !== "string");
    const server = createServer(async (incoming, outgoing) => {
        const path = incoming.url ?? "";
        paths.push(path);
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const data = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
        outgoing.setHeader("Content-Type", "application/json");
        const redirect =
            (mode === "setup-redirect" && path === "/api/v1/setup") ||
            (mode === "login-redirect" && path === "/api/v1/auth/login") ||
            (mode === "account-redirect" && path === "/api/v1/account") ||
            (mode === "patch-redirect" && path === `/api/v1/admin/users/${targetId}`);
        if (redirect) {
            outgoing.statusCode = mode === "setup-redirect" ? 302 : mode === "login-redirect" ? 307 : 308;
            outgoing.setHeader("Location", `http://127.0.0.1:${foreignAddress.port}${path}`);
            return void outgoing.end("{}");
        }
        if (path === "/api/v1/setup" && incoming.method === "GET") {
            // A new context must first obtain its own anonymous token; a leftover browser session or a skipped
            // handshake should make the subsequent authentication check fail rather than allowing the patch by
            // default.
            if (incoming.headers.cookie) violations.push("shared-session");
            outgoing.setHeader("Set-Cookie", "fixture=anonymous; Path=/; HttpOnly");
            if (mode === "invalid-json") return void outgoing.end("private-invalid-response");
            if (mode === "slow-body") return void outgoing.write('{"data":');
            return void outgoing.end(
                JSON.stringify({
                    data: { initialized: true, csrfToken: mode === "missing-setup-csrf" ? "" : "anonymous-csrf" },
                }),
            );
        }
        if (incoming.headers.origin !== origin) violations.push("origin");
        if (path === "/api/v1/auth/login" && incoming.method === "POST") {
            // Login must carry the anonymous handshake's Cookie and token and use the existing backup account;
            // the response issues a separate authenticated session and token, and the two must not be mixed.
            if (incoming.headers.cookie !== "fixture=anonymous") violations.push("login-cookie");
            if (incoming.headers["x-csrf-token"] !== "anonymous-csrf") violations.push("login-csrf");
            if (data.email !== "backup@example.test" || data.password !== "fixture-only")
                violations.push("login-actor");
            if (mode === "login-denied") outgoing.statusCode = 401;
            outgoing.setHeader("Set-Cookie", "fixture=authenticated; Path=/; HttpOnly");
            return void outgoing.end(
                JSON.stringify({
                    data: {
                        ...session,
                        csrfToken: mode === "missing-login-csrf" ? "" : session.csrfToken,
                        user: {
                            ...backupUser,
                            email: mode === "wrong-principal" ? "other@example.test" : backupUser.email,
                            disabled: mode === "disabled-login",
                            id: mode === "invalid-login-id" ? "invalid" : backupUser.id,
                            displayName: mode === "missing-login-name" ? undefined : backupUser.displayName,
                        },
                    },
                }),
            );
        }
        if (path === "/api/v1/account" && incoming.method === "GET") {
            if (incoming.headers.cookie !== "fixture=authenticated") violations.push("account-cookie");
            if (mode === "account-denied") outgoing.statusCode = 403;
            return void outgoing.end(
                JSON.stringify({
                    data: {
                        ...accountUser,
                        id: mode === "wrong-account-id" ? targetId : backupUser.id,
                        email: mode === "wrong-account-email" ? "other@example.test" : backupUser.email,
                        disabled: mode === "disabled-account",
                        systemAdmin: mode === "missing-account-role" ? undefined : mode !== "non-admin-account",
                    },
                }),
            );
        }
        if (path === `/api/v1/admin/users/${targetId}` && incoming.method === "PATCH") {
            // Only a fixed target and an explicit true write count as restoration; authenticated cookies, tokens,
            // and Origin are all verified on the server side, and comparing invocation counts alone is not enough.
            if (incoming.headers.cookie !== "fixture=authenticated") violations.push("patch-cookie");
            if (incoming.headers["x-csrf-token"] !== "authenticated-csrf") violations.push("patch-csrf");
            if (JSON.stringify(data) !== JSON.stringify({ systemAdmin: true })) violations.push("patch-body");
            if (mode === "network-failure") return outgoing.destroy();
            if (mode === "patch-denied") outgoing.statusCode = 403;
            else promoted = true;
            return void outgoing.end(
                JSON.stringify({
                    data: {
                        id: mode === "wrong-target" ? "foreign-id" : targetId,
                        email: "owner@example.test",
                        displayName: "Recovery owner",
                        disabled: false,
                        systemAdmin: true,
                        createdAt: "2026-11-16T00:00:00Z",
                    },
                }),
            );
        }
        violations.push("unexpected-endpoint");
        outgoing.statusCode = 404;
        outgoing.end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    origin = `http://127.0.0.1:${address.port}`;
    const recover = () =>
        restoreTestAdmin(
            {
                origin,
                targetId,
                targetEmail: "owner@example.test",
                backupEmail: "backup@example.test",
                backupPassword: "fixture-only",
            },
            (boundOrigin) => {
                const client = new Client(boundOrigin, { maxResponseSize: 64 * 1024 });
                const jar = new CookieJar();
                const bodies: Dispatcher.ResponseData["body"][] = [];
                const send = client.request.bind(client);
                const destroy = client.destroy.bind(client);
                const shutdown = () => new Promise<void>((resolve) => destroy(null, resolve));
                // The wrapper records only real response streams and does not replace network results; the release
                // assertion reads public state and actually tries a request after close, avoiding treating mere
                // existence as release.
                client.request = (async (options: Dispatcher.RequestOptions) => {
                    const response = await send(options);
                    bodies.push(response.body);
                    return response;
                }) as Client["request"];
                if (mode === "cleanup-failure") {
                    client.destroy = (async () => {
                        await shutdown();
                        throw new Error("synthetic-private-client-diagnostic");
                    }) as Client["destroy"];
                    const clear = jar.removeAllCookiesSync.bind(jar);
                    jar.removeAllCookiesSync = () => {
                        clear();
                        throw new Error("synthetic-private-cookie-diagnostic");
                    };
                }
                resources.push({ client, jar, bodies, shutdown });
                return { client, jar };
            },
        );
    return {
        recover,
        paths,
        violations,
        resources,
        promoted: () => promoted,
        foreignRequests: () => foreignRequests,
        async close() {
            // Every success and failure branch that entered a network phase must release the independent context;
            // a request after close should be rejected by the client and never reach the service.
            try {
                for (const { client, jar, bodies } of resources) {
                    assert.equal(client.destroyed, true);
                    await assert.rejects(client.request({ path: "/", method: "GET" }), { code: "UND_ERR_DESTROYED" });
                    assert.equal(jar.serializeSync()?.cookies?.length === 0, true);
                    assert.equal(bodies.length > 0, true);
                    assert.equal(
                        bodies.every((body) => body.destroyed && body.closed),
                        true,
                    );
                }
            } finally {
                await Promise.all(resources.map(({ shutdown }) => shutdown()));
                await new Promise<void>((resolve, reject) =>
                    foreign.close((error) => (error ? reject(error) : resolve())),
                );
                await new Promise<void>((resolve, reject) =>
                    server.close((error) => (error ? reject(error) : resolve())),
                );
            }
        },
    };
}

/**
 * The success scenario starts from a demoted state; the independent recovery really goes through handshake and
 * login and then updates only the specified account; the final role facts and protocol records must both meet
 * expectations. The server verifies fixed expectations and does not copy the permission truth value from a
 * response; context closure is also proven by subsequent requests actually being rejected.
 */
test("restores only the owned target through an independent authenticated context", async () => {
    const current = await fixture("ok");
    await withCleanup(async () => {
        await current.recover();
        assert.equal(current.promoted(), true);
        assert.deepEqual(current.violations, []);
        assert.deepEqual(current.paths, [
            "/api/v1/setup",
            "/api/v1/auth/login",
            "/api/v1/account",
            "/api/v1/admin/users/11111111-1111-4111-8111-111111111111",
        ]);
    }, current.close);
});

/**
 * Login rejection, a non-administrator identity, and unknown JSON must all fail before the permission write,
 * covering the HTTP, identity, and data boundaries separately rather than swallowing every exception as
 * success. Each round still checks that the context is closed; an account negative case must actually reach the
 * same session's read phase, and the target account's demoted state must remain.
 */
for (const mode of [
    "login-denied",
    "wrong-principal",
    "disabled-login",
    "invalid-login-id",
    "missing-login-name",
    "wrong-account-id",
    "wrong-account-email",
    "disabled-account",
    "non-admin-account",
    "missing-account-role",
    "account-denied",
    "invalid-json",
    "missing-setup-csrf",
    "missing-login-csrf",
] as const) {
    test(`${mode} fails closed without a role mutation`, async () => {
        const current = await fixture(mode);
        await withCleanup(async () => {
            const expected =
                mode === "login-denied"
                    ? "login: HTTP 401"
                    : mode === "account-denied"
                      ? "account: HTTP 403"
                      : mode === "invalid-json"
                        ? "setup: invalid JSON"
                        : mode === "missing-setup-csrf"
                          ? "setup: missing CSRF"
                          : mode === "missing-login-csrf"
                            ? "login: missing CSRF"
                            : `${mode.includes("account") ? "account" : "login"}: unexpected principal`;
            await assert.rejects(current.recover(), { message: `Test admin recovery ${expected}` });
            if (mode.includes("account"))
                assert.deepEqual(current.paths, ["/api/v1/setup", "/api/v1/auth/login", "/api/v1/account"]);
            assert.equal(current.promoted(), false);
            assert.equal(
                current.paths.some((path) => path.includes("/admin/users/")),
                false,
            );
            assert.deepEqual(current.violations, []);
        }, current.close);
    });
}

/**
 * When the service rejects the permission patch, an explicit failure must be preserved even if the rejection
 * response deliberately contains data that looks successful; recovery must not look only at the body while
 * ignoring the HTTP status. Diagnostics assert only public phases and statuses, printing no request headers,
 * cookies, passwords, or tokens, while also verifying that the independent context is still released.
 */
test("a denied role patch remains a cleanup failure", async () => {
    const current = await fixture("patch-denied");
    await withCleanup(async () => {
        await assert.rejects(current.recover(), /role restore.*403/i);
        assert.equal(current.promoted(), false);
        assert.deepEqual(current.violations, []);
    }, current.close);
});

/**
 * When a request carrying authentication information fails in the network phase, only fixed-phase diagnostics
 * may be output; the lower-level client's call log may contain request headers, which must not travel with the
 * error into the test report. The service deliberately drops the patch connection and the role keeps its
 * original value; the actual context must still be released; here the request is not retried and the
 * disconnect is not misreported as successful recovery.
 */
test("network failures expose only a fixed recovery diagnostic", async () => {
    const current = await fixture("network-failure");
    await withCleanup(async () => {
        await assert.rejects(current.recover(), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.ok(error.message === "Test admin recovery role restore: request failed");
            return true;
        });
        assert.equal(current.promoted(), false);
        assert.deepEqual(current.violations, []);
    }, current.close);
});

/**
 * When the body assertion and the recovery patch fail together, the existing cleanup settler must preserve the
 * original body object as the primary cause and preserve the actual HTTP recovery error instead of replacing
 * its conclusion. This only proves the error combination of a failed cleanup and does not claim that the local
 * protocol service has accepted real self-demotion, exit intent, or Runtime trust approval.
 */
test("body and recovery failures retain both causes", async () => {
    const current = await fixture("patch-denied");
    const primary = new Error("original GUI assertion");
    await withCleanup(async () => {
        await assert.rejects(
            withCleanup(async () => {
                throw primary;
            }, current.recover),
            (error: unknown) => {
                assert.ok(error instanceof AggregateError);
                assert.equal(error.errors[0], primary);
                assert.equal(error.cause, primary);
                assert.match(String(error.errors[1]), /role restore.*403/i);
                return true;
            },
        );
    }, current.close);
});

/**
 * All four recovery phases use a second real loopback origin that provides a seemingly correct success body; a
 * redirect must not forward authentication data or become grounds for successful permission recovery. The
 * initial handshake covers an ordinary redirect, while login and patch cover redirects that preserve method and
 * body respectively; the foreign origin must never receive a request.
 */
for (const mode of ["setup-redirect", "login-redirect", "account-redirect", "patch-redirect"] as const) {
    test(`${mode} rejects foreign replies without contacting the destination`, async () => {
        const current = await fixture(mode);
        await withCleanup(async () => {
            let rejected = false;
            try {
                await current.recover();
            } catch {
                rejected = true;
            }
            assert.deepEqual(
                { rejected, foreignUntouched: current.foreignRequests() === 0, targetUnchanged: !current.promoted() },
                { rejected: true, foreignUntouched: true, targetUnchanged: true },
            );
        }, current.close);
    });
}

/**
 * Two recoveries must have different clients and in-memory cookie containers, and the second handshake must not
 * inherit the previous session; after each round, the clearing and closing facts are checked. The service
 * continues to verify the real cookies and tokens of both phases; connections, response streams, and cookie
 * entries must ultimately be unusable by later requests.
 */
test("successive recoveries own separate cleared jars and closed clients", async () => {
    const current = await fixture("ok");
    await withCleanup(async () => {
        await current.recover();
        await current.recover();
        assert.equal(current.resources[0].client !== current.resources[1].client, true);
        assert.equal(current.resources[0].jar !== current.resources[1].jar, true);
        assert.equal(current.paths.length, 8);
        assert.deepEqual(current.violations, []);
    }, current.close);
});

/**
 * Even if the patch body contains true, it must bind to the originally known target; a wrong identifier must
 * not count as restored, and the actual resources must still enter the unified release path. Cleanup faults
 * inject secret diagnostics after real destruction and clearing, verifying that both cleanup actions settle
 * and only fixed errors and error order are exposed externally.
 */
for (const mode of ["wrong-target", "cleanup-failure"] as const) {
    test(`${mode} fails closed with settled resources and sanitized diagnostics`, async () => {
        const current = await fixture(mode);
        await withCleanup(async () => {
            await assert.rejects(current.recover(), (error: unknown) => {
                if (mode === "wrong-target") {
                    assert.equal(
                        error instanceof Error &&
                            error.message === "Test admin recovery role restore: unexpected target",
                        true,
                    );
                } else {
                    assert.ok(error instanceof AggregateError);
                    assert.equal(error.errors.length, 2);
                    assert.equal(error.errors[0].message === "Test admin recovery: client cleanup failed", true);
                    assert.equal(error.errors[1].message === "Test admin recovery: cookie cleanup failed", true);
                    assert.equal(error.cause === error.errors[0], true);
                    assert.equal(
                        error.errors.every((item: Error) => item.cause === undefined),
                        true,
                    );
                }
                return true;
            });
            assert.deepEqual(current.violations, []);
        }, current.close);
    });
}

/**
 * After sending response headers the service deliberately does not end the body; the real request must still
 * abort within the five-second total budget, checking only the facts of failure, no patch, and released
 * resources. The hang is ended by the client's abort event, with no fixed wait used to simulate success, and
 * mere response headers are not mistaken for completed recovery.
 */
test("the request deadline includes a stalled response body", { timeout: 10_000 }, async () => {
    const current = await fixture("slow-body");
    const started = performance.now();
    await withCleanup(async () => {
        await assert.rejects(current.recover(), /setup: invalid JSON/);
        assert.equal(performance.now() - started < 7_500, true);
        assert.equal(current.paths.length === 1 && !current.promoted(), true);
    }, current.close);
});

/**
 * Recovery parameters allow only a complete trusted origin and a single fixed user identifier; paths,
 * credentials, or query concatenation are rejected before creating the client and cannot rewrite the target
 * endpoint. The factory probe records only whether it was invoked and produces no network result; every
 * rejection must stop at the entry boundary before any network resource is owned.
 */
test("invalid origins and target paths are rejected before client creation", async () => {
    for (const [origin, targetId] of [
        ["http://127.0.0.1:5173/foreign", "11111111-1111-4111-8111-111111111111"],
        ["http://private:credential@127.0.0.1:5173", "11111111-1111-4111-8111-111111111111"],
        ["http://127.0.0.1:5173", "../foreign"],
    ]) {
        let created = false;
        await assert.rejects(
            restoreTestAdmin(
                {
                    origin,
                    targetId,
                    targetEmail: "owner@example.test",
                    backupEmail: "backup@example.test",
                    backupPassword: "fixture-only",
                },
                () => {
                    created = true;
                    throw new Error("Unexpected resource creation");
                },
            ),
            /invalid endpoint/,
        );
        assert.equal(created, false);
    }
});

/**
 * This regression starts the real browserless runner and retains traces of two controlled failures, inflating
 * every member one by one to check dynamic sentinels rather than only the final error message. The private
 * sidecar is not added to the trace; the Python standard ZIP implementation checks the source, JSON escaping,
 * and encoded body, outputting only boolean facts.
 */
test("retained Playwright traces exclude recovery credentials after cleanup", { timeout: 40_000 }, async (context) => {
    const evidenceRoot = process.env.VERIQ_RECOVERY_AUDIT_DIR;
    if (evidenceRoot) await mkdir(evidenceRoot, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(evidenceRoot ?? tmpdir(), "veriq-recovery-trace-"));
    await withCleanup(
        async () => {
            const config = join(directory, "playwright.config.cjs");
            const reportPath = join(directory, "report.json");
            await writeFile(
                config,
                `module.exports = ${JSON.stringify({
                    testDir: join(dirname(fileURLToPath(import.meta.url)), "fixtures"),
                    testMatch: "restore-test-admin-trace.fixture.ts",
                    workers: 1,
                    retries: 0,
                    timeout: 10_000,
                    globalTimeout: 20_000,
                    outputDir: join(directory, "results"),
                    reporter: [["json", { outputFile: reportPath }]],
                    use: { trace: "retain-on-failure" },
                })};`,
                { mode: 0o600 },
            );
            const require = createRequire(import.meta.url);
            const run = spawnSync(
                process.execPath,
                [require.resolve("@playwright/test/cli"), "test", "--config", config],
                {
                    env: { ...process.env, VERIQ_RECOVERY_PROBE_DIR: directory },
                    encoding: "utf8",
                    timeout: 30_000,
                    maxBuffer: 1024 * 1024,
                },
            );
            await writeFile(join(directory, "runner.log"), run.stdout + run.stderr, { mode: 0o600 });
            const report = JSON.parse(await readFile(reportPath, "utf8"));
            const audit = spawnSync(
                "python3",
                [
                    "-c",
                    `
import base64, json, pathlib, re, sys, zipfile
root = pathlib.Path(sys.argv[1])
sentinels = []
facts = []
for mode in ("success", "network-failure"):
    data = json.loads((root / (mode + ".json")).read_text())
    sentinels.extend(data.pop("sentinels"))
    facts.append(data["cleanupSettled"] and data["protocolValid"] and data["requests"] == 4
        and data["recovered"] == (mode == "success") and data["patched"] == data["recovered"]
        and data["fixedFailure"] == (mode == "network-failure"))
needles = [variant.encode() for value in sentinels for variant in
    (value, json.dumps(value)[1:-1], base64.b64encode(value.encode()).decode())]
leaked = False
positive = 0
members = 0
archives = list((root / "results").rglob("*.zip"))
blobs = [(root / "runner.log").read_bytes(), (root / "report.json").read_bytes()]
blobs.extend(path.read_bytes() for path in (root / "results").rglob("*") if path.is_file() and path.suffix != ".zip")
for archive in archives:
    with zipfile.ZipFile(archive) as zipped:
        marked = False
        for member in zipped.infolist():
            members += 1
            content = zipped.read(member)
            blobs.append(content)
            if member.filename.endswith(".trace"):
                for line in content.splitlines():
                    event = json.loads(line)
                    marked |= (event.get("type") == "before" and event.get("method") == "test.step"
                        and event.get("title") == "trace-positive-control")
        positive += marked
for blob in blobs:
    decoded = []
    for token in re.findall(rb"[A-Za-z0-9+/]{16,}={0,2}", blob):
        try:
            decoded.append(base64.b64decode(token + b"=" * (-len(token) % 4), validate=True))
        except ValueError:
            pass
    leaked |= any(needle in content for needle in needles for content in [blob, *decoded])
report = json.loads((root / "report.json").read_text())
def results(suite):
    return [result for spec in suite.get("specs", []) for test in spec["tests"] for result in test["results"]] + [
        result for child in suite.get("suites", []) for result in results(child)]
recorded = results(report)
controlled = len(recorded) == 2 and all(
    result["status"] == "failed" and len(result["errors"]) == 1
    and result["errors"][0]["message"].splitlines()[0] == "Error: Controlled recovery trace probe failure"
    for result in recorded)
print(json.dumps({"controlledBodyFailures": controlled, "twoRetainedArchives": len(archives) == 2,
    "nonemptyMembers": members > 0,
    "positiveTraceControl": positive == 2, "protocolAndCleanup": all(facts), "secretLeak": leaked}))
`,
                    directory,
                ],
                { encoding: "utf8", timeout: 5_000, maxBuffer: 1024 * 1024 },
            );
            assert.equal(audit.status === 0 && audit.signal === null, true);
            const facts = JSON.parse(audit.stdout);
            context.diagnostic(JSON.stringify({ expectedRunnerExit: run.status === 1, ...facts }));
            assert.equal(run.status === 1 && run.signal === null, true);
            assert.equal(report.stats.unexpected === 2 && report.stats.skipped === 0, true);
            assert.deepEqual(facts, {
                controlledBodyFailures: true,
                twoRetainedArchives: true,
                nonemptyMembers: true,
                positiveTraceControl: true,
                protocolAndCleanup: true,
                secretLeak: false,
            });
        },
        async () => {
            if (!evidenceRoot) await rm(directory, { recursive: true, force: true });
        },
    );
});
