import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { AuditOutbox, auditAction } from "../src/main/local/operation-audit.ts";
import { HostSession } from "../src/main/auth/session.ts";
import { employeeAuthorization } from "./support/employee-authorization.ts";

const scope = { origin: "https://control.test", userId: "70bc3123-115c-44ee-9fa2-20a07da4960c" };

test("offline audit survives reopen and never replays another identity or origin's events", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriq-desktop-audit-test-"));
    const path = join(directory, "audit.sqlite");
    try {
        const initial = new AuditOutbox(path);
        const first = initial.begin(scope, "recordingDraftSave");
        const connection: DatabaseSync = Reflect.get(initial, "db");
        const pendingColumns = connection.prepare("PRAGMA temp.table_info(desktop_audit_running)").all();
        assert.deepEqual(
            pendingColumns.map(({ name }) => name),
            ["id", "event_id", "deleted", "created_by", "created_at", "updated_by", "updated_at"],
        );
        assert.equal(
            connection.prepare("SELECT id FROM temp.desktop_audit_running WHERE event_id=?").get(first)?.id,
            10000,
        );
        initial.finish(first, "success");
        initial.finish(initial.begin({ ...scope, origin: "https://other.test" }, "recordingDraftSave"), "failure");
        const otherUser = { ...scope, userId: "fbfea13c-5070-488b-9d2b-3c34416ae24a" };
        initial.finish(initial.begin(otherUser, "localTableRead"), "success");
        initial.finish(initial.begin(undefined, "configure"), "success");
        initial.close();

        const reopened = new AuditOutbox(path);
        try {
            const [pending] = reopened.pending(scope);
            assert.ok(pending);
            assert.equal(pending.action, "recordingDraftSave");
            assert.equal(pending.outcome, "success");
            assert.equal(reopened.pending(scope).length, 1);
            assert.equal(reopened.page(scope, { page: 100, size: 1 }).total, 1);
            assert.deepEqual(reopened.page(scope, { page: 100, size: 1 }).items, []);
            reopened.confirm({ ...scope, origin: "https://other.test" }, [pending.id]);
            assert.equal(reopened.pending(scope).length, 1);
            reopened.confirm(scope, [pending.id]);
            assert.equal(reopened.pending(scope).length, 0);
            assert.equal(reopened.page(scope, {}).items[0]?.delivery, "delivered");
        } finally {
            reopened.close();
        }

        const physical = new DatabaseSync(path, { readOnly: true });
        try {
            assert.deepEqual(physical.prepare("PRAGMA foreign_key_list(desktop_audit_events)").all(), []);
            assert.equal(physical.prepare("SELECT MIN(id) id FROM desktop_audit_events").get()?.id, 10000);
            const columns = physical
                .prepare("PRAGMA table_info(desktop_audit_events)")
                .all()
                .map(({ name }) => name);
            assert.equal(columns[0], "id");
            assert.deepEqual(columns.slice(-5), ["deleted", "created_by", "created_at", "updated_by", "updated_at"]);
            const definition = physical
                .prepare("SELECT sql FROM sqlite_schema WHERE name='desktop_audit_events'")
                .get();
            assert.equal(String(definition?.sql).match(/\/\* [A-Z][^*]+\. \*\//g)?.length, columns.length + 1);
        } finally {
            physical.close();
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("version one audit migration retains pending events, audit values and old physical IDs", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "veriq-desktop-audit-v1-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, "audit.sqlite");
    const fixture = new URL("./fixtures/desktop-audit-v1.json", import.meta.url);
    const release: string[] = JSON.parse(await readFile(fixture, "utf8"));
    const businessId = "c4f7e86d-fb3b-4cb2-bc71-1c2e6912272c";
    const observed = "2024-02-03T04:05:06.123Z";
    const key = createHash("sha256")
        .update(JSON.stringify([scope.origin, scope.userId]))
        .digest("hex");
    {
        using old = new DatabaseSync(file);
        old.exec(release.join("\n"));
        old.prepare(
            `INSERT INTO desktop_audit_events
            (id,business_id,owner_key,action,outcome,occurred_at,created_by,updated_at,updated_by)
            VALUES(53,?,?,'recordingDraftSave','success',?,'SYSTEM:HISTORY',?,'SYSTEM:REVIEW')`,
        ).run(businessId, key, observed, observed);
    }
    const migrated = new AuditOutbox(file);
    try {
        assert.equal(migrated.pending(scope)[0]?.id, businessId);
        migrated.finish(migrated.begin(scope, "recordingDraftList"), "success");
        using db = new DatabaseSync(file);
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
        const saved = db
            .prepare("SELECT id,created_by,updated_by,updated_at FROM desktop_audit_events WHERE business_id=?")
            .get(businessId);
        assert.deepEqual(Object.values(saved ?? {}), [53, "SYSTEM:HISTORY", "SYSTEM:REVIEW", observed]);
        assert.equal(db.prepare("SELECT MAX(id) AS id FROM desktop_audit_events").get()?.id, 10000);
    } finally {
        migrated.close();
    }
});

test("interrupted local commands persist an aborted attempt without uploading an in-flight outcome", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriq-desktop-audit-test-"));
    const path = join(directory, "audit.sqlite");
    try {
        const initial = new AuditOutbox(path);
        const id = initial.begin(scope, "recordingDraftSave");
        assert.deepEqual(initial.pending(scope), []);
        assert.equal(initial.page(scope, {}).total, 0);
        initial.close();

        const reopened = new AuditOutbox(path);
        try {
            assert.deepEqual(
                reopened.pending(scope).map(({ id, outcome }) => ({ id, outcome })),
                [
                    {
                        id,
                        outcome: "aborted",
                    },
                ],
            );
        } finally {
            reopened.close();
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("only fixed desktop operation labels can reach the durable audit", () => {
    assert.equal(
        auditAction("recordingDraft", { action: "put", owner: "forged", data: "secret" }),
        "recordingDraftSave",
    );
    assert.equal(auditAction("localTable", { action: "query", q: "secret" }), "localTableRead");
    assert.equal(auditAction("cloud", { operation: "http://invalid" }), undefined);
    assert.equal(auditAction("local", { operation: "auditPage" }), "localAgentRead");
});

test("the host sends only its metadata to the fixed endpoint and accepts the full receipt", async () => {
    const event = {
        id: "c4f7e86d-fb3b-4cb2-bc71-1c2e6912272c",
        action: "recordingDraftSave",
        outcome: "success",
        occurredAt: "2026-01-01T12:00:00.000Z",
    } as const;
    const auth = employeeAuthorization();
    let invalid = false;
    const host = new HostSession(
        {
            fetch: async (url, request) => {
                assert.equal(String(url), scope.origin + "/api/v1/audit/desktop-events");
                assert.equal(request?.method, "POST");
                assert.equal(request?.credentials, "omit");
                assert.equal(request?.redirect, "error");
                assert.match(new Headers(request?.headers).get("Authorization") ?? "", /^Bearer /);
                assert.deepEqual(JSON.parse(String(request?.body)), { events: [event] });
                return Response.json({
                    requestId: scope.userId,
                    data: { accepted: invalid ? [scope.userId] : [event.id] },
                });
            },
            clearStorageData: async () => {},
        },
        scope.origin,
        undefined,
        auth,
    );
    host.user = {
        user: { id: scope.userId, email: "owner@example.test", displayName: "Owner", disabled: false },
        expiresAt: "2030-01-01T00:00:00Z",
    };
    assert.deepEqual(await host.uploadAudit(scope.userId, [event]), [event.id]);
    invalid = true;
    await assert.rejects(host.uploadAudit(scope.userId, [event]), /INVALID_DESKTOP_AUDIT_RECEIPT/);
    await assert.rejects(host.uploadAudit(event.id, [event]), /HOST_SESSION_CHANGED/);
});
