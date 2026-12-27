import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { CloudReportAdapter, reportFailureGroups } from "../../../src/features/reports/adapters";
import { ApiError } from "../../../src/transport/api";

const workspaceId = crypto.randomUUID();
const runId = crypto.randomUUID();
const attemptId = crypto.randomUUID();
const artifactId = crypto.randomUUID();
const base = `/api/v1/workspaces/${workspaceId}`;
const run = `${base}/runs/${runId}`;
const attempt = `${base}/attempts/${attemptId}`;
const adapter = new CloudReportAdapter(workspaceId);

test("raw evidence requires a successful same-origin transfer and never falls back to an error document", async (t) => {
    const controller = new AbortController();
    const bytes = new Uint8Array([0, 255, 13, 9]);
    let calls = 0;
    t.mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
        assert.equal(url, `${attempt}/artifacts/${artifactId}`);
        assert.equal(options.signal, controller.signal);
        assert.equal(options.redirect, "error");
        assert.equal(options.credentials, "same-origin");
        calls++;
        if (calls === 1) return Response.json({ code: "FORBIDDEN", message: "Access revoked" }, { status: 403 });
        if (calls === 3) controller.abort();
        return new Response(bytes, { headers: { "Content-Type": "application/octet-stream" } });
    });
    const read = () => adapter.download(attemptId, artifactId, controller.signal);
    await assert.rejects(read(), /Access revoked/);
    const value = await read();
    assert.equal(value.type, "application/octet-stream");
    assert.deepEqual(new Uint8Array(await value.arrayBuffer()), bytes);
    await assert.rejects(read(), { name: "AbortError" });
    assert.equal(calls, 3);
});

test("report requests preserve attempt, case, page, labels and cursor", async (t) => {
    const context = { runId, attemptId };
    const caseExecutionId = crypto.randomUUID();
    const signal = new AbortController().signal;
    const expected = [
        `${run}/report/header`,
        `${run}/report`,
        `${run}/attempts/${attemptId}/display`,
        `${attempt}/history?after=1024`,
        `${attempt}/artifacts?page=3&size=25`,
        run +
            "/report/artifacts?page=2&size=100&caseExecutionId=" +
            caseExecutionId +
            "&includeLabels=false&states=AVAILABLE",
        `${run}/report/cases?page=7&size=10&failureCode=TIMEOUT`,
        `${base}/runs?page=2&size=10`,
        run,
    ];
    let calls = 0;
    t.mock.method(globalThis, "fetch", (path: string, options: RequestInit) => {
        assert.equal(path, expected[calls++]);
        assert.equal(options.method, "GET");
        assert.equal(options.signal, signal);
        return Response.json({ items: [], run: { id: runId } });
    });
    assert.equal(adapter.cloudWorkspaceId, workspaceId);
    await adapter.header(runId, signal);
    await adapter.report(runId, signal);
    await adapter.display(runId, attemptId, signal);
    await adapter.history(context, 1024, signal);
    await adapter.artifacts(context, { page: 3, size: 25 }, signal);
    await adapter.runArtifacts(
        runId,
        { page: 2, size: 100, caseExecutionId, includeLabels: false, states: "AVAILABLE" },
        signal,
    );
    await adapter.cases(runId, { page: 7, failureCode: "TIMEOUT" }, signal);
    await adapter.list({ page: 2 }, signal);
    await adapter.run(runId, signal);
    assert.equal(calls, expected.length);
});

test("diagnostics preserve order and reject partial results after a denial", async (t) => {
    const matches = Array.from({ length: 101 }, (_, id) => ({ kind: "FAILURE", code: `ERROR_${id}`, occurrences: 1 }));
    const signal = new AbortController().signal;
    let requests = 0;
    t.mock.method(globalThis, "fetch", (path: string, options: RequestInit) => {
        const page = 1 + (requests++ % 2);
        assert.equal(path, `${run}/diagnostics?page=${page}&size=100&kind=FAILURE`);
        assert.equal(options.signal, signal);
        if (requests === 4) return Response.json({ code: "FORBIDDEN", message: "Denied" }, { status: 403 });
        const items = page === 1 ? matches.slice(0, 100) : [matches[100], { kind: "RETRY_RECOVERY" }];
        return Response.json({ page, size: 100, totalPages: 2, total: 102, items });
    });
    assert.deepEqual(await reportFailureGroups(workspaceId, runId, signal), matches);
    await assert.rejects(
        reportFailureGroups(workspaceId, runId, signal),
        (e) => e instanceof ApiError && e.status === 403,
    );
    assert.equal(requests, 4);
});

