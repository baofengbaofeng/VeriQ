import { createHash, verify } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readBoundedRegularFile } from "@veriq/runtime/desktop-installation";
import { agentEnvironment } from "../installation/agent-environment";
import type { DesktopRelease } from "@veriq/runtime/desktop-installation";

/**
 * A manual update package places the exact installer digest, target, compatible old versions, and data format in the
 * publisher's Ed25519-signed payload, and rollback must likewise declare an explicit source version; the installer path
 * permits only a single file name in the same directory, and the page cannot provide an arbitrary executable path. The
 * signature trust root comes from the current installation package resources, and when unconfigured updates are
 * refused rather than bootstrapping a public key from the network. profileFormat must stay at a supported data format,
 * and no data downgrade without a migration design is performed.
 * compatibleEngineVersions explicitly preserves the engine compatibility needed by current history, and old packages
 * must still be separately checked for executability after installation.
 * Native signatures and publisher manifest signatures are verified separately, and on Linux the publisher signature
 * covers the entire deb bytes.
 */
export interface DesktopUpdate {
    schemaVersion: 1;
    appId: "io.github.baofengbaofeng.veriq";
    platform: DesktopRelease["platform"];
    arch: DesktopRelease["arch"];
    version: string;
    direction: "upgrade" | "rollback";
    fromVersions: string[];
    compatibleEngineVersions: string[];
    runtimeEngineVersion: string;
    profileFormat: 2;
    installer: { name: string; sha256: string; sizeBytes: number; nativeSigner: string };
}

/**
 * The raw base64 payload participates directly in standard Ed25519 verification without ambiguous re-serialization,
 * and business fields are interpreted only after verification succeeds; unknown fields and invalid encodings are
 * always rejected, and a valid signature cannot expand to other applications, architectures, or arbitrary file
 * extensions. fromVersions is an explicit migration and rollback authorization, and compatibility cannot be
 * inferred from version string magnitude alone. Reinstalling the current version is rejected, avoiding treating one
 * successful check as an infinitely replayable upgrade operation. All lists and sizes have fixed budgets, and a
 * signer configuration error
 * cannot make local consumption unbounded.
 */
