import assert from "node:assert/strict";
import { test } from "node:test";
import { localOrderBy, projectPage } from "@veriq/runtime/local-storage";

test("local lists sort filtered rows before slicing and preserve input", () => {
    const rows = [
        { id: 1, state: "B" },
        { id: 4, state: "A" },
        { id: 2, state: "A" },
        { id: 3, state: "C" },
    ];
    const result = projectPage(rows, { sort: "state:asc,id:desc", size: 1, page: 2 }, (row) => [row.id], undefined, {
        state: (row) => row.state,
        id: (row) => row.id,
    });
    assert.deepEqual(result.items, [rows[2]]);
    assert.equal(rows[0]?.id, 1);
    assert.equal(result.total, 4);
});

test("only host-owned columns and directions can reach the local database", () => {
    const fields = { state: "run_state" };
    assert.equal(localOrderBy("state:asc", fields, "id DESC"), "run_state ASC, id DESC");
    for (const value of ["id:asc", "state:DESC", "state:asc,state:desc", "state:asc --", "__proto__:desc", null, 1]) {
        assert.throws(() => localOrderBy(value, fields, "id DESC"), /INVALID_SORT/);
    }
});
