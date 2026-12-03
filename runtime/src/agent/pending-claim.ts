// A pending request is published under the profile's exclusive lock; the first network claim may start only after the
// platform confirms the local submission, and a restart continues with the original request identifier.
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateSchema, type PlatformComponents } from "@veriq/contracts";
import { WindowsAttemptJournal } from "../execution/windows-journal.ts";
import { privateDirectory, readBoundedFile, removePrivate } from "../host/private-files.ts";

type ClaimRequest = PlatformComponents["schemas"]["ClaimRequest"];
const pendingName = "claim-request.json";

async function syncPath(path: string) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

async function publish(directory: string, name: string, value: string) {
    const temporary = `.${randomUUID()}.tmp`;
    if (process.platform === "darwin") {
        const { darwinNative } = await import("../native/darwin.ts");
        const parent = darwinNative().openPrivateDirectory(directory, false);
        try {
            parent.replace(name, temporary, Buffer.from(value), 65536);
        } finally {
            parent.close();
        }
    } else {
        const staged = join(directory, temporary);
        await writeFile(staged, value, { flag: "wx", mode: 0o600, flush: true });
        await rename(staged, join(directory, name));
        await syncPath(directory);
    }
}

async function readFileRequest(root: string): Promise<ClaimRequest | undefined> {
    let bytes: Buffer;
    try {
        bytes = await readBoundedFile(join(root, pendingName), 65536, process.platform !== "linux");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    let request: unknown;
    try {
        request = JSON.parse(bytes.toString("utf8"));
    } catch {
        throw new Error("CLAIM_REQUEST_RECOVERY_REQUIRED");
    }
    if (validateSchema("ClaimRequest", request).length) throw new Error("CLAIM_REQUEST_RECOVERY_REQUIRED");
    return request as ClaimRequest;
}

async function withWindowsJournal<T>(root: string, operation: (journal: WindowsAttemptJournal) => Promise<T> | T) {
    const journal = await WindowsAttemptJournal.open(root);
    try {
        return await operation(journal);
    } finally {
        journal.close();
    }
}

export async function readPending(root: string, observeOnly = false): Promise<ClaimRequest | undefined> {
    if (process.platform !== "win32") {
        const saved = await readFileRequest(root);
        if (saved && !observeOnly) {
            // When the formal name is visible, the previous publish may still have been interrupted before the
            // directory was flushed; confirm that both the old file and the parent directory are durably committed
            // before replaying.
            await syncPath(join(root, pendingName));
            await syncPath(root);
        }
        return saved;
    }
    return withWindowsJournal(root, async (journal) => {
        const active = journal.pendingRequest();
        if (active) return active;
        const legacy = await readFileRequest(root);
        if (!legacy || observeOnly) return legacy;
        journal.publishRequest(legacy, true);
        // The database commits the raw request and the import marker together, ensuring that a settled claim is not
        // sent again when the legacy file name reappears after a power loss.
        await removePrivate(root, pendingName);
        return journal.pendingRequest();
    });
}

export function publishPending(root: string, request: ClaimRequest) {
    if (process.platform === "win32") return withWindowsJournal(root, (journal) => journal.publishRequest(request));
    return publish(root, pendingName, JSON.stringify(request));
}

export async function clearPending(root: string) {
    if (process.platform === "win32") return withWindowsJournal(root, (journal) => journal.clearRequest());
    if (process.platform !== "linux") await removePrivate(root, pendingName);
    else {
        await unlink(join(root, pendingName));
        await syncPath(root);
    }
}

export async function preserveForeignRequest(root: string, request: ClaimRequest) {
    if (process.platform === "win32") return withWindowsJournal(root, (journal) => journal.clearRequest(request));
    const directory = join(root, "unresolved-claims");
    await privateDirectory(directory);
    await syncPath(root);
    const name = `${request.runnerId}-${request.clientRequestId}.json`;
    const value = JSON.stringify(request);
    try {
        const saved = await readBoundedFile(join(directory, name), 65536, true);
        if (saved.toString("utf8") !== value) throw new Error("CLAIM_REQUEST_ARCHIVE_CONFLICT");
        await syncPath(directory);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await publish(directory, name, value);
    }
    await clearPending(root);
}
