/**
 * Execution history observation allows only bounded private JSON members inside fixed directories; Linux holds
 * symlink-free directories level by level and checks the owner and reads bytes on the same file descriptor; Windows
 * follows the actual native private handle rules, and missing, malformed, and over-limit content cannot pass as trusted
 * stop proof.
 */
import { requirePresent } from "@veriq/contracts/required";
import { constants } from "node:fs";
import { open, opendir, mkdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { join, parse, resolve, dirname } from "node:path";
import { canonicalBytes } from "@veriq/contracts";
import { randomUUID } from "node:crypto";
import type { WindowsAttemptRecord } from "./windows-journal.ts";
import type { DarwinPrivateDirectory } from "../native/darwin.ts";

// The stop time may be updated on retry, and the two records can merge only when their original claim, device subject,
// and locally verified stop scope agree.
export function sameSettledAttempt(active: WindowsAttemptRecord, archived: WindowsAttemptRecord): boolean {
    return (
        !!active.stop?.processStopped &&
        !!archived.stop?.processStopped &&
        active.stop.attemptId === archived.stop.attemptId &&
        active.stop.processStopScope === archived.stop.processStopScope &&
        active.state === archived.state &&
        active.work === archived.work &&
        active.claimRequestId === archived.claimRequestId &&
        (archived.runnerId === undefined || active.runnerId === archived.runnerId) &&
        Buffer.from(canonicalBytes(active.claim)).equals(canonicalBytes(archived.claim))
    );
}

/**
 * An online journal temporary member allows only the Attempt name and lowercase UUIDv4 suffix produced by the original
 * writer, and an arbitrary dot file or native record temporary name cannot enter recovery; the name only locates an
 * uncertain Attempt and never equals a successful commit or stop proof.
 */
function stagedAttempt(name: string): string | undefined {
    return /^([a-zA-Z0-9_-]{1,100})\.json\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.exec(
        name,
    )?.[1];
}

/**
 * A read-only record session does not create or tighten existing directories and does not delete history or temporary
 * files; each member must satisfy fixed character constraints, directory scans and file reads each have hard limits,
 * and
 * the caller closes held handles in finally to make the observation lifecycle explicit.
 */
export class ProcessRecords {
    private constructor(
        private directory: string,
        private handle?: FileHandle,
        private darwin?: DarwinPrivateDirectory,
    ) {}
    /**
     * Opening the read-only record directory rejects Linux symbolic links level by level, and the final directory must
     * belong to the current user with seven-hundred permissions; Windows uses the same native current-SID policy and
     * does
     * not accept an administrator owner or reconfigure existing access control just because migration needs it.
     */
    static async open(directory: string): Promise<ProcessRecords | undefined> {
        directory = resolve(directory);
        let handle: FileHandle | undefined;
        try {
            if (process.platform === "win32") {
                const { windowsNative } = await import("../native/windows.ts");
                windowsNative().privatePath(directory, false);
                return new ProcessRecords(directory);
            }
            /**
             * Darwin uses an independent native directory owner to keep a link-free ancestor chain and the final
             * private
             * identity, avoiding falling into the Linux proc path; a read-only open does not create or modify history,
             * and a real ENOENT continues to be handled by the outer layer with the existing missing semantics.
             */
            if (process.platform === "darwin") {
                const { darwinNative } = await import("../native/darwin.ts");
                return new ProcessRecords(directory, undefined, darwinNative().openPrivateDirectory(directory, false));
            }
            handle = await open(parse(directory).root, constants.O_RDONLY | constants.O_DIRECTORY);
            for (const part of directory.slice(parse(directory).root.length).split("/").filter(Boolean)) {
                const next = await open(
                    `/proc/self/fd/${handle.fd}/${part}`,
                    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
                );
                await handle.close();
                handle = next;
            }
            const info = await handle.stat();
            if (info.uid !== requirePresent(process.getuid)() || (info.mode & 0o777) !== 0o700)
                throw new Error("PROCESS_RECORD_DIRECTORY_NOT_PRIVATE");
            return new ProcessRecords(directory, handle);
        } catch (error) {
            await handle?.close();
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw error;
        }
    }
    private path(name: string, journalStaging = false) {
        if (
            !/^[a-zA-Z0-9_-]{1,100}\.(?:json|process\.json|drained\.json|controlled\.json)$/.test(name) &&
            !(journalStaging && stagedAttempt(name))
        )
            throw new Error("PROCESS_RECORD_NAME_INVALID");
        return this.handle ? `/proc/self/fd/${this.handle.fd}/${name}` : join(this.directory, name);
    }
    /**
     * History enumeration returns at most the agreed number of regular files, and an extra member, link, or
     * subdirectory
     * immediately blocks observation; it does not sort and discard, or select only apparently recognizable records,
     * avoiding an orphaned process journal or unknown residue being filtered into a safely migratable empty directory.
     */
    async names(limit?: number): Promise<string[]> {
        return this.listNames(limit, false);
    }
    private async listNames(limit: number | undefined, journalStaging: boolean): Promise<string[]> {
        /**
         * Darwin enumeration uses an independent directory cursor and observes the first member beyond the limit, and a
         * non-regular or non-private entry is rejected natively; this layer still applies the formal or staging name
         * syntax
         * item by item and does not filter unknown history or an over-limit scan into a migratable set.
         */
        if (this.darwin) {
            const names: string[] = [];
            let after = "";
            for (;;) {
                const page = limit === undefined ? this.darwin.entries(4096, after) : this.darwin.entries(limit);
                for (const name of page.names) {
                    this.path(name, journalStaging);
                    names.push(name);
                }
                if (!page.overflow) return names;
                if (limit !== undefined || !page.names.length) throw new Error("PROCESS_RECORD_LIMIT_OR_TYPE");
                after = requirePresent(page.names.at(-1));
            }
        }
        const directory = await opendir(this.handle ? `/proc/self/fd/${this.handle.fd}` : this.directory);
        const names: string[] = [];
        try {
            for (;;) {
                const entry = await directory.read();
                if (!entry) return names;
                if (!entry.isFile() || (limit !== undefined && names.length >= limit))
                    throw new Error("PROCESS_RECORD_LIMIT_OR_TYPE");
                this.path(entry.name, journalStaging);
                names.push(entry.name);
            }
        } finally {
            await directory.close();
        }
    }
    /**
     * Online recovery recognizes bounded private staging only through this dedicated entry, while native proof and
     * history migration still use strict names/read; temporary content may be only half written due to interruption, so
     * only same-fd type, owner, mode, and the byte limit are verified and it is marked unknown, without parsing or
     * authorizing its state.
     */
    async journalNames(limit?: number): Promise<{ names: string[]; interrupted: Set<string> }> {
        const names: string[] = [],
            interrupted = new Set<string>();
        for (const name of await this.listNames(limit, true)) {
            const id = stagedAttempt(name);
            if (id) {
                await this.bytes(name, 65536, true);
                interrupted.add(id);
            } else names.push(name);
        }
        return { names, interrupted };
    }
    /**
     * A private record read is strict UTF8 JSON within a fixed limit, and Linux does not reopen by the pre-check path
     * or
     * read an unbounded growing file; permissions, type, owner, and length are all verified on the same descriptor, and
     * Windows enforces the same constraints through the existing bounded native interface.
     */
    async read(name: string, limit: number): Promise<unknown> {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await this.bytes(name, limit)));
    }
    private async bytes(name: string, limit: number, journalStaging = false): Promise<Buffer> {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 65536) throw new Error("PROCESS_RECORD_LIMIT_INVALID");
        let bytes: Buffer;
        if (this.darwin) {
            /**
             * The name check and the native byte read keep the purpose and file identity boundaries respectively, and
             * staging is allowed only for this dedicated call and is still bounded to sixty-five thousand five hundred
             * thirty-six bytes; the returned bytes still go through the existing strict UTF8 and JSON decoding and
             * authorize no stop state.
             */
            this.path(name, journalStaging);
            bytes = this.darwin.read(name, limit);
        } else if (process.platform === "win32") {
            const { windowsNative } = await import("../native/windows.ts");
            bytes = windowsNative().readPrivateFile(this.path(name, journalStaging), limit);
        } else {
            const handle = await open(
                this.path(name, journalStaging),
                constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
            );
            try {
                const info = await handle.stat();
                if (
                    !info.isFile() ||
                    info.uid !== requirePresent(process.getuid)() ||
                    (info.mode & 0o777) !== 0o600 ||
                    info.size > limit
                )
                    throw new Error("PROCESS_RECORD_NOT_PRIVATE");
                bytes = Buffer.alloc(info.size);
                let offset = 0;
                while (offset < bytes.length) {
                    const result = await handle.read(bytes, offset, bytes.length - offset, offset);
                    if (!result.bytesRead) throw new Error("PROCESS_RECORD_CHANGED");
                    offset += result.bytesRead;
                }
                if ((await handle.stat()).size !== info.size) throw new Error("PROCESS_RECORD_CHANGED");
            } finally {
                await handle.close();
            }
        }
        return bytes;
    }
    // While holding the profile exclusive lock, archive the confirmed claims; the native process proof stays in place,
    // and maintenance still checks it against the archived claims item by item.
    async archiveAttempt(record: WindowsAttemptRecord): Promise<void> {
        const name = record.claim.attemptId + ".json";
        const source = this.path(name);
        const root = dirname(this.directory);
        const archiveDirectory = join(root, "settled-attempts");
        if (this.darwin) {
            const previous = await ProcessRecords.open(archiveDirectory);
            try {
                if (previous && (await previous.containsDuplicate(name, record))) {
                    const bytes = requirePresent(previous.darwin).read(name, 65536);
                    requirePresent(previous.darwin).replace(name, `.${randomUUID()}.tmp`, bytes, 65536);
                    this.darwin.remove(name, 65536);
                    return;
                }
            } finally {
                await previous?.close();
            }
            return this.darwin.archiveAttempt(root, name);
        }
        if (!this.handle) throw new Error("ONLINE_JOURNAL_DURABILITY_UNSUPPORTED");
        const parent = await ProcessRecords.open(root);
        if (!parent?.handle) throw new Error("ATTEMPT_JOURNAL_MISSING");
        try {
            await mkdir(`/proc/self/fd/${parent.handle.fd}/settled-attempts`, { mode: 0o700 }).catch((error) => {
                if (error.code !== "EEXIST") throw error;
            });
            await parent.handle.sync();
            const archive = await ProcessRecords.open(archiveDirectory);
            if (!archive?.handle) throw new Error("ATTEMPT_JOURNAL_MISSING");
            try {
                if (await archive.containsDuplicate(name, record)) {
                    await archive.handle.sync();
                    await unlink(source);
                } else {
                    await rename(source, archive.path(name));
                    await archive.handle.sync();
                }
                await this.handle.sync();
            } finally {
                await archive.close();
            }
        } finally {
            await parent.close();
        }
    }

    private async containsDuplicate(name: string, record: WindowsAttemptRecord): Promise<boolean> {
        try {
            const archived = (await this.read(name, 65536)) as WindowsAttemptRecord;
            if (!sameSettledAttempt(record, archived)) throw new Error("ATTEMPT_ARCHIVE_CONFLICT");
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
        }
    }

    /**
     * Ending the session releases only the directory descriptor opened this time and does not try to clean history or
     * repair access modes; re-running after a failed observation must re-read the actual files and cannot reuse an
     * invalidated directory identity or a previously parsed stop conclusion.
     */
    async close(): Promise<void> {
        this.darwin?.close();
        await this.handle?.close();
    }
}
