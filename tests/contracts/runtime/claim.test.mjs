import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { claimSchema } from "../../../packages/contracts/src/generated/control-v1.ts";

const require = createRequire(new URL("../../../packages/compiler/package.json", import.meta.url));
const Ajv = require("ajv/dist/2020");
const schema = JSON.parse(readFileSync("contracts/schemas/runtime/v1/claim.schema.json"));
const example = JSON.parse(readFileSync("contracts/fixtures/v1/claim.json"));
const ajv = new Ajv({ strict: true });
require("ajv-formats")(ajv);
const validate = ajv.compile(claimSchema);
test("the published schema rejects coercion, future fields and incomplete snapshots", () => {
    assert.deepEqual(claimSchema, schema);
    assert(validate(example));
    assert(validate({ ...example, capabilities: { ...example.capabilities, editorProtocol: 2 } }));
    for (const editorProtocol of [1, 3, null, "2", true])
        assert(!validate({ ...example, capabilities: { ...example.capabilities, editorProtocol } }));
    for (const patch of [
        { requestId: "not an id" },
        { sessionEpoch: 42 },
        { availableSlots: 0 },
        { availableSlots: "1" },
        { availableSlots: 9 },
        { capabilities: { ...example.capabilities, force: true } },
        { capabilities: { headless: true } },
        { admin: true },
    ])
        assert(!validate({ ...example, ...patch }));
});