export function verifyUpdateEnvelope(bytes: Uint8Array, release: DesktopRelease): DesktopUpdate {
    if (!release.updatePublicKeyPem) throw new Error("DESKTOP_UPDATE_KEY_UNCONFIGURED");
    if (bytes.length > 128 * 1024) throw new Error("DESKTOP_UPDATE_MANIFEST_LIMIT");
    const envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (
        !envelope ||
        Object.keys(envelope).sort().join(",") !== "payload,signature" ||
        typeof envelope.payload !== "string" ||
        typeof envelope.signature !== "string" ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(envelope.payload) ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(envelope.signature)
    )
        throw new Error("DESKTOP_UPDATE_MANIFEST_INVALID");
    /**
     * base64 must be standard reversible encoding and the signature exactly Ed25519's sixty-four bytes, preventing a
     * lenient decoder from tolerating multiple envelope spellings that differ between review and the material actually
     * verified; verification uses the raw payload bytes without field sorting or JSON normalization. The public key is
     * not received from the envelope, and the publisher configuration of the current installation is the only trust
     * root. Signature failure occurs before parsing installer fields and does not access any pending installation
     * path. JSON UTF8 decoding is fatal, so invalid encoding is not silently replaced with other text. All errors keep
     * a limited classification, and signed payloads and keys never enter diagnostic logs.
     */
    const payload = Buffer.from(envelope.payload, "base64"),
        signature = Buffer.from(envelope.signature, "base64");
    if (
        payload.toString("base64") !== envelope.payload ||
        signature.toString("base64") !== envelope.signature ||
        signature.length !== 64 ||
        !verify(null, payload, release.updatePublicKeyPem, signature)
    )
        throw new Error("DESKTOP_UPDATE_SIGNATURE_INVALID");
    const update = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)) as DesktopUpdate;
    const keys = [
        "schemaVersion",
        "appId",
        "platform",
        "arch",
        "version",
        "direction",
        "fromVersions",
        "compatibleEngineVersions",
        "runtimeEngineVersion",
        "profileFormat",
        "installer",
    ];
    const validVersions = (values: unknown): values is string[] =>
        Array.isArray(values) &&
        values.length > 0 &&
        values.length <= 100 &&
        values.every((value) => typeof value === "string" && /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(value));
    /**
     * The installation carrier fixes the extension by the current native target, and the complete file name must be a
     * portable single component in the same directory; source versions, data format, and the current engine together
     * form the compatibility threshold, and the rollback direction does not cancel these conditions or allow arbitrary
     * database downgrade. This first-version entry updates only the desktop shell and keeps the same execution engine.
     * The publisher must explicitly list the current source version rather than letting the client guess compatibility
     * by comparing version magnitude. The installer size is limited to four GiB, preventing an unrelated large file
     * from being mistakenly used as local installation material. nativeSigner's limited character set allows a
     * certificate subject or fingerprint but forbids command control characters.
     * The installation manifest permits upgrade and rollback, while replaying the current version is still explicitly
     * rejected.
     */
    const extension = release.platform === "darwin" ? ".pkg" : release.platform === "win32" ? ".exe" : ".deb";
    if (
        !update ||
        Object.keys(update).length !== keys.length ||
        keys.some((key) => !Object.hasOwn(update, key)) ||
        update.schemaVersion !== 1 ||
        update.appId !== release.appId ||
        update.platform !== release.platform ||
        update.arch !== release.arch ||
        !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(update.version ?? "") ||
        update.version === release.productVersion ||
        !["upgrade", "rollback"].includes(update.direction) ||
        !validVersions(update.fromVersions) ||
        !update.fromVersions.includes(release.productVersion) ||
        !validVersions(update.compatibleEngineVersions) ||
        !update.compatibleEngineVersions.includes(release.trustedRuntime.engineVersion) ||
        update.runtimeEngineVersion !== release.trustedRuntime.engineVersion ||
        update.profileFormat !== release.profileFormat ||
        !update.installer ||
        Object.keys(update.installer).sort().join(",") !== "name,nativeSigner,sha256,sizeBytes" ||
        typeof update.installer.name !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/.test(update.installer.name) ||
        !update.installer.name.endsWith(extension) ||
        !/^[0-9a-f]{64}$/.test(update.installer.sha256 ?? "") ||
        !Number.isSafeInteger(update.installer.sizeBytes) ||
        update.installer.sizeBytes < 1 ||
        update.installer.sizeBytes > 4 * 1024 * 1024 * 1024 ||
        typeof update.installer.nativeSigner !== "string" ||
        !/^[A-Za-z0-9 ():.@_-]{1,240}$/.test(update.installer.nativeSigner)
    )
        throw new Error("DESKTOP_UPDATE_MANIFEST_INVALID");
    return update;
}

/**
 * The installer is handed to the system to open only after being copied into this run's private staging directory and
 * having its full-file digest recomputed, so links, hard links, or concurrent rewrites in the original download
 * directory cannot become executable authorization; failure cleans up only this staging and does not delete user
 * downloads or old-version installers. Mac uses pkgutil
 * to check the package signature and match the exact installer certificate identity in the manifest. Windows uses
 * system Authenticode to verify the valid status and certificate thumbprint, and PowerShell arguments
 * contain only host-generated paths. Linux's Ed25519 manifest signature already authenticates the entire deb
 * bytes and does not pretend Authenticode exists. These tools run only when the user actually starts installation;
 * this source delivery does not run signing or system trust operations.
 */
