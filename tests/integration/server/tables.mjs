import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
const [a, b] = [process.env.VERIQ_A, process.env.VERIQ_B];
assert(a && b && a !== b);
const instance = randomUUID();
const call = async (base, path, token, body, status = 200, method) => {
    const r = await fetch(base + "/api/v1/" + path, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: {
            "x-veriq-instance": instance,
            ...(token ? { authorization: "Bearer " + token } : {}),
            "content-type": "application/json",
        },
        body: JSON.stringify(body),
    });
    const raw = await r.text();
    assert.equal(r.status, status, path + " " + r.status + " " + (r.ok ? "" : raw.slice(0, 200)));
    return raw ? JSON.parse(raw) : null;
};
const session = await call(a, "login", null, {
    email: "admin@example.test",
    password: process.env.VERIQ_ADMIN_PASSWORD,
});
const { token } = session,
    ws = (await call(a, "workspaces", token, { requestId: randomUUID(), name: "Tables " + randomUUID() }))
        .workspaceId,
    root = "workspaces/" + ws + "/";
const route = root + "table-queries";
const create = (kind, rows, status) => call(a, route, token, { kind, rows }, status);
const row = (id, value) => ({ id, value });
const read = (id, query = "", revision = 1, who = token, status = 200) =>
    call(b, route + "/" + id + "?revision=" + revision + query, who, undefined, status);
const close = (id, status = 204) => call(b, route + "/" + id, token, undefined, status, "DELETE");
const entries = Array.from({ length: 1031 }, (_, index) =>
    row("r" + index, { index, row: { key: "Line_" + index, values: { score: index, "sort.key": index % 4 } } }),
);
for (const rows of [[entries[0], entries[0]], [row("bad", {})]]) await create("DATASET_ROWS", rows, 400);
await create("unknown", [], 400);
await create("DATASET_ROWS", [{ ...entries[0], other: 1 }], 422);
const table = await create("DATASET_ROWS", entries);
assert.equal(table.revision, 1);
assert.ok(Date.parse(table.expiresAt) > Date.now());
const second = await read(table.id, "&page=2&size=2&sort=value.score:desc");
assert.equal(second.total, 1031);
assert.deepEqual(second.items, [entries[1028], entries[1027]]);
assert.deepEqual((await read(table.id, "&q=line_103")).items, [entries[103], entries[1030]]);
assert.deepEqual((await read(table.id, "&size=2&sort=value.sort.key:asc,position:desc")).items, [
    entries[1028],
    entries[1024],
]);
assert.equal((await read(table.id, "&page=900&size=5")).total, 1031);
for (const q of ["&choiceField=pages", "&rowType=true", "&sort=position:asc,position:desc", "&sort=bad:asc"])
    await read(table.id, q, 1, token, 400);
const email = randomUUID() + "@example.test",
    password = randomUUID();
const invitation = await call(b, root + "identity/invite", token, { email, role: "EDITOR" });
await call(a, "identity/accept-invite", null, { token: invitation.token, password });
const peer = await call(a, "login", null, { email, password });
await read(table.id, "", 1, peer.token, 404);
const req = { revision: 1, rows: [entries[2]] };
await call(b, route + "/" + table.id, peer.token, req, 404, "PUT");
await call(b, route + "/" + table.id, peer.token, undefined, 404, "DELETE");
const race = await Promise.all(
    [a, b].map((host) =>
        fetch(host + "/api/v1/" + route + "/" + table.id, {
            method: "PUT",
            headers: { authorization: "Bearer " + token, "content-type": "application/json" },
            body: JSON.stringify(req),
        }),
    ),
);
assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
for (const response of race) await response.arrayBuffer();
await read(table.id, "", 1, token, 409);
assert.deepEqual((await read(table.id, "", 2)).items, req.rows);
await close(table.id);
await read(table.id, "", 2, token, 404);
console.log(
    "PASS private table multiblock paging, stable numeric sorting, editor isolation, concurrent " +
        "replacement and deletion",
);
const forms = await create("FORM_ROWS", [
    row("one", { terms: ["Alpha"], type: "aria", exact: true }),
    row("two", { terms: ["ALPHA"], type: "css", exact: false }),
]);
assert.equal((await read(forms.id, "&rowType=aria&q=alpha")).items[0].id, "one");
assert.equal((await read(forms.id, "&sort=exact:asc")).items[0].id, "two");
const names = await create("V1_UNDECLARED_FIELDS", [
    row("source", { keys: ["keep", "remove"], declared: ["remove"] }),
]);
assert.equal((await read(names.id)).items[0].value.name, "keep");
const fields = await create("DATASET_FIELDS", [row("a", ["amount", { type: "number" }])]);
assert.equal((await read(fields.id, "&q=number")).total, 1);
const mappings = await create("IMPORT_MAPPING", [
    row("one", { header: "a", field: "name", type: "string", _known: true }),
    row("two", { header: "b", field: "ref", type: "number", _known: false }),
]);
assert.equal((await read(mappings.id)).items[0].id, "two");
const msg = await create("MESSAGE_TABLE", [row("a", { cells: [{ text: "Check mark" }] })]);
assert.equal((await read(msg.id, "&q=MARK")).total, 1);
const source = await create("EDITOR_CHOICES", [
    row("editor", {
        fields: { order: {} },
        variables: { total: {} },
        steps: [
            { id: "open", observers: [{ kind: "newPage", pageKey: "receipt" }, { id: "req" }] },
            { id: "save", observers: [{ kind: "newPage", pageKey: "final" }] },
        ],
    }),
]);
const choices = async (scope) => (await read(source.id, "&choiceField=" + scope)).items.map((e) => e.value);
assert.deepEqual(await choices("pages&stepIndex=1"), ["receipt"]);
assert.deepEqual(await choices("afterPages&stepIndex=1"), ["receipt", "final"]);
assert.deepEqual(await choices("sources&stepIndex=0"), ["request:req", "response:req"]);
assert.deepEqual(await choices("bindings"), ["{{data.order}}", "{{vars.total}}"]);
assert.deepEqual(await choices("checkpoints&exactChoice=Open"), []);
assert.deepEqual(await choices("checkpoints&exactChoice=open"), ["open"]);
await read(source.id, "&choiceField=pages&stepIndex=2", 1, token, 400);
console.log("PASS seven private projections, form search, unmapped imports and step-scoped editor choices");
const fieldsSpec = { name: { type: "string", required: true, nullable: false } };
const columns = [{ header: "Name", field: "name", type: "string" }];
const dataset = {
    schemaVersion: "2.0",
    shape: "TREE",
    fields: fieldsSpec,
    source: {
        kind: "STATIC",
        rows: [
            { key: "parent", values: { name: "Account" }, parentKey: null, order: 0 },
            { key: "child", values: { name: "Orders" }, parentKey: "parent", order: 1 },
        ],
    },
};
const preflight = (data, fields = columns) =>
    call(b, route + "/import-preview", token, { dataset: data, columns: fields });
