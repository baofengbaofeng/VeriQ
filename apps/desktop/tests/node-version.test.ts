import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

/**
 * The background entry performs an independent Node check before any private profile access, and injecting version
 * facts through a real child process distinguishes the compatibility threshold from the subsequent missing-profile
 * argument failure; these synthetic versions do not mean another Node is installed or that this version passed
 * end-to-end acceptance, and Electron with the same version must also stop at the compatibility check.
 */
test("agent entry accepts stable Node24 and rejects Electron before profile access", () => {
    for (const [node, electron, expected] of [
        ["24.20.0", undefined, "AGENT_PROFILE_REQUIRED"],
        ["23.99.0", undefined, "INDEPENDENT_NODE24_REQUIRED"],
        ["25.0.0", undefined, "INDEPENDENT_NODE24_REQUIRED"],
        ["24.20.0-rc.1", undefined, "INDEPENDENT_NODE24_REQUIRED"],
        ["24.22.1", "45.3.1", "INDEPENDENT_NODE24_REQUIRED"],
    ] as const) {
        const script = `
Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(node)} });
${electron ? `Object.defineProperty(process.versions, "electron", { value: ${JSON.stringify(electron)} });` : ""}
await import(${JSON.stringify(import.meta.resolve("@veriq/runtime/entries/agent"))});
`;
        const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
            encoding: "utf8",
            timeout: 10000,
        });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, new RegExp(expected));
    }
});
