import assert from "node:assert/strict";
import test from "node:test";
import { authorizeSender } from "../src/main/ipc/scope.ts";

/**
 * A trusted source is the current window's top-level frame plus a local fixed document; comparing only the app
 * protocol or window id is not enough to prevent a subframe from invoking on its behalf; these behavioral
 * assertions do not depend on whether the Electron binary is installed.
 */
test("the owned main frame can invoke its bundled local entry", () => {
    const frame = {};
    assert.doesNotThrow(() => authorizeSender({ id: 1, frame, url: "veriq://app/index.html" }, { id: 1, frame }));
});

test("foreign frame, window and navigation cannot acquire the bridge", () => {
    const frame = {};
    for (const actual of [
        { id: 2, frame, url: "veriq://app/index.html" },
        { id: 1, frame: {}, url: "veriq://app/index.html" },
        { id: 1, frame, url: "https://app/index.html" },
        { id: 1, frame, url: "veriq://other/index.html" },
        { id: 1, frame, url: "veriq://app/../secret" },
    ])
        assert.throws(() => authorizeSender(actual, { id: 1, frame }), /IPC_SENDER_DENIED/);
});
