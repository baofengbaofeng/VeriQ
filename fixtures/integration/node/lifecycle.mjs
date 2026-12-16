// Run against an isolated demo. Keep both identities and the cleanup receipt out of logs.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual, parseArgs } from "node:util";

function requireResult(ok, message) {
    if (!ok) throw new Error(message);
}

function client(base, build) {
    requireResult(/^https?:\/\/[^/?#@\\%\s]+\/?$/iu.test(base), "Invalid origin");
    const origin = new URL(base);
    requireResult(
        origin.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname),
        "Use HTTPS outside loopback",
    );
    return async (path, token, data, expected = 200) => {
        const res = await fetch(new URL(path, origin), {
            method: data === undefined ? "GET" : "POST",
            headers: {
                Authorization: "Bearer " + token,
                Accept: "application/json",
                ...(data === undefined ? {} : { "Content-Type": "application/json" }),
            },
            body: JSON.stringify(data),
            redirect: "error",
            signal: AbortSignal.timeout(15_000),
        });
        requireResult(
            res.status === expected && res.headers.get("x-request-id") && res.headers.get("x-build-sha") === build,
            "Unexpected response",
        );
        const chunks = [];
        let length = 0;
        for await (const chunk of res.body) {
            length += chunk.length;
            requireResult(length <= 1_048_576, "Response too large");
            chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    };
}

async function lifecycle() {
    const { values } = parseArgs({
        options: {
            "base-url": { type: "string" },
            "build-sha": { type: "string" },
            workspace: { type: "string" },
            "probe-contract": { type: "boolean" },
        },
    });
    const business = process.env.VERIQ_DEMO_BUSINESS_TOKEN;
    const fixture = process.env.VERIQ_DEMO_FIXTURE_TOKEN;
    const workspaceId = values.workspace;
    requireResult(
        business && fixture && business !== fixture && workspaceId?.trim() && values["build-sha"]?.trim(),
        "Missing configuration",
    );
    const call = client(values["base-url"], values["build-sha"]);
    requireResult((await call("/me", business)).id === "editor", "Business identity mismatch");
    requireResult((await call("/me", fixture)).id === "fixture-service", "Fixture identity mismatch");
    const caseExecutionId = randomUUID();
    const namespace = "veriq-example-" + caseExecutionId;
    const idempotencyKey = [workspaceId, caseExecutionId, 1].join(":");
    const envelope = { workspaceId, caseExecutionId, attemptNo: 1, namespace, idempotencyKey };
    const employees = "/employees?" + new URLSearchParams({ namespace });
    const name = "VeriQ synthetic employee";
    let prepared;
    try {
        const prepare = { ...envelope, input: { name }, ttlSeconds: 300 };
        prepared = await call("/prepare", fixture, prepare);
        requireResult(isDeepStrictEqual(prepared, await call("/prepare", fixture, prepare)), "Replay changed");
        const query = "/query?" + new URLSearchParams({ idempotencyKey });
        requireResult((await call(query, fixture)).state === "OPEN", "Fixture is not open");
        if (values["probe-contract"]) {
            await call("/prepare", fixture, { ...prepare, input: { name: "Changed input" } }, 409);
            await call("/employees", fixture, { namespace, name }, 403);
            await call("/prepare", business, prepare, 403);
        }
        // Never retry a business write on an unknown result.
        const created = await call("/employees", business, { code: prepared.variables.code, name });
        const { items } = await call(employees, business);
        requireResult(
            created.status === "CREATED" && isDeepStrictEqual(items, [{ id: created.id, name }]),
            "Persisted employee differs",
        );
    } finally {
        // The stable envelope also permits cleanup if the prepare response was lost.
        const cleanup = { ...envelope, cleanupToken: prepared?.cleanupToken };
        const receipt = await call("/cleanup", fixture, cleanup);
        requireResult(["CLEANED", "ALREADY_CLEANED"].includes(receipt.status), "Cleanup failed");
        requireResult((await call("/cleanup", fixture, cleanup)).status === "ALREADY_CLEANED", "Cleanup replay failed");
    }
    requireResult(isDeepStrictEqual((await call(employees, business)).items, []), "Cleanup incomplete");
}

try {
    await lifecycle();
    console.log("HTTP example completed with persisted read and idempotent cleanup");
} catch {
    console.error("HTTP example failed. Check configuration and business state before retrying.");
    process.exitCode = 1;
}
