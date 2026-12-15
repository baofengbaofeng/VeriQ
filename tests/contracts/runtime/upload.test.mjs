import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { uploadSchema, uploadCursorSchema } from "../../../packages/contracts/src/generated/control-v1.ts";

const require = createRequire(new URL("../../../packages/compiler/package.json", import.meta.url));
const Ajv = require("ajv/dist/2020");
const ajv = new Ajv({ strict: true });
const hash = "a".repeat(64);
const limit = 128 * 1024 * 1024;
test("only closed SHA-256 declarations and bounded acknowledged chunk lists are on the wire", () => {
    assert.deepEqual(uploadSchema, JSON.parse(readFileSync("contracts/schemas/runtime/v1/upload.schema.json")));
    assert.deepEqual(
        uploadCursorSchema,
        JSON.parse(readFileSync("contracts/schemas/runtime/v1/upload-cursor.schema.json")),
    );
    const declare = ajv.compile(uploadSchema);
    const cursor = ajv.compile(uploadCursorSchema);
    const file = { sha256: hash, size: limit };
    const position = { size: limit, offset: 0, chunks: [], complete: false, chunkSize: 1024 * 1024 };
    assert.ok(declare(file));
    assert.ok(cursor(position));
    for (const bad of [
        { sha256: hash.toUpperCase() },
        { size: "10" },
        { size: limit + 1 },
        { size: 0 },
        { path: "not permitted" },
    ]) {
        assert.ok(!declare({ ...file, ...bad }));
    }
    for (const bad of [
        { chunks: [null] },
        { chunks: Array(129).fill(hash) },
        { chunkSize: 1024 },
        { complete: 1 },
        { offset: -1 },
        { leaseToken: "private" },
    ]) {
        assert.ok(!cursor({ ...position, ...bad }));
    }
});
test("status, chunk and sealing operations carry identical device and lease requirements", () => {
    const { paths } = JSON.parse(readFileSync("contracts/openapi/v1/openapi.yaml"));
    assert.equal(paths["/api/v1/runtime/attempts/{id}/artifacts/{hash}"], undefined);
    const transfer = paths["/api/v1/uploads/{id}/{hash}"];
    for (const verb of ["get", "put", "post"]) {
        const op = transfer[verb];
        assert.deepEqual(op.security, [{ device: [] }]);
        for (const name of [
            "x-veriq-instance",
            "x-fencing-token",
            "x-lease-token",
            ...(verb === "put" ? ["x-upload-offset", "x-chunk-sha256"] : []),
        ]) {
            assert.ok(op.parameters.some((p) => p.in === "header" && p.name === name && p.required));
        }
        assert.equal(
            op.responses[200].content["application/json"].schema.$ref,
            "../../schemas/runtime/v1/upload-cursor.schema.json",
        );
    }
});

test("offline transfers require the device session without online execution lease headers", () => {
    const { paths } = JSON.parse(readFileSync("contracts/openapi/v1/openapi.yaml"));
    const transfer = paths["/api/v1/uploads/offline/{id}/{hash}"];
    for (const method of ["get", "put", "post"]) {
        const op = transfer[method];
        assert.deepEqual(op.security, [{ device: [] }]);
        assert.deepEqual(
            op.parameters.filter((p) => p.in === "header" && p.required).map((p) => p.name),
            ["x-veriq-instance", ...(method === "put" ? ["x-upload-offset", "x-chunk-sha256"] : [])],
        );
        assert.equal(
            op.responses[200].content["application/json"].schema.$ref,
            "../../schemas/runtime/v1/upload-cursor.schema.json",
        );
    }
});
