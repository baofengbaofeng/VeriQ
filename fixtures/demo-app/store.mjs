import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";

export class Problem extends Error {
    constructor(status) {
        super("Demo request rejected");
        this.status = status;
    }
}
export function check(ok, status = 400) {
    if (!ok) throw new Problem(status);
}
export const token = () => randomBytes(32).toString("base64url");
export const digest = (value) => createHash("sha256").update(value).digest("hex");
export const equal = (a, b) =>
    typeof a === "string" && typeof b === "string" && timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));
export const text = (v) => typeof v === "string" && v.length > 0;
export const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const now = () => Date.now() / 1000;
// Match the original sorted, ASCII-escaped JSON to allow retries against an existing SQLite file.
function canonical(value) {
    const sorted = (_k, v) =>
        object(v)
            ? Object.fromEntries(
                  Object.keys(v)
                      .sort()
                      .map((k) => [k, v[k]]),
              )
            : v;
    return JSON.stringify(value, sorted).replace(
        /[\u007f-\uffff]/g,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
    );
}
export class Store {
    constructor(file) {
        const path = resolve(file);
        check(!(lstatSync(dirname(path)).mode & 0o022));
        const stat = lstatSync(path, { throwIfNoEntry: false });
        check(!stat || (stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077)));
        this.db = new DatabaseSync(path);
        try {
            this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000");
            this.transaction(() => {
                const { user_version: version } = this.db.prepare("PRAGMA user_version").get();
                check(version === 0 || version === 1, 500);
                if (version === 0) {
                    // Existing demo stores have no version. Rename both tables in one transaction.
                    this.db.exec(
                        `
                        CREATE TABLE IF NOT EXISTS fixtures(fixture_id TEXT PRIMARY KEY,` +
                            `key TEXT UNIQUE NOT NULL,namespace TEXT UNIQUE NOT NULL,` +
                            `request_hash TEXT NOT NULL,cleanup_token TEXT NOT NULL,` +
                            `state TEXT NOT NULL,expires REAL NOT NULL,variables TEXT NOT NULL);
                        CREATE TABLE IF NOT EXISTS employees(id TEXT PRIMARY KEY,` +
                            `namespace TEXT NOT NULL,name TEXT NOT NULL);
                        ALTER TABLE fixtures RENAME TO veriq_fixtures;
                        ALTER TABLE employees RENAME TO veriq_employees;
                        PRAGMA user_version=1;
                    `,
                    );
                }
            });
        } catch (error) {
            this.db.close();
            throw error;
        }
    }
    transaction(fn) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const result = fn();
            this.db.exec("COMMIT");
            return result;
        } catch (e) {
            this.db.exec("ROLLBACK");
            if (e.errcode === 2067 || e.errcode === 1555) throw new Problem(409);
            throw e;
        }
    }
    find(key) {
        return this.db.prepare("SELECT * FROM veriq_fixtures WHERE key=?").get(key);
    }
    prepare(data) {
        return this.transaction(() => {
            const hash = digest(canonical(data));
            const old = this.find(data.idempotencyKey);
            if (old) {
                check(old.request_hash === hash && old.state === "OPEN" && old.expires > now(), 409);
                return {
                    fixtureId: old.fixture_id,
                    namespace: old.namespace,
                    cleanupToken: old.cleanup_token,
                    variables: JSON.parse(old.variables),
                };
            }
            const fixtureId = randomUUID(),
                cleanupToken = token(),
                variables = { code: "employee-" + fixtureId };
            this.db
                .prepare("INSERT INTO veriq_fixtures VALUES(?,?,?,?,?,'OPEN',?,?)")
                .run(
                    fixtureId,
                    data.idempotencyKey,
                    data.namespace,
                    hash,
                    cleanupToken,
                    now() + data.ttlSeconds,
                    JSON.stringify(variables),
                );
            return { fixtureId, namespace: data.namespace, cleanupToken, variables };
        });
    }
    cleanup(key, namespace, proof) {
        return this.transaction(() => {
            const row = this.find(key);
            if (!row) {
                // A cleanup that races preparation permanently closes this namespace.
                this.db
                    .prepare("INSERT INTO veriq_fixtures VALUES(?,?,?,'closed','','CLOSED',?,'{}')")
                    .run(randomUUID(), key, namespace, now());
                return { status: "ALREADY_CLEANED" };
            }
            check(row.namespace === namespace, 409);
            if (proof !== undefined) check(equal(proof, row.cleanup_token), 403);
            this.db.prepare("UPDATE veriq_fixtures SET state='CLOSED' WHERE key=?").run(key);
            this.db.prepare("DELETE FROM veriq_employees WHERE namespace=?").run(namespace);
            return { fixtureId: row.fixture_id, status: row.state === "CLOSED" ? "ALREADY_CLEANED" : "CLEANED" };
        });
    }
    scope(data) {
        check("code" in data !== "namespace" in data);
        if ("namespace" in data) {
            check(text(data.namespace));
            return data.namespace;
        }
        check(text(data.code));
        const row = this.db
            .prepare("SELECT namespace FROM veriq_fixtures WHERE json_extract(variables,'$.code')=?")
            .get(data.code);
        check(row, 404);
        return row.namespace;
    }
    create(namespace, name) {
        return this.transaction(() => {
            const row = this.db.prepare("SELECT state,expires FROM veriq_fixtures WHERE namespace=?").get(namespace);
            check(row?.state === "OPEN" && row.expires > now(), 409);
            const id = randomUUID();
            this.db.prepare("INSERT INTO veriq_employees VALUES(?,?,?)").run(id, namespace, name);
            return { id, status: "CREATED" };
        });
    }
    employees(namespace) {
        return {
            items: this.db
                .prepare("SELECT id,name FROM veriq_employees WHERE namespace=? ORDER BY rowid")
                .all(namespace),
        };
    }
    maintenance(limit) {
        check(Number.isInteger(limit) && limit >= 1 && limit <= 100);
        const rows = this.db
            .prepare(
                "SELECT key,namespace FROM veriq_fixtures WHERE state='OPEN' " +
                    "AND expires<=? ORDER BY expires,rowid LIMIT ?",
            )
            .all(now(), limit + 1);
        for (const row of rows.slice(0, limit)) this.cleanup(row.key, row.namespace);
        return { processed: Math.min(rows.length, limit), hasMore: rows.length > limit };
    }
}