export async function stageDesktopUpdate(
    manifestPath: string,
    profile: string,
    release: DesktopRelease,
): Promise<{ update: DesktopUpdate; installer: string; cleanup: () => Promise<void> }> {
    const manifest = resolve(manifestPath);
    if ((await realpath(manifest)) !== manifest) throw new Error("DESKTOP_UPDATE_PATH_INVALID");
    const info = await lstat(manifest);
    if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024)
        throw new Error("DESKTOP_UPDATE_MANIFEST_INVALID");
    const update = verifyUpdateEnvelope(await readBoundedRegularFile(manifest, 128 * 1024), release);
    /**
     * The raw installer file is located only in the same directory as the signature manifest, verified as a real
     * regular file with a single hard link, and then copied; afterward all system tools and the manual installation
     * entry touch only the private copy, and changes to the download directory during copying must be detected by the
     * copy digest. Source permissions are not changed, user downloads are not deleted, and unverified archives are not
     * expanded. The random update directory inherits the trusted profile's private boundary, guaranteed by existing
     * ACLs on Windows. Each cleanup touches only its own random directory, and a failure cannot incidentally retire
     * recovery material for other versions. The returned cleanup capability is held only by main and is not given to
     * the renderer over IPC.
     */
    const source = join(dirname(manifest), update.installer.name);
    const sourceInfo = await lstat(source);
    if (
        !sourceInfo.isFile() ||
        sourceInfo.isSymbolicLink() ||
        sourceInfo.nlink !== 1 ||
        sourceInfo.size !== update.installer.sizeBytes
    )
        throw new Error("DESKTOP_UPDATE_INSTALLER_INVALID");
    const temporary = join(profile, `update-${randomUUID()}`);
    await mkdir(temporary, { mode: 0o700 });
    const installer = join(temporary, basename(source));
    const cleanup = () => rm(temporary, { recursive: true, force: true });
    try {
        /**
         * Copying also applies the signed size budget to actual stream bytes, so a source file that grows after lstat
         * cannot write without limit to the disk holding the profile; output permits only this run's exclusive new
         * file, and the final digest is still recomputed after closing the copy stream, so stream completion cannot
         * substitute for an integrity conclusion.
         */
        let copied = 0;
        // The source descriptor is opened with O_NOFOLLOW, preventing the path from being replaced by a link after
        // lstat and causing an unauthorized read, consistent with bounded file reading.
        const sourceHandle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            await pipeline(
                sourceHandle.createReadStream({ autoClose: false }),
                new Transform({
                    transform(chunk: Buffer, _encoding, callback) {
                        copied += chunk.length;
                        callback(
                            copied > update.installer.sizeBytes ? new Error("DESKTOP_UPDATE_INSTALLER_LIMIT") : null,
                            chunk,
                        );
                    },
                }),
                createWriteStream(installer, { flags: "wx", mode: 0o600 }),
            );
        } finally {
            await sourceHandle.close();
        }
        const hash = createHash("sha256");
        for await (const bytes of createReadStream(installer)) hash.update(bytes);
        if (
            (await lstat(installer)).size !== update.installer.sizeBytes ||
            hash.digest("hex") !== update.installer.sha256
        )
            throw new Error("DESKTOP_UPDATE_INSTALLER_HASH_MISMATCH");
        /**
         * Native signing tools run from fixed system locations with a limited session environment, and Node/DYLD/
         * PowerShell module injection environments are not passed through from the desktop process; a tool timeout or
         * unexpected output is still rejected, never degraded to checking only the file digest.
         * pkgutil must report both system trust and the Installer certificate identity named by the manifest.
         * Authenticode must report Valid and match the certificate thumbprint in the publisher manifest.
         * Linux does not fabricate a native signature conclusion; the standard Ed25519 signature already covers the
         * entire deb digest.
         * The native program performs only read-only signature checks; nothing is installed, no certificate is fetched,
         * and the trust store is not modified.
         * User confirmation and Agent stop checks occur in a later main stage and are not replaced by this static
         * check.
         */
        if (release.platform === "darwin") {
            const result = await promisify(execFile)("/usr/sbin/pkgutil", ["--check-signature", installer], {
                timeout: 30000,
                maxBuffer: 65536,
                env: { ...agentEnvironment(""), LANG: "C", LC_ALL: "C" },
            });
            if (
                !result.stdout.includes("Status: signed by a certificate trusted by") ||
                !result.stdout.includes(update.installer.nativeSigner)
            )
                throw new Error("DESKTOP_UPDATE_NATIVE_SIGNATURE_INVALID");
        } else if (release.platform === "win32") {
            const command =
                "$s=Get-AuthenticodeSignature -LiteralPath $env:VERIQ_UPDATE_INSTALLER; @{status=$s.Status.ToString(" +
                ");thumbprint=$s.SignerCertificate.Thumbprint}|ConvertTo-Json -Compress";
            const result = await promisify(execFile)(
                join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
                ["-NoProfile", "-NonInteractive", "-Command", command],
                {
                    timeout: 30000,
                    maxBuffer: 65536,
                    env: { ...agentEnvironment(""), VERIQ_UPDATE_INSTALLER: installer },
                },
            );
            const signature = JSON.parse(result.stdout);
            if (signature.status !== "Valid" || signature.thumbprint !== update.installer.nativeSigner)
                throw new Error("DESKTOP_UPDATE_NATIVE_SIGNATURE_INVALID");
        }
        return { update, installer, cleanup };
    } catch (error) {
        await cleanup();
        throw error;
    }
}
