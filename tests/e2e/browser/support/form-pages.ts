/**
 * The independent HTTP fixture for component interaction maintains the paged query context, reusing the
 * projection and revision sent by real forms, without accessing the manual acceptance database.
 */
import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { createHash, randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
export async function serveFormPages(
    page: Page,
    pattern = "**/table-queries**",
    saved?: { resourceId: string; revision: number; rows: { key: string }[] },
) {
    type Value =
        | { terms: string[]; type?: string }
        | { name: string }
        | { declared: string[]; keys: string[] }
        | [string, { type: string }]
        | { row: { key: string } }
        | { header: string; field: string; type: string; _known: boolean };
    type Row = { id: string; value: Value };
    const ordinaryKinds = ["FORM_ROWS", "DATASET_FIELDS", "DATASET_ROWS", "IMPORT_MAPPING"];
    const tables = new Map<string, { kind: string; rows: Row[]; revision: number }>();
    const repairInputs: { declared: string[]; keys: string[] }[] = [];
    function project(kind: string, rows: Row[]) {
        if (kind === "IMPORT_MAPPING")
            return rows.toSorted((a, b) => Number(knownColumn(a.value)) - Number(knownColumn(b.value)));
        if (kind !== "V1_UNDECLARED_FIELDS") return rows;
        const source = requirePresent(rows[0]).value as { declared: string[]; keys: string[] };
        expect(Object.keys(source).sort()).toEqual(["declared", "keys"]);
        repairInputs.push(source);
        return source.keys
            .filter((k) => !source.declared.includes(k))
            .map((name) => ({ id: createHash("sha256").update(name).digest("hex"), value: { name } }));
    }
    function knownColumn(value: Value) {
        return "_known" in value && value._known;
    }
    function searchableTerms(value: Value) {
        if (Array.isArray(value)) return [value[0], value[1].type];
        if ("row" in value) return [value.row.key];
        if ("header" in value) return [value.header, value.field, value.type];
        if ("terms" in value) return value.terms;
        if ("name" in value) return [value.name];
        throw new Error("Expected a projected row");
    }
    await page.route(pattern, async (route) => {
        const req = route.request(),
            url = new URL(req.url()),
            id = requirePresent(url.pathname.split("/").at(-1));
        const existing = tables.get(id);
        if (req.method() === "POST" && [...ordinaryKinds, "V1_UNDECLARED_FIELDS"].includes(req.postDataJSON().kind)) {
            const key = randomUUID();
            const { kind, rows, draft } = req.postDataJSON();
            if (draft && (!saved || saved.resourceId !== draft.resourceId || saved.revision !== draft.revision))
                return route.fulfill({
                    status: 409,
                    json: { code: "STALE_REVISION", message: "Synthetic draft changed" },
                });
            const source =
                draft && saved ? saved.rows.map((row, index) => ({ id: String(index), value: { row, index } })) : rows;
            tables.set(key, { kind, rows: project(kind, source), revision: 1 });
            return route.fulfill({ json: { data: { id: key, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } } });
        }
        if (!existing) return route.fallback();
        if (req.method() === "DELETE") {
            tables.delete(id);
            return route.fulfill({ status: 204 });
        }
        if (req.method() === "PUT") {
            expect(req.postDataJSON().revision).toBe(existing.revision);
            existing.rows = project(existing.kind, req.postDataJSON().rows);
            return route.fulfill({
                json: { data: { id, revision: ++existing.revision, expiresAt: "2099-01-01T00:00:00Z" } },
            });
        }
        expect(url.searchParams.get("revision")).toBe(String(existing.revision));
        const n = Number(url.searchParams.get("page")),
            size = Number(url.searchParams.get("size")),
            q = url.searchParams.get("q")?.toLowerCase() ?? "";
        const rows = existing.rows.filter(
            (row) =>
                (!url.searchParams.has("rowType") ||
                    ("type" in row.value && row.value.type === url.searchParams.get("rowType"))) &&
                searchableTerms(row.value).some((term) => term.toLowerCase().includes(q)),
        );
        return route.fulfill({
            json: {
                data: {
                    items: rows.slice((n - 1) * size, n * size),
                    page: n,
                    size,
                    total: rows.length,
                    totalPages: Math.ceil(rows.length / size),
                    revision: existing.revision,
                },
            },
        });
    });
    return {
        sources: repairInputs,
        activeRepairs: () => Array.from(tables.values()).filter((t) => t.kind === "V1_UNDECLARED_FIELDS").length,
    };
}
