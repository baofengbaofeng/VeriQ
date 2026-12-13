import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { doctor } from "../src/diagnostics/doctor.ts";

/**
 * The version matrix serves both release builds and real self-checks; tests replace only the read-only process
 * version facts to cover boundaries that the current host cannot install. The browser path never exists and the
 * request is already cancelled, so a Node pass must not falsely report overall executable capability or browser
 * readiness.
 */
test("doctor accepts stable Node24 and keeps browser readiness independent", async () => {
    const cases = JSON.parse(await readFile(new URL("./fixtures/node24-versions.json", import.meta.url), "utf8")) as {
        version: string;
        supported: boolean;
    }[];
    const original = requirePresent(Object.getOwnPropertyDescriptor(process.versions, "node"));
    try {
        for (const { version, supported } of [...cases, { version: "24.20.0\n", supported: false }]) {
            Object.defineProperty(process.versions, "node", { ...original, value: version });
            const result = await doctor({
                executablePath: "/absent/veriq-browser",
                signal: AbortSignal.abort(),
            });
            const node = requirePresent(result.checks.find((item) => item.name === "Node"));
            assert.equal(node.ok, supported, JSON.stringify(version));
            assert.equal(node.detail, version);
            assert.equal(result.ok, false);
            assert.equal(result.capabilities, undefined);
            assert.equal(result.checks.find((item) => item.name === "browser launch")?.ok, false);
        }
    } finally {
        Object.defineProperty(process.versions, "node", original);
    }
});

/**
 * Electron's embedded Node cannot be treated as an executor even when it falls within the same stable major
 * version; the test checks this process-fact boundary through the real self-check entry point. All descriptors
 * are restored to avoid affecting later checks in the same file, while diagnostics still retain the actual Node
 * version for troubleshooting.
 */
test("doctor refuses the Electron UI runtime as an independent executor", async () => {
    const original = Object.getOwnPropertyDescriptor(process.versions, "electron");
    try {
        Object.defineProperty(process.versions, "electron", {
            configurable: true,
            value: "45.3.1",
        });
        const result = await doctor({
            executablePath: "/absent/veriq-browser",
            signal: AbortSignal.abort(),
        });
        assert.equal(result.checks.find((item) => item.name === "Node")?.ok, false);
        assert.equal(result.checks.find((item) => item.name === "Node")?.detail, process.versions.node);
    } finally {
        if (original) Object.defineProperty(process.versions, "electron", original);
        else Reflect.deleteProperty(process.versions, "electron");
    }
});