assert.deepEqual((await preflight(dataset)).issues, []);
assert.equal((await preflight(dataset, [...columns, ...columns])).issues[0].code, "DUPLICATE_COLUMN");
const authored = (data) => ({ kind: "DATASET", document: data });
const registration = {
    kind: "DATASET",
    name: "Order tree",
    key: "TREE_" + randomUUID().toUpperCase(),
    content: authored(dataset),
    clientDraftId: randomUUID(),
};
for (const [extra, code] of [
    [{ parentKey: "child" }, "DATASET_TREE_CYCLE"],
    [{ parentKey: "unknown" }, "DATASET_ORPHAN_NODE"],
    [{ values: { name: 7 } }, "DATASET_FIELD_TYPE_MISMATCH"],
    [{ values: {} }, "DATASET_REQUIRED_FIELD_MISSING"],
    [{ key: "child" }, "DATASET_DUPLICATE_ROW_KEY"],
]) {
    const test = structuredClone(dataset);
    Object.assign(test.source.rows[0], extra);
    assert.equal((await preflight(test)).issues[0].code, code);
    await call(a, root + "resources", token, { ...registration, content: authored(test) }, 422);
}
const saved = await call(b, root + "resources", token, registration, 201);
const pinned = { kind: "DATASET_ROWS", draft: { resourceId: saved.id, revision: 1 } };
const copy = await call(a, route, token, pinned);
assert.deepEqual(
    (await read(copy.id)).items,
    dataset.source.rows.map((value, i) => row(String(i), { index: i, row: value })),
);
await call(b, route, token, { ...pinned, draft: { resourceId: saved.id, revision: 2 } }, 409);
await call(a, route, token, { ...pinned, rows: [] }, 400);
await call(b, route + "/" + copy.id, token, { revision: 1, rows: [entries[3]] }, 200, "PUT");
assert.deepEqual((await read(copy.id, "", 2)).items, [entries[3]]);
assert.deepEqual((await call(a, root + "resources/" + saved.id + "/draft", token)).content, registration.content);
console.log(
    "PASS static draft snapshot, invalid tree and cell diagnostics, direct save rejection and isolated edits",
);
const blank = { kind: "FORM_ROWS", rows: [] };
const reserved = [];
for (let i = 0; i < 31; i++) reserved.push(await call(a, route, peer.token, blank));
const last = await Promise.all(
    [a, b].map((host) =>
        fetch(host + "/api/v1/" + route, {
            method: "POST",
            headers: { authorization: "Bearer " + peer.token, "content-type": "application/json" },
            body: JSON.stringify(blank),
        }),
    ),
);
assert.deepEqual(last.map((r) => r.status).sort(), [200, 429]);
for (const response of last)
    if (response.ok) reserved.push(await response.json());
    else await response.arrayBuffer();
await call(b, route + "/" + reserved[0].id, peer.token, { revision: 1, rows: [] }, 200, "PUT");
for (const { id } of reserved) await call(b, route + "/" + id, peer.token, undefined, 204, "DELETE");
assert.ok((await call(a, route, peer.token, blank)).id);
console.log("PASS cross-node quota race, replacement at capacity and reuse after deletion");
if (process.env.VERIQ_TEST_WORKSPACE_UI === "1")
    await (await import("../../e2e/browser/journeys/rust-tables.mjs")).checkTables(ws, saved.id);
