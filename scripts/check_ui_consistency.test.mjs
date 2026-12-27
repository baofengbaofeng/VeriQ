import assert from "node:assert/strict";
import test from "node:test";
import { checkSurface } from "./check_ui_consistency.mjs";

const rules = (source, file = "view.tsx") => checkSurface(file, source).map((issue) => issue.rule);

test("flags compound UI bypasses, unlabeled clickable containers and native tooltip attributes", () => {
    assert.deepEqual(
        rules(
            '<><table/><dialog/><button title="retry">Retry</button><div onClick={open}/><span ' +
                'className="vq-state"/></>',
        ),
        ["native-table", "native-dialog", "native-tooltip", "native-action", "clickable-container", "shared-class"],
    );
    assert.deepEqual(
        rules(
            '<><Table/><Button title="retry"/><iframe title="Preview"/><button type="submit" ' +
                'hidden/><button role="option">A</button></>',
        ),
        [],
    );
});

test("local CSS should reuse tokens and specify transitions", () => {
    assert.deepEqual(
        rules("/* font-size: 15px */ .a {font-size: var(--vq-text-size);transition: color 1s;}", "view.css"),
        [],
    );
    assert.deepEqual(rules(".a { font-size:14px; transition: all .2s; }", "view.css"), [
        "local-type-size",
        "all-transition",
    ]);
    assert.deepEqual(rules(".a { --vq-text-size: 1rem; }", "view.css"), ["token-override"]);
    assert.deepEqual(rules('<button className={"vq-btn vq-btn-primary"}/>'), ["shared-class"]);
    assert.deepEqual(rules("const text = '<button>not an element</button>'"), []);
});
