import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { registerHooks } from "node:module";
const styles = registerHooks({
    load(url, context, next) {
        if (url.endsWith(".css")) return { shortCircuit: true, format: "module", source: "" };
        return next(url, context);
    },
});
const { Button: SharedButton, ButtonBase } = await import("@veriq/ui");
const { Button, IconButton } = await import("../../../src/components/Button");
styles.deregister();

test("shared and Web button variants preserve form semantics and omit native titles", () => {
    for (const component of [ButtonBase, SharedButton, Button]) {
        const ordinary = renderToStaticMarkup(
            createElement(component, { disabled: true, title: "Fallback", tooltip: "Hint" }, "Cancel"),
        );
        assert.match(ordinary, /type="button"/);
        assert.match(ordinary, /disabled=""/);
        assert.doesNotMatch(ordinary, /title=/);
        assert.match(renderToStaticMarkup(createElement(component, { type: "submit" }, "Save")), /type="submit"/);
    }
    assert.doesNotMatch(renderToStaticMarkup(createElement(ButtonBase)), /class=/);
    assert.match(renderToStaticMarkup(createElement(Button, { tone: "ghost" })), /vq-btn-ghost/);
    assert.match(renderToStaticMarkup(createElement(IconButton, { "aria-label": "Remove" })), /vq-icon-button/);
});
