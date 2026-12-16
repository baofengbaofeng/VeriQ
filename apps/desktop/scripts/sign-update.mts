import { requirePresent } from "@veriq/contracts/required";
import { createPrivateKey, sign } from "node:crypto";
import { lstat, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parseDesktopRelease, readBoundedRegularFile } from "@veriq/runtime/desktop-installation";
import { verifyUpdateEnvelope } from "../src/main/update.ts";

/**
 * The publisher must explicitly provide the Ed25519 private key they already hold and an audited update payload; this
 * command only produces the standard signed envelope and does not request keys, certificates, or publishing
 * permissions. The payload must pass the current release public key and all target compatibility constraints, so it
 * cannot sign an update policy the GUI itself would not accept. The private key is read from a separate absolute
 * path, and no key content is echoed through argv, logs, or generated artifacts. A POSIX private key must belong to
 * the current user and deny group and other access; links and multiple hard links are all rejected. Windows private
 * key access relies on the native publishing-account ACL, and that environment review must still be completed
 * independently before formal key operations. Output permits only new files, so re-signing or revision must choose
 * another path and existing release material is never implicitly overwritten. This command does not perform native
 * code signing; the installer's Authenticode/pkg signing is completed independently by existing platform tools.
 */
async function main(): Promise<void> {
    const flags = new Map<string, string>();
    const names = ["--release", "--payload", "--key-file", "--output"];
    for (let index = 2; index < process.argv.length; index += 2) {
        const key = requirePresent(process.argv[index]),
            value = process.argv[index + 1];
        if (!names.includes(key) || flags.has(key) || !value || !isAbsolute(value))
            throw new Error("DESKTOP_UPDATE_SIGN_ARGUMENT_INVALID");
        flags.set(key, value);
    }
    if (flags.size !== names.length) throw new Error("DESKTOP_UPDATE_SIGN_ARGUMENT_MISSING");
    async function input(path: string, limit: number): Promise<Buffer> {
        return readBoundedRegularFile(path, limit);
    }
    const release = parseDesktopRelease(
        JSON.parse((await input(requirePresent(flags.get("--release")), 1024 * 1024)).toString("utf8")),
    );
    const keyPath = requirePresent(flags.get("--key-file"));
    const keyInfo = await lstat(keyPath);
    if (
        process.platform !== "win32" &&
        (keyInfo.uid !== requirePresent(process.getuid)() || (keyInfo.mode & 0o077) !== 0)
    )
        throw new Error("DESKTOP_UPDATE_SIGN_KEY_NOT_PRIVATE");
    const key = createPrivateKey(await input(keyPath, 16384));
    if (key.asymmetricKeyType !== "ed25519") throw new Error("DESKTOP_UPDATE_SIGN_KEY_INVALID");
    const payload = await input(requirePresent(flags.get("--payload")), 65536);
    const envelope = Buffer.from(
        JSON.stringify({
            payload: payload.toString("base64"),
            signature: sign(null, payload, key).toString("base64"),
        }) + "\n",
    );
    verifyUpdateEnvelope(envelope, release);
    await writeFile(requirePresent(flags.get("--output")), envelope, { flag: "wx", mode: 0o644 });
    process.stdout.write("VeriQ update manifest signed; native acceptance and publication remain separate gates.\n");
}
main().catch((error: unknown) => {
    process.stderr.write(
        `VeriQ update manifest signing failed: ${
            error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : "DESKTOP_UPDATE_SIGN_FAILED"
        }\n`,
    );
    process.exitCode = 1;
});
