import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { writeSync } from "node:fs";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import pino from "pino";
import { renderLog } from "@veriq/contracts/log-format";

const levels = { debug: 10, trace: 20, notice: 30, strace: 35, warning: 40, error: 50, fatal: 60 } as const;
type Level = keyof typeof levels;
type Entry = Parameters<typeof renderLog>[0];
type Fields = NonNullable<Entry["fields"]>;

type DiagnosticContext = { traceid: string; spanid: string };
const context = new AsyncLocalStorage<DiagnosticContext>();

function id(bytes: number): string {
    let value: string;
    do value = randomBytes(bytes).toString("hex");
    while (/^0+$/.test(value));
    return value;
}

/**
 * Generates an independent identifier at the entry of a command, IPC, or background job and keeps the same context
 * until the asynchronous call completes.
 */
export function withDiagnosticContext<T>(callback: (scope: DiagnosticContext) => T): T {
    const scope = { traceid: id(16), spanid: id(8) };
    return context.run(scope, callback, scope);
}

function callerProvenance(): { location: string; packageName?: string } {
    for (const frame of new Error().stack?.split("\n").slice(1) ?? []) {
        const match = frame.match(/(?:^|[/\\])([^/\\\s():]+):(\d+):\d+\)?$/);
        if (match?.[1] && !/^diagnostics(?:-[a-z0-9_-]+)?\.(?:[cm]?js|ts)$/i.test(match[1])) {
            const modules = frame
                .replaceAll("\\", "/")
                .matchAll(/\/node_modules\/((?:@[a-z0-9._-]+\/)?[a-z0-9_-][a-z0-9._-]*)\//gi);
            const packageName = Array.from(modules).at(-1)?.[1];
            return { location: `${match[1]}:${match[2]}`, ...(packageName ? { packageName } : {}) };
        }
    }
    return { location: "" };
}

const configuredLevel = process.env.LOG_LEVEL?.toLowerCase();
const threshold = configuredLevel && Object.hasOwn(levels, configuredLevel) ? (configuredLevel as Level) : "notice";
const names = new Map<number, Entry["level"]>(
    Object.entries(levels).map(([name, rank]) => [rank, name.toUpperCase() as Entry["level"]]),
);

const logger = pino(
    {
        base: null,
        customLevels: levels,
        useOnlyCustomLevels: true,
        level: threshold,
        redact: {
            paths: ["fields.token", "fields.deviceToken", "fields.deviceCode", "fields.authorization"],
            censor: "***",
        },
    },
    {
        write(value: string) {
            try {
                const { level, time, location, tag, fields } = JSON.parse(value);
                const line = renderLog({
                    level: names.get(level) ?? "NOTICE",
                    timestamp: new Date(time),
                    location,
                    tag,
                    fields,
                });
                writeSync(2, `${line}\n`);
            } catch {
                // The diagnostic target may not be writable when the process exits or redirection fails; output errors
                // are swallowed here so normal business and shutdown are not interrupted.
            }
        },
    },
);

function emit(level: Level, tag: Entry["tag"], fields: Fields, location?: string): void {
    if (!logger.isLevelEnabled(level)) return;
    const operation = context.getStore();
    logger[level]({ location: location ?? callerProvenance().location, tag, fields: { ...operation, ...fields } });
}

const knownCodes = new Set([
    "AGENT_PROFILE_REQUIRED",
    "AGENT_SPAWN_FAILED",
    "AGENT_START_FAILED",
    "AGENT_STOP_UNCONFIRMED",
    "CANCELLED",
    "CONTROL_ORIGIN_MISMATCH",
    "COOKIE_ENCRYPTION_FUSE_REQUIRED",
    "COOKIE_OS_PROTECTION_UNAVAILABLE",
    "COOKIE_PLATFORM_UNSUPPORTED",
    "COOKIE_RUNTIME_UNVERIFIED",
    "CREDENTIAL_MODE_INVALID",
    "DESKTOP_LOGIN_ITEM_UNCONFIRMED",
    "DESKTOP_PRODUCT_VERSION_MISMATCH",
    "DOCTOR_FAILED",
    "ENGINE_NOT_APPROVED",
    "INDEPENDENT_NODE24_REQUIRED",
    "INVALID_ENGINE_INVENTORY",
    "INVALID_RESPONSE",
    "NETWORK_UNAVAILABLE",
    "PROCESS_QUARANTINED",
    "RELEASE_HASH_MISMATCH",
    "RESTRICTED_FILE_CONTEXT_REQUIRED",
    "RUNTIME_CONFIGURATION_MISMATCH",
    "RUNTIME_ROLE_MISMATCH",
    "RUNTIME_STORAGE_LOW",
    "RUNTIME_STORAGE_UNAVAILABLE",
    "RUNTIME_VAULT_CAPABILITY_UNVERIFIED",
]);

/**
 * Only explicitly known operation error codes are kept, and a third-party exception does not mix raw content into
 * diagnostics just because its message happens to be an uppercase string.
 */
