import assert from "node:assert/strict";
import { test } from "node:test";
import { byModule } from "../../scripts/comment_modules.mjs";

test("module totals weight physical line counts and keep separate crates apart", () => {
    const report = {
        coverageComplete: true,
        files: [
            { path: "crates/server/control/src/lib.rs", commentLines: 4, codeLines: 2 },
            { path: "crates/server/control/src/runtime.rs", commentLines: 0, codeLines: 4 },
            { path: "crates/server/delivery/src/lib.rs", commentLines: 3, codeLines: 1 },
        ],
    };
    assert.deepEqual(byModule(report), [
        { module: "crates/server/control", files: 2, comments: 4, code: 6, ratio: 0.4 },
        { module: "crates/server/delivery", files: 1, comments: 3, code: 1, ratio: 0.75 },
    ]);
    assert.ok(byModule({ ...report, coverageComplete: false }).every((item) => item.ratio === null));
});

test("root scripts, desktop host and renderer have stable distinct owners", () => {
    const files = ["build.sh", "apps/desktop/src-tauri/src/main.rs", "apps/desktop/src/shared/bridge.ts"];
    const modules = byModule({
        coverageComplete: true,
        files: files.map((path) => ({ path, commentLines: 0, codeLines: 1 })),
    });
    assert.deepEqual(modules.map((row) => row.module), ["(root)", "apps/desktop/src", "apps/desktop/src-tauri"]);
});
