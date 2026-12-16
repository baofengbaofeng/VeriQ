import assert from "node:assert/strict";
import test from "node:test";
import { sameDocument } from "../../../src/features/resources/same-document";

test("saved JSON key ordering is irrelevant but step order and property presence matter", () => {
    const saved = { steps: [{ id: "first", value: null }, { id: "second" }], enabled: false };
    assert.ok(sameDocument(saved, { enabled: false, steps: [{ value: null, id: "first" }, { id: "second" }] }));
    assert.ok(!sameDocument(saved, { ...saved, steps: saved.steps.toReversed() }));
    assert.ok(!sameDocument(saved, { ...saved, steps: [{ id: "first" }, { id: "second" }] }));
    assert.ok(!sameDocument(saved, { ...saved, enabled: 0 }));
    assert.ok(!sameDocument([], {}));
});