export function diagnosticCode(error: unknown, fallback: string): string {
    return error instanceof Error && knownCodes.has(error.message) ? error.message : fallback;
}

/**
 * Business logs merge the source and event into structured fields, and the caller must pre-filter parameters to exclude
 * request bodies, credentials, and raw exceptions.
 */
export function getLogger(source: string) {
    const log = (level: Level, event: string, fields: Fields = {}) =>
        emit(level, "_undef", { source, event, ...fields });
    return {
        notice: (event: string, fields?: Fields) => log("notice", event, fields),
        warning: (event: string, fields?: Fields) => log("warning", event, fields),
        trace: (event: string, fields?: Fields) => log("trace", event, fields),
        strace: (event: string, fields?: Fields) => log("strace", event, fields),
        debug: (event: string, fields?: Fields) => log("debug", event, fields),
        error: (event: string, fields?: Fields) => log("error", event, fields),
        fatal: (event: string, fields?: Fields) => log("fatal", event, fields),
    };
}

/**
 * Installs only at the actual process entry and absorbs ordinary messages from third-party console, avoiding changes to
 * command stdout and module import behavior.
 */
export function installDiagnosticConsole(source: string): void {
    const methods = {
        log: "notice",
        info: "notice",
        warn: "warning",
        error: "error",
        debug: "debug",
        trace: "trace",
    } as const;
    for (const method of Object.keys(methods) as (keyof typeof methods)[]) {
        console[method] = (...values: unknown[]) => {
            if (!logger.isLevelEnabled(methods[method])) return;
            const { location, packageName } = callerProvenance();
            const error = values.find((value) => value instanceof Error);
            const errorName =
                error && ["Error", "TypeError", "RangeError", "SyntaxError", "AggregateError"].includes(error.name)
                    ? error.name
                    : undefined;
            emit(
                methods[method],
                "_undef",
                {
                    source: packageName ?? source,
                    method,
                    error_name: errorName,
                    _msg: "Third-party console diagnostic",
                },
                location,
            );
        };
    }
}

/**
 * Normalizes only the streams explicitly designated as third-party diagnostics, processes split UTF-8 by complete
 * lines, and bounds the space used by input without newlines.
 */
export function captureDiagnostics(stream: Readable, source: string): void {
    const { location } = callerProvenance();
    const operation = context.getStore();
    const decoder = new StringDecoder("utf8");
    let width = 0;
    let hasText = false;
    function flush() {
        if (hasText) {
            const log = () =>
                emit(
                    "warning",
                    "_undef",
                    {
                        source,
                        _msg: width > 2048 ? "Child diagnostic exceeded size limit" : "Third-party process diagnostic",
                    },
                    location,
                );
            if (operation) context.run(operation, log);
            else log();
        }
        width = 0;
        hasText = false;
    }
    function collect(chunk: string) {
        const lines = chunk.split("\n");
        for (const [index, part] of lines.entries()) {
            width = Math.min(width + part.length, 2049);
            hasText ||= /\S/.test(part);
            if (index < lines.length - 1) flush();
        }
    }
    stream.on("data", (chunk: Buffer) => collect(decoder.write(chunk)));
    stream.once("end", () => {
        collect(decoder.end());
        flush();
    });
}

/**
 * For use only by the existing trusted control plane. It records the HTTP status as soon as response headers are
 * received; reading, validating, and canceling the actual body and stream remain managed by the caller, avoiding extra
 * consumption of the response.
 * Diagnostics use only the fixed operation name and method provided at the call site and do not read the query string,
 * user information, request body, or response body.
 */
export async function diagnosticFetch(
    fetcher: (input: string, init?: RequestInit) => Promise<Response>,
    operation: string,
    input: string,
    init: RequestInit = {},
): Promise<Response> {
    const { location } = callerProvenance();
    const execute = async ({ traceid }: DiagnosticContext) => {
        const cspanid = id(8);
        const headers = new Headers(init.headers);
        headers.set("x-trace-id", traceid);
        headers.set("x-cspanid", cspanid);
        const metadata = { cspanid, uri: operation, method: init.method ?? "GET" };
        const started = performance.now();
        let response: Response;
        try {
            response = await fetcher(input, { ...init, headers });
        } catch (error) {
            emit(
                "error",
                "_com_http_failure",
                {
                    ...metadata,
                    proc_time: (performance.now() - started) / 1000,
                    errno: init.signal?.aborted ? "REQUEST_ABORTED" : "NETWORK_ERROR",
                    errmsg: "Control request failed before response",
                },
                location,
            );
            throw error;
        }
        const fields = { ...metadata, proc_time: (performance.now() - started) / 1000 };
        if (response.ok) emit("notice", "_com_http_success", fields, location);
        else
            emit(
                "error",
                "_com_http_failure",
                {
                    ...fields,
                    errno: response.status,
                    errmsg: "Control endpoint returned an error status",
                },
                location,
            );
        return response;
    };
    const scope = context.getStore();
    return scope ? execute(scope) : withDiagnosticContext(execute);
}
