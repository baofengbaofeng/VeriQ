import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { x11WindowIds } from "../../tests/e2e/desktop/headed.ts";

/**
 * The fixture comes from a small X11 window actually created, mapped and closed in a private Xvfb, and the zero
 * XID in root metadata is not a queryable window; the regression must drop this sentinel while preserving all
 * non-zero candidates and duplicate root identifiers as-is, and the subsequent permission, visibility and PID checks
 * are not faked in this case.
 */
test("actual xwininfo tree excludes only the no-window sentinel", async () => {
    const tree = await readFile(new URL("../../tests/e2e/desktop/fixtures/xwininfo-tree.txt", import.meta.url), "utf8");
    // The existing regex also derives a non-zero 0x60 from the geometry size 80x60, and this round keeps this
    // candidate explicitly to limit the fix to the zero sentinel; it must still pass the original xprop and BadWindow
    // boundary checks, and a regex candidate cannot be mistaken for a confirmed real window.
    assert.deepEqual(x11WindowIds(tree), ["0x21f", "0x21f", "0x200001", "0x60"]);
    assert.deepEqual(x11WindowIds("0x0000 0x000000f 0X0 0XAb"), ["0x000000f", "0XAb"]);
});
