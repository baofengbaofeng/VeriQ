import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { stepFiles } from "../src/step-files.js";

const path = "step-files/47112a09-6ee7-4f52-87ce-d65563f7bfe1";
const bytes = Buffer.alloc(384 * 1024 + 1, 23);
const version = {
    versionId: "0eb8a1c2-c553-4fe1-a95c-99ce2654aac7",
    name: "replacement.txt",
    mediaType: "text/plain",
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
};
it("reads the actual pinned version once, in order, even when the case uses the original reference twice", async () => {
    const parts: number[] = [];
    const files = stepFiles({ [path]: version }, async (id, parameters, _signal, part) => {
        expect(id).toBe(version.versionId);
        expect(parameters).toEqual({});
        parts.push(part);
        return { part, dataBase64: bytes.subarray(part * 384 * 1024, (part + 1) * 384 * 1024).toString("base64") };
    });
    const [first, second] = await files([path, path]);
    expect(parts).toEqual([0, 1]);
    expect(first?.name).toBe(version.name);
    expect(first?.buffer.equals(bytes)).toBe(true);
    expect(first?.buffer).toBe(second?.buffer);
});
it("rejects unknown references, wrong parts, partial bytes, changed content and cancellation", async () => {
    const manifest = { [path]: { ...version, sizeBytes: 1 } };
    const files = stepFiles(manifest, async () => ({ part: 0, dataBase64: "YQ==" }));
    await expect(files(["/tmp/unknown"])).rejects.toThrow("STEP_FILE_UNAVAILABLE");
    await expect(files([path])).rejects.toThrow("STEP_FILE_DIGEST_MISMATCH");
    await expect(files([path], AbortSignal.abort())).rejects.toThrow();
    await expect(stepFiles(manifest, async () => ({ part: 1, dataBase64: "YQ==" }))([path])).rejects.toThrow(
        "STEP_FILE_UNAVAILABLE",
    );
    await expect(stepFiles(manifest, async () => ({ part: 0, dataBase64: "" }))([path])).rejects.toThrow(
        "INVALID_STEP_FILE_PART",
    );
});
