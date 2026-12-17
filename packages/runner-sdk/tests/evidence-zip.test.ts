/**
 * Generate the fixtures independently of the reader. Damage a single field at a time so that a failure
 * identifies which archive invariant was lost, without relying on parser-specific diagnostic text.
 */
import { zipSync } from "fflate";
import { expect, test } from "vitest";
import { inspectEvidenceZip } from "../../../tests/support/evidence-zip.mts";

const payload = Buffer.from("synthetic marker");
const single = () => Buffer.from(zipSync({ "member.txt": payload }, { level: 0 }));

test("a stored member with a corrupt checksum fails before inspection", async () => {
    const archive = single();
    archive.writeUInt8(0, archive.indexOf(payload));
    let visits = 0;
    await expect(inspectEvidenceZip(archive, () => visits++)).rejects.toThrow("INVALID_EVIDENCE_ZIP");
    expect(visits).toBe(0);
});

test("truncated archives and mismatched local names fail without revealing their contents", async () => {
    const archive = single();
    await expect(inspectEvidenceZip(archive.subarray(0, -1), () => {})).rejects.toThrow("INVALID_EVIDENCE_ZIP");
    archive.write("hidden.txt", archive.indexOf("member.txt"));
    await expect(inspectEvidenceZip(archive, () => {})).rejects.toThrow("INVALID_EVIDENCE_ZIP");
});

test("a false size cannot truncate the scan of a deflated member", async () => {
    const archive = Buffer.from(zipSync({ "member.txt": payload }));
    // Central directory uncompressed length starts 24 bytes past the signature.
    archive.writeUInt32LE(1, archive.lastIndexOf("PK\x01\x02") + 24);
    await expect(inspectEvidenceZip(archive, () => {})).rejects.toThrow("INVALID_EVIDENCE_ZIP");
});

test("duplicate filenames do not hide earlier entries", async () => {
    const archive = Buffer.from(zipSync({ a: payload, b: new Uint8Array() }));
    // Rename both the local and central record of the second member.
    for (const [signature, offset] of [
        ["PK\x03\x04", 30],
        ["PK\x01\x02", 46],
    ] as const) {
        archive.write("a", archive.lastIndexOf(signature) + offset);
    }
    const matches: boolean[] = [];
    await inspectEvidenceZip(archive, (_, content) => matches.push(content.includes(payload)));
    expect(matches).toEqual([true, false]);
});

test("input, member count and expanded size bounds reject oversized ZIPs", async () => {
    // Prepend padding and adjust the recorded offsets to keep a valid, small stored member inside a large archive.
    const small = single();
    const oversized = Buffer.alloc(32 * 1024 * 1024 + 1);
    const offset = oversized.length - small.length;
    small.copy(oversized, offset);
    const directory = oversized.lastIndexOf("PK\x01\x02");
    oversized.writeUInt32LE(directory, oversized.lastIndexOf("PK\x05\x06") + 16);
    oversized.writeUInt32LE(offset, directory + 42);
    const excessiveCount = Object.fromEntries(Array.from({ length: 4097 }, (_, i) => [i, new Uint8Array()]));
    for (const archive of [
        oversized,
        Buffer.from(zipSync(excessiveCount)),
        Buffer.from(zipSync({ large: new Uint8Array(16 * 1024 * 1024 + 1) })),
    ]) {
        await expect(inspectEvidenceZip(archive, () => {})).rejects.toThrow("INVALID_EVIDENCE_ZIP");
    }
});

test("the 64 MiB total includes every entry and stops before the first byte over budget", async () => {
    // Each individual member fits. Only the cumulative bound rejects the extra byte in the last member.
    const part = new Uint8Array(16 * 1024 * 1024);
    const archive = Buffer.from(zipSync({ a: part, b: part, c: part, d: part, e: new Uint8Array(1) }, { level: 1 }));
    let visits = 0;
    await expect(inspectEvidenceZip(archive, () => visits++)).rejects.toThrow("INVALID_EVIDENCE_ZIP");
    expect(visits).toBe(4);
});
