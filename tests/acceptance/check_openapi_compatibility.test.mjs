/**
 * Exercise local schema graph checks independently of the release-only oasdiff executable.
 * Resolve actual files so nested references, links and cycles are tested before any network-aware bundler runs.
 */

import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyReferences } from "../../scripts/check_openapi_compatibility.mjs";
import { writeSource } from "./comment_audit_support.mjs";

function fixture(t, schema) {
    const parent = mkdtempSync(join(realpathSync(tmpdir()), "veriq-references-"));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    const root = join(parent, "contracts");
    const document = writeSource(
        root,
        "openapi/platform.yaml",
        JSON.stringify({ items: [{ $ref: "../schemas/item.json" }] }),
    );
    writeSource(root, "schemas/item.json", JSON.stringify(schema));
    const outside = writeSource(parent, "contracts-extra/private.json", "{}");
    return { root, document, outside };
}

test("local fragments and cyclic references terminate with all files validated", (t) => {
    const { root, document } = fixture(t, { anyOf: [{ $ref: "#/inner" }, { $dynamicRef: "sub/next.json#nested" }] });
    writeSource(root, "schemas/sub/next.json", JSON.stringify({ $ref: "../item.json" }));
    assert.doesNotThrow(() => verifyReferences(document, [root]));
    writeSource(root, "schemas/sub/next.json", "{");
    assert.throws(() => verifyReferences(document, [root]), SyntaxError);
});

// The outside file has a sibling path sharing the contract prefix. String prefix tests alone must not admit it.
for (const ref of [
    "https://example.invalid/schema",
    "//example.invalid/schema",
    "file:///local.json",
    "/absolute.json",
    "../../contracts-extra/private.json",
    "%2e%2e/%2e%2e/contracts-extra/private.json",
    "%2Fetc%2Fhosts",
    "..\\..\\contracts-extra\\private.json",
]) {
    test(`reject nested out-of-scope reference ${ref}`, (t) => {
        const { root, document } = fixture(t, { properties: { unsafe: { $dynamicRef: ref } } });
        assert.throws(() => verifyReferences(document, [root]), /escapes the contract directory/);
    });
}

test("refuse schema paths that resolve outside the root through a link", (t) => {
    const { root, document, outside } = fixture(t, { $ref: "link.json" });
    symlinkSync(outside, join(root, "schemas/link.json"));
    assert.throws(() => verifyReferences(document, [root]), /escapes the contract directory/);
    assert.throws(() => verifyReferences(outside, [root]), /escapes the contract directory/);
});

test("fail closed on absent nested documents", (t) => {
    const { root, document } = fixture(t, { $ref: "absent.json#/schema" });
    assert.throws(() => verifyReferences(document, [root]), { code: "ENOENT" });
});

test("control operations can reuse only the selected platform contract trees", (t) => {
    const { root } = fixture(t, {});
    const ref = "../../../packages/contracts/openapi/platform.yaml#/components/schemas/Item";
    const document = writeSource(root, "openapi/v1/openapi.yaml", JSON.stringify({ $ref: ref }));
    const platform = join(root, "..", "packages/contracts");
    writeSource(platform, "openapi/platform.yaml", JSON.stringify({ $ref: "../schemas/item.json" }));
    writeSource(platform, "schemas/item.json", "{}");
    const roots = [join(root, "openapi"), join(platform, "openapi"), join(platform, "schemas")];
    assert.doesNotThrow(() => verifyReferences(document, roots));
    writeSource(platform, "schemas/item.json", JSON.stringify({ $ref: "../package.json" }));
    writeSource(platform, "package.json", "{}");
    assert.throws(() => verifyReferences(document, roots), /escapes the contract directory/);
});