function frame(kind: string, body: unknown, id = "cursor") {
    return `id: ${id}\nevent: ${kind}\ndata: ${JSON.stringify(body)}\n\n`;
}
function events(text: string) {
    return new Response(text, { headers: { "Content-Type": "text/event-stream", "X-Request-Id": "test-request" } });
}

test("a successful stream carrying a terminal authorization frame stops before subsequent private data", async (t) => {
    const codes = [
        ["REPORT_EXPIRED", 410],
        ["FORBIDDEN", 403],
        [null, 403],
    ] as const;
    let position = 0;
    const signal = new AbortController().signal;
    const send = t.mock.method(globalThis, "fetch", (path: string, options: RequestInit) => {
        assert.equal(path, `${run}/events/stream`);
        assert.equal(options.method, "POST");
        assert.equal(options.signal, signal);
        assert.deepEqual(JSON.parse(String(options.body)), { projection: "header" });
        const code = codes[position++][0];
        return events(
            frame("report", { report: { run: { id: "ignored" } } }) +
                frame("header", { run: { id: runId } }) +
                frame("authorization", code ? { code } : null) +
                frame("header", { run: { id: "not-authorized" } }),
        );
    });
    for (const [code, status] of codes) {
        const seen: string[] = [];
        await assert.rejects(
            adapter.subscribeHeader(runId, (header) => seen.push(header.run.id), signal),
            (error) => {
                assert.ok(error instanceof ApiError);
                assert.equal(error.requestId, "test-request");
                assert.equal(error.status, status);
                assert.equal(error.code, code ?? "REPORT_ACCESS_CHANGED");
                return true;
            },
        );
        assert.deepEqual(seen, [runId]);
    }
    assert.equal(send.mock.callCount(), 3);
});

test("malformed frames and missing response streams terminate the request without retrying", async (t) => {
    const responses = [
        events("event: report\ndata: {\n\n"),
        new Response(null),
        Response.json({ code: "FORBIDDEN", message: "Denied" }, { status: 403 }),
    ];
    const send = t.mock.method(globalThis, "fetch", () => responses.shift());
    const signal = new AbortController().signal;
    const subscribe = () => adapter.subscribe(runId, () => assert.fail("untrusted frame reached consumer"), signal);
    await assert.rejects(subscribe(), SyntaxError);
    await assert.rejects(subscribe(), /stream is unavailable/);
    await assert.rejects(subscribe(), (e) => e instanceof ApiError && e.status === 403);
    assert.equal(send.mock.callCount(), 3);
});

test("a dropped report stream resumes after the last accepted frame and backs off on gateway failure", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const controller = new AbortController();
    const requests: unknown[] = [];
    const received: string[] = [];
    t.mock.method(globalThis, "fetch", (_path: string, options: RequestInit) => {
        requests.push(JSON.parse(String(options.body)));
        if (requests.length === 1)
            return events(
                frame("report", { report: { run: { state: "RUNNING" } } }, "position-1") +
                    frame("header", { run: { state: "IGNORED" } }, "not-a-report"),
            );
        if (requests.length === 2) return new Response("Gateway unavailable", { status: 503 });
        return events(frame("report", { report: { run: { state: "FINISHED" } } }, "position-2"));
    });
    const done = adapter.subscribe(
        runId,
        (next) => {
            received.push(next.run.state);
            if (next.run.state === "FINISHED") controller.abort();
        },
        controller.signal,
    );
    await setImmediate();
    t.mock.timers.tick(999);
    assert.deepEqual(requests, [{}]);
    t.mock.timers.tick(1);
    await setImmediate();
    t.mock.timers.tick(1999);
    assert.deepEqual(requests, [{}, { cursor: "position-1" }]);
    t.mock.timers.tick(1);
    await done;
    assert.deepEqual(received, ["RUNNING", "FINISHED"]);
    assert.deepEqual(requests, [{}, { cursor: "position-1" }, { cursor: "position-1" }]);
});
