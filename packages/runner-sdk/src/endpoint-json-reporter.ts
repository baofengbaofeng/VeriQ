/**
 * The last public Reporter handles only the explicit control endpoint configuration fields in Playwright's built-in
 * JSON, preserving all result and attachment structures;
 * before and after each publish a bounded full residual scan runs, the host independently verifies the disk file, and
 * the CLI exit code never serves as a confidentiality or delivery permission.
 */
import { requirePresent } from "@veriq/contracts/required";
import type { FullConfig, FullResult, Reporter } from "@playwright/test/reporter";
import { constants, type Stats } from "node:fs";
import { open, lstat, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { randomUUID, createHash } from "node:crypto";

const LIMIT = 32 * 1024 * 1024,
    MARKER = "VERIQ_PRIVATE_ENDPOINT",
    FAILURE = "REPORT_PRIVACY_UNCONFIRMED";
type ObjectValue = Record<string, unknown>;
function fail(): never {
    throw new Error(FAILURE);
}
function object(value: unknown): value is ObjectValue {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function same(a: Stats, b: Stats) {
    return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid;
}
function stable(a: Stats, b: Stats) {
    return same(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function pathAllowed(path: string) {
    if (!isAbsolute(path) || path.includes("\0") || resolve(path) !== path) fail();
}
function endpointsAllowed(endpoints: readonly string[]) {
    if (endpoints.length < 1 || endpoints.length > 64 || new Set(endpoints).size !== endpoints.length) fail();
    for (const endpoint of endpoints) {
        if (typeof endpoint !== "string" || endpoint.length < 16 || endpoint.length > 4096) fail();
        const url = new URL(endpoint);
        if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.pathname.length < 17) fail();
    }
}
function forms(endpoints: readonly string[]) {
    const values = new Set<string>();
    for (const endpoint of endpoints) {
        for (const value of [endpoint, new URL(endpoint).pathname.replace(/^\//, "")]) {
            values.add(value);
            values.add(encodeURI(value));
            values.add(encodeURIComponent(value));
            values.add(JSON.stringify(value).slice(1, -1));
            values.add(Buffer.from(value).toString("base64"));
            values.add(Buffer.from(value).toString("base64url"));
        }
    }
    return [...values].map((value) => Buffer.from(value));
}
function parsed(bytes: Buffer): ObjectValue {
    if (!bytes.length || bytes.length > LIMIT) fail();
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    /**
     * The root node occupies one slot first, and subsequent nodes must pass count and depth checks before reading
     * members and recursing; arrays index item by item, objects check own properties item by item, and no complete
     * value array or pending tuple is materialized, so the explicit traversal stack grows only with the
     * already-limited depth.
     */
    let nodes = 1;
    function visit(entry: unknown, depth: number): void {
        if (!entry || typeof entry !== "object") return;
        const child = (key: string | number) => {
            if (++nodes > 200000 || depth >= 64) fail();
            visit((entry as Record<string | number, unknown>)[key], depth + 1);
        };
        if (Array.isArray(entry)) {
            for (let index = 0; index < entry.length; index++) child(index);
        } else {
            for (const key in entry) if (Object.hasOwn(entry, key)) child(key);
        }
    }
    visit(value, 0);
    if (!object(value) || !object(value.config) || !Array.isArray(value.suites) || !object(value.stats)) fail();
    return value;
}
function endpointFields(value: ObjectValue): ObjectValue[] {
    const config = value.config as ObjectValue,
        fields: ObjectValue[] = [];
    for (const key of ["projects", "filteredProjects"]) {
        const projects = config[key];
        if (!Array.isArray(projects)) fail();
        for (const project of projects) {
            if (!object(project)) fail();
            if (project.use === undefined) continue;
            if (!object(project.use)) fail();
            const connection = project.use.connectOptions;
            if (connection === undefined) continue;
            if (!object(connection) || typeof connection.wsEndpoint !== "string") fail();
            fields.push(connection);
        }
    }
    if (!fields.length) fail();
    return fields;
}

/**
 * The pure validator simultaneously checks the JSON structure, the replacement marker of the determined fields, and
 * endpoint encodings in all original and normalized bytes; it does not modify unknown fields or remove errors,
 * attachments, or test results, and any unexpected residual makes the whole report fail rather than generalizing it
 * into an automatic redaction framework.
 */
export function verifyEndpointJson(bytes: Buffer, endpoints: readonly string[]): void {
    try {
        endpointsAllowed(endpoints);
        const value = parsed(bytes);
        if (endpointFields(value).some((field) => field.wsEndpoint !== MARKER)) fail();
        const normalized = Buffer.from(JSON.stringify(value));
        if (forms(endpoints).some((form) => bytes.includes(form) || normalized.includes(form))) fail();
    } catch {
        fail();
    }
}

function rewrite(bytes: Buffer, endpoints: readonly string[]): Buffer {
    endpointsAllowed(endpoints);
    const value = parsed(bytes);
    for (const field of endpointFields(value)) {
        if (!endpoints.includes(field.wsEndpoint as string)) fail();
        field.wsEndpoint = MARKER;
    }
    const result = Buffer.from(JSON.stringify(value, null, 2));
    verifyEndpointJson(result, endpoints);
    return result;
}

/**
 * Rejects symlinks level by level before opening the target parent directory; the final parent directory must belong
 * to the current user and be strictly private; the directory descriptor is held until reading and publishing finish;
 * the existing JSON may be in the built-in reporter's ordinary mode, and the new atomic member is always exclusively
 * created and readable/writable only by the owner.
 */
async function privateParent(path: string): Promise<FileHandle> {
    pathAllowed(path);
    const parent = dirname(path),
        root = parse(parent).root;
    let current = root;
    for (const part of parent.slice(root.length).split("/").filter(Boolean)) {
        current = join(current, part);
        const handle = await open(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
            if (!(await handle.stat()).isDirectory()) fail();
        } finally {
            await handle.close();
        }
    }
    const directory = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
        const stat = await directory.stat();
        if (
            !stat.isDirectory() ||
            stat.uid !== process.getuid?.() ||
            (stat.mode & 0o777) !== 0o700 ||
            !same(stat, await lstat(parent))
        )
            fail();
        return directory;
    } catch {
        await directory.close();
        fail();
    }
}
async function parentUnchanged(path: string, parent: FileHandle) {
    const stat = await parent.stat(),
        named = await lstat(dirname(path));
    if (
        !same(stat, named) ||
        !named.isDirectory() ||
        named.isSymbolicLink() ||
        named.uid !== process.getuid?.() ||
        (named.mode & 0o777) !== 0o700
    )
        fail();
}
async function readStable(path: string, refresh = false): Promise<{ bytes: Buffer; stat: Stats }> {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await handle.stat();
        if (
            !stat.isFile() ||
            stat.uid !== process.getuid?.() ||
            stat.nlink !== 1 ||
            stat.size < 1 ||
            stat.size > LIMIT ||
            !same(stat, await lstat(path))
        )
            fail();
        const bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
            const chunk = await handle.read(bytes, offset, bytes.length - offset, offset);
            if (!chunk.bytesRead) fail();
            offset += chunk.bytesRead;
        }
        if (refresh) await handle.sync();
        if (!stable(stat, await handle.stat()) || !same(stat, await lstat(path))) fail();
        return { bytes, stat };
    } finally {
        await handle.close();
    }
}

/**
 * The host independently calls this standard-library module before reading any report attachment, computing evidence
 * hashes, or creating delivery metadata; it accepts only absolute paths of the frozen SDK, reads the same verified
 * file descriptor and rechecks the parent directory and name identity, and missing, oversized, replaced, or residual
 * conditions throw only fixed safe errors.
 */
export async function verifyEndpointJsonFile(path: string, endpoints: readonly string[]): Promise<void> {
    let parent: FileHandle | undefined;
    try {
        endpointsAllowed(endpoints);
        parent = await privateParent(path);
        const file = await readStable(path, true);
        if ((file.stat.mode & 0o777) !== 0o600) fail();
        verifyEndpointJson(file.bytes, endpoints);
        await parent.sync();
        await parentUnchanged(path, parent);
        if (!stable(file.stat, await lstat(path))) fail();
    } catch {
        fail();
    } finally {
        await parent?.close().catch(() => fail());
    }
}

async function finalize(path: string, endpoints: readonly string[]) {
    let parent: FileHandle | undefined,
        temporary: string | undefined,
        temporaryStat: Stats | undefined,
        published = false;
    try {
        parent = await privateParent(path);
        const original = await readStable(path),
            bytes = rewrite(original.bytes, endpoints);
        const expected = createHash("sha256").update(bytes).digest("hex");
        temporary = join(dirname(path), `.${randomUUID()}.tmp`);
        const output = await open(
            temporary,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            0o600,
        );
        try {
            temporaryStat = await output.stat();
            await output.writeFile(bytes);
            await output.sync();
        } finally {
            await output.close();
        }
        await parentUnchanged(path, parent);
        if (!stable(original.stat, await lstat(path)) || !same(temporaryStat, await lstat(temporary))) fail();
        await rename(temporary, path);
        published = true;
        await parent.sync();
        const final = await readStable(path);
        if (
            !same(temporaryStat, final.stat) ||
            (final.stat.mode & 0o777) !== 0o600 ||
            createHash("sha256").update(final.bytes).digest("hex") !== expected
        )
            fail();
        verifyEndpointJson(final.bytes, endpoints);
        await parentUnchanged(path, parent);
    } finally {
        if (!published && temporary && temporaryStat) {
            const current = await lstat(temporary).catch(() => undefined);
            if (current && same(temporaryStat, current)) await unlink(temporary);
        }
        await parent?.close();
    }
}

/**
 * Playwright waits for public onEnd in configuration order; this reporter must be strictly after the built-in JSON,
 * JUnit, and HTML reporters, takes endpoints only from the public FullConfig without changing its enumeration or
 * connection semantics, returns the public failed status on failure, and still requires the host's independent file
 * gate before delivery.
 */
export default class EndpointJsonReporter implements Reporter {
    private endpoints: string[] = [];
    private ready = false;
    private readonly outputFile: string;
    /**
     * The construction phase stores only the fixed absolute output path generated by the host and receives no
     * endpoints, tokens, environment, or command-line arguments; the path and reporter order are jointly verified when
     * the public configuration arrives, and any error is deferred to a safe failure state without printing
     * third-party exceptions that may contain configuration content.
     */
    constructor(options: { outputFile: string }) {
        this.outputFile = options?.outputFile;
    }
    /**
     * Collects deduplicated actual connection endpoints from the public FullConfig's original and filtered projects,
     * and confirms the unique built-in JSON writer and this module's last position; does not modify the live
     * configuration, property descriptors, or worker connection options, and initialization rejection only stores
     * the closed state for final result handling.
     */
    onBegin(config: FullConfig): void {
        try {
            pathAllowed(this.outputFile);
            const configured = config.reporter;
            const last = configured[configured.length - 1];
            if (
                !last ||
                typeof last[0] !== "string" ||
                (!last[0].endsWith("/endpoint-json-reporter.ts") && !last[0].endsWith("/endpoint-json-reporter.js")) ||
                !object(last[1]) ||
                last[1].outputFile !== this.outputFile
            )
                fail();
            const json = configured.filter(([name]) => name === "json");
            if (
                json.length !== 1 ||
                !object(requirePresent(json[0])[1]) ||
                requirePresent(json[0])[1].outputFile !== this.outputFile
            )
                fail();
            this.endpoints = [
                ...new Set(
                    [...config.projects, ...config.filteredProjects]
                        .map((project) => project.use.connectOptions?.wsEndpoint)
                        .filter((endpoint): endpoint is string => typeof endpoint === "string"),
                ),
            ];
            endpointsAllowed(this.endpoints);
            this.ready = true;
        } catch {
            this.ready = false;
        }
    }
    /**
     * After all preceding built-in reporters have actually finished writing, performs a bounded atomic refresh and
     * read-back verification in the same directory; on success it does not change Playwright's original business
     * state, and any uncertainty returns only the public failed status, with the independent host gate still a
     * required condition for report delivery.
     */
    async onEnd(_result: FullResult): Promise<undefined | { status: "failed" }> {
        try {
            if (!this.ready) fail();
            await finalize(this.outputFile, this.endpoints);
            return undefined;
        } catch {
            return { status: "failed" };
        }
    }
    /**
     * This module has no console report content, and the public reporter flag explicitly returns that it does not print
     * to standard output; all failures pass through the structured final status and fixed host error code, never
     * echoing configuration, exception bodies, path content, control endpoints, or dynamic fields that may carry
     * secrets.
     */
    printsToStdio(): boolean {
        return false;
    }
}
