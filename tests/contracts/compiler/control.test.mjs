import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function compile(input) {
    return JSON.parse(
        execFileSync(
            process.execPath,
            [fileURLToPath(new URL("../../../packages/compiler/src/control.mjs", import.meta.url))],
            {
                input,
                encoding: "utf8",
                timeout: 90000,
            },
        ),
    );
}

test("compiler resolves the virtual entry and the installed Playwright declarations", () => {
    const built = compile("export default async function test({page,expect}) { expect(page.url()).toBe(''); }");
    assert.deepEqual(built.diagnostics, []);
    assert.match(built.script, /page\.url\(\)/);
    const invalid = compile("export default async function test({page}) { page.missingMethod(); }");
    assert.deepEqual(
        invalid.diagnostics.map(({ code }) => code),
        [2339],
    );
    assert.equal(invalid.script, undefined);
});
