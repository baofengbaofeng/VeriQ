import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { bundledAssetPath } from "../src/main/windows/asset-path.ts";

/**
 * Verify the same static protocol entry with two real standard-library path rules, where both Windows backslashes
 * and POSIX slashes should accept an ordinary page inside the root; a parent traversal, the root itself and a
 * similar-prefix directory must be rejected, so the home page is not fixed by changing separators while opening
 * out-of-bounds reads.
 */
test("bundled assets use Windows and POSIX containment semantics", () => {
    for (const [paths, root] of [
        [path.posix, "/opt/VeriQ/out/renderer"],
        [path.win32, "C:\\VeriQ\\out\\renderer"],
    ] as const) {
        assert.equal(bundledAssetPath(root, "/index.html", paths), paths.join(root, "index.html"));
        assert.equal(
            bundledAssetPath(root, "/assets/editor.worker.js", paths),
            paths.join(root, "assets/editor.worker.js"),
        );
        for (const name of ["/", "/../private.json", "/../renderer-private/key", "/assets/../../private.json"])
            assert.equal(bundledAssetPath(root, name, paths), undefined, name);
    }
    assert.equal(bundledAssetPath("C:\\VeriQ\\out\\renderer", "/..\\private.json", path.win32), undefined);
});
