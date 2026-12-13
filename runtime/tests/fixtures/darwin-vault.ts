/**
 * The native D1 test caller can start only the fixed members agreed by the build script and
 * keeps private protocol content in memory; it grants no formal Runtime release capability, does not
 * modify the host credential backend, and does not misrepresent an independent test path as installed
 * product integration.
 */
import { requirePresent } from "@veriq/contracts/required";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFile, lstat } from "node:fs/promises";

/**
 * The fixed paths are used only inside this test module to verify build members, and a formal
 * release must still be authorized by the existing inventory parser; the test helper and controller
 * reside in separate directories, and no business configuration can replace a production executable
 * through this path.
 */
export const nativePaths = Object.freeze({
    production: fileURLToPath(new URL("../../build/vault-darwin/veriq_agent", import.meta.url)),
    test: fileURLToPath(new URL("../../build/vault-darwin-test/veriq_agent", import.meta.url)),
    controller: fileURLToPath(new URL("../../build/vault-darwin-test/veriq_keychain_controller", import.meta.url)),
    memory: fileURLToPath(new URL("../../build/vault-darwin-test/veriq_acl_test", import.meta.url)),
});

/**
 * The target operation must start in a real Mac process, and a Linux development environment can
 * only perform syntax or type verification; the thrown static error retains the fact that the actual
 * target is missing, neither automatically downloading a toolchain nor counting a whole-group skip
 * as native success.
 */
export function requireMac() {
    if (process.platform !== "darwin" || !["x64", "arm64"].includes(process.arch))
        throw new Error("DARWIN_VAULT_TARGET_REQUIRED");
}

/**
 * The independent test invocation options describe only the protocol input, inherited configuration,
 * and cancellation observation of fixed build members and are not capability objects of the
 * formal credential backend; the deadline is always limited to fifty to five thousand milliseconds,
 * and test barriers and extra-argument negative cases do not enter the production executable's run
 * selection interface.
 */
type Options = {
    args?: string[];
    capability?: object | undefined;
    closeInput?: boolean;
    afterReady?: "eof" | "extra";
    timeoutMs?: number;
    cancel?: boolean;
};
/**
 * Invocation observation records actual close confirmation, exit code, and stop reason separately,
 * and exitConfirmed cannot be inferred from a timeout signal; the response buffer is only for the
 * caller to verify in memory and then overwrite, and raw stderr and system exception objects are not
 * part of this public test result type.
 */
type Observation = {
    code: number | null;
    exitConfirmed: boolean;
    reason: "complete" | "timeout" | "cancelled" | "protocol";
    bytes: Buffer;
    ready: boolean;
};

/**
 * The test pipe follows the formal protocol's single-frame and five-second limits and independently
 * waits for the close fact before completing the call; a timeout terminates only this subprocess, and
 * any secret response is converted to a boolean or fixed state before assertion, with raw standard
 * error never entering the test report.
 */
export async function nativeCall(path: string, frame: string, options: Options = {}): Promise<Observation> {
    requireMac();
    if (!Object.values(nativePaths).includes(path)) throw new Error("DARWIN_VAULT_MEMBER_INVALID");
    const timeoutMs = options.timeoutMs ?? 5000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 5000)
        throw new Error("DARWIN_VAULT_DEADLINE_INVALID");
    return await new Promise((resolve, reject) => {
        const child = spawn(path, options.args ?? [], {
            env: { PATH: "/usr/bin:/bin" },
            stdio: ["pipe", "pipe", "pipe", "pipe"],
        });
        let reason: Observation["reason"] = "complete",
            ready = false,
            bytes = Buffer.alloc(0),
            stderr = 0;
        let killWatch: NodeJS.Timeout | undefined;
        const stop = (why: Observation["reason"]) => {
            if (reason !== "complete") return;
            reason = why;
            child.kill("SIGKILL");
            killWatch = setTimeout(() => reject(new Error("DARWIN_VAULT_EXIT_UNCONFIRMED")), 1000);
        };
        const deadline = setTimeout(() => stop("timeout"), timeoutMs);
        child.on("error", () => stop("protocol"));
        child.stdin.on("error", () => {});
        child.stdout.on("data", (chunk: Buffer) => {
            if (bytes.length + chunk.length > 512) {
                chunk.fill(0);
                stop("protocol");
                return;
            }
            const next = Buffer.concat([bytes, chunk]);
            bytes.fill(0);
            chunk.fill(0);
            bytes = next;
            if (!ready && bytes.equals(Buffer.from("V1 test-ready\n"))) {
                ready = true;
                if (options.afterReady === "extra") child.stdin.write("x");
                if (options.afterReady === "eof") child.stdin.end();
                if (options.cancel) stop("cancelled");
            }
        });
        child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.length;
            chunk.fill(0);
            if (stderr > 512) stop("protocol");
        });
        child.on("close", (code) => {
            clearTimeout(deadline);
            clearTimeout(killWatch);
            child.stdin.destroy();
            resolve({ code, exitConfirmed: true, reason, ready, bytes });
        });
        const capability = child.stdio[3];
        if (capability && "end" in capability) {
            capability.on("error", () => {});
            capability.end(options.capability ? JSON.stringify(options.capability) + "\n" : "");
        }
        child.stdin.write(frame);
        if (options.closeInput) child.stdin.end();
    });
}

/**
 * Memory tests first use synthetic system states to check shared production error boundaries, then
 * compare cross-restart templates and hostile type trees, and standard output accepts only fixed
 * markers; these regressions do not access persistent storage, and the caller does not add ACLs,
 * signature data, or raw system exceptions to the test log.
 */
export async function runMemoryChecks(): Promise<boolean> {
    const status = await nativeCall(nativePaths.memory, "", { args: ["--status-regression"] });
    const statusPassed =
        status.exitConfirmed &&
        status.code === 0 &&
        status.bytes.equals(Buffer.from("SECURITY_STATUS_CHECKS_PASSED\n"));
    const expectedFailure =
        status.exitConfirmed &&
        status.code === 1 &&
        status.bytes.equals(Buffer.from("SECURITY_STATUS_CHECKS_FAILED\n"));
    status.bytes.fill(0);
    if (!statusPassed) {
        throw new Error(
            expectedFailure
                ? "DARWIN_SECURITY_STATUS_REGRESSION_FAILED"
                : "DARWIN_SECURITY_STATUS_REGRESSION_PROTOCOL_INVALID",
        );
    }
    const result = await nativeCall(nativePaths.memory, "");
    const ok =
        result.exitConfirmed && result.code === 0 && result.bytes.equals(Buffer.from("ACL_MEMORY_CHECKS_PASSED\n"));
    result.bytes.fill(0);
    return ok;
}

/**
 * Creation diagnostics allow only fixed stages, finite states, and immediate numeric results, and
 * the field table constrains both controller input and workflow collection; this does not store raw
 * protocols, paths, or exception text, and a new stage must pass producer and consumer consistency
 * checks.
 */
const diagnosticStages = [
    "STARTUP",
    "NO_UI",
    "RECEIVE",
    "CREATE_STATE",
    "LIVE_UID_LOGIN",
    "LIVE_SECURITY_SESSION",
    "LIVE_SESSION_BITS",
    "ATTEST_DISPOSABLE",
    "ATTEST_ACK",
    "ATTEST_UID",
    "ATTEST_LOGIN",
    "ATTEST_SESSION",
    "HELPER_REALPATH",
    "HELPER_NAME",
    "HELPER_STAT",
    "RANDOM",
    "DIRECTORY",
    "DIRECTORY_BIND",
    "KEYCHAIN_CREATE",
    "KEYCHAIN_PATH",
    "KEYCHAIN_BIND",
    "KEYCHAIN_MODE",
    "KEYCHAIN_IDENTITY",
    "KEYCHAIN_STAT",
    "CREATE_REPLY",
    "CLEANUP_DELETE",
    "CLEANUP_DIRECTORY",
] as const;
const diagnosticFailures = ["REFUSED", "DEADLINE", "PROCESS_ERROR", "CLOSED", "PROTOCOL", "EXIT_UNCONFIRMED"] as const;
const diagnosticSignals = ["SIGKILL", "SIGTERM", "SIGABRT", "SIGSEGV", "SIGPIPE", "OTHER"] as const;
type DiagnosticFailure = (typeof diagnosticFailures)[number];
type DiagnosticRecord = {
    schemaVersion: 1;
    stage: (typeof diagnosticStages)[number] | "OP" | "HR";
    nativeOperation?: "seed" | "read-denial" | "remove";
    substage?: string;
    predicate?: boolean;
    eventFailure?: "poll-error" | "read-error" | "eof" | "marker" | "deadline";
    state: "entered" | "passed" | "failed" | "observed";
    controllerExit?: number | "NON_NORMAL_OR_UNKNOWN";
    controllerReply?: "EMPTY" | "OK_FRAME_SHAPE" | "KNOWN_V1_STATUS" | "OTHER";
    source?: "NATIVE_CONTROLLER";
    read?: "inspection" | "denial";
    admission?: "FIRST";
    transport?: "AVAILABLE" | "MISSING" | "REJECTED" | "INCOMPLETE";
    helper?: Record<string, string | number | boolean>;
    osStatus?: number;
    errno?: number;
    created?: boolean;
    storeReferencePresent?: boolean;
    regularFile?: boolean;
    ownerMatches?: boolean;
    privateMode?: boolean;
};
/**
 * Node test settlement records only a fixed source and finite states, and never reads the name,
 * message, stack, or constructor of a thrown object; body, wipe, and cleanup facts are retained
 * separately so a report can distinguish a primary failure from a later secondary one without
 * inferring system cleanup success.
 */
export type DarwinCaseFacts = {
    bodyStatus: "NOT_RECORDED" | "PASSED" | "FAILED";
    cleanupStatus: "NOT_RECORDED" | "PASSED" | "FAILED";
    wipeStatus: "NOT_RECORDED" | "PASSED" | "FAILED";
    primary: "NONE" | "BODY" | "WIPE" | "CLEANUP";
    secondary: "NONE" | "WIPE" | "CLEANUP" | "WIPE_AND_CLEANUP";
};

/**
 * The body settles first and publishes finite states, then all keys are wiped one by one in their
 * original order and cleanup runs exactly once, and any observer exception is isolated; an independent
 * boolean flag retains failure facts such as throwing undefined, and finally the earliest same object
 * is rethrown for the original test reporter.
 */
export async function settleDarwinCase(
    body: () => Promise<void>,
    wipes: (() => void)[],
    cleanup: () => Promise<void>,
    observe?: (facts: DarwinCaseFacts) => void,
): Promise<void> {
    let failed = false;
    let primary: unknown;
    const facts: DarwinCaseFacts = {
        bodyStatus: "NOT_RECORDED",
        cleanupStatus: "NOT_RECORDED",
        wipeStatus: "NOT_RECORDED",
        primary: "NONE",
        secondary: "NONE",
    };
    const publish = () => {
        try {
            observe?.({ ...facts });
        } catch {}
    };
    try {
        await body();
        facts.bodyStatus = "PASSED";
    } catch (error) {
        failed = true;
        primary = error;
        facts.bodyStatus = "FAILED";
        facts.primary = "BODY";
    }
    publish();
    facts.wipeStatus = "PASSED";
    for (const wipe of wipes) {
        try {
            wipe();
        } catch (error) {
            facts.wipeStatus = "FAILED";
            if (!failed) {
                failed = true;
                primary = error;
                facts.primary = "WIPE";
            } else if (facts.primary === "BODY") facts.secondary = "WIPE";
        }
    }
    publish();
    try {
        await cleanup();
        facts.cleanupStatus = "PASSED";
    } catch (error) {
        facts.cleanupStatus = "FAILED";
        if (!failed) {
            failed = true;
            primary = error;
            facts.primary = "CLEANUP";
        } else facts.secondary = facts.secondary === "WIPE" ? "WIPE_AND_CLEANUP" : "CLEANUP";
    }
    publish();
    if (failed) throw primary;
}

const diagnosticOperations = [
    "create",
    "run",
    "race",
    "lock",
    "unlock",
    "seed",
    "remove",
    "unchanged",
    "read-denial",
    "cleanup",
    "UNKNOWN",
] as const;
const diagnosticVerbs = ["GET", "SET", "DELETE", "UNKNOWN"] as const;
const responseShapes = ["EMPTY", "PARSED_V1", "INVALID", "UNKNOWN"] as const;
type OperationContext = {
    operation: (typeof diagnosticOperations)[number];
    verb: (typeof diagnosticVerbs)[number];
    ordinal: number;
    category: DiagnosticFailure | "HELPER" | "BODY";
    helperExit: number | "UNKNOWN";
    shape: (typeof responseShapes)[number];
    provenance: "CONTROLLER" | "BODY_BOUNDARY";
};

/**
 * Node settlement fields must form real states reachable in body, wipe, cleanup order, and extra
 * fields and inconsistent primary/secondary sources are rejected; the validator rebuilds only finite
 * value objects, and when a legacy summary lacks this field entirely the caller still keeps it unknown
 * rather than filling in success.
 */
function caseFacts(value: unknown): DarwinCaseFacts | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const item = value as DarwinCaseFacts;
    if (Object.keys(item).sort().join(",") !== "bodyStatus,cleanupStatus,primary,secondary,wipeStatus") return;
    for (const key of ["bodyStatus", "cleanupStatus", "wipeStatus"] as const)
        if (!["NOT_RECORDED", "PASSED", "FAILED"].includes(item[key])) return;
    if (
        item.bodyStatus === "NOT_RECORDED" &&
        (item.wipeStatus !== "NOT_RECORDED" || item.cleanupStatus !== "NOT_RECORDED")
    )
        return;
    if (item.wipeStatus === "NOT_RECORDED" && item.cleanupStatus !== "NOT_RECORDED") return;
    const primary =
        item.bodyStatus === "FAILED"
            ? "BODY"
            : item.wipeStatus === "FAILED"
              ? "WIPE"
              : item.cleanupStatus === "FAILED"
                ? "CLEANUP"
                : "NONE";
    const wipe = primary === "BODY" && item.wipeStatus === "FAILED";
    const cleanup = primary !== "CLEANUP" && item.cleanupStatus === "FAILED";
    const secondary = wipe && cleanup ? "WIPE_AND_CLEANUP" : wipe ? "WIPE" : cleanup ? "CLEANUP" : "NONE";
    if (item.primary !== primary || item.secondary !== secondary) return;
    return {
        bodyStatus: item.bodyStatus,
        cleanupStatus: item.cleanupStatus,
        wipeStatus: item.wipeStatus,
        primary,
        secondary,
    };
}

/**
 * The operation context accepts only the fixed dispatch table, caller-provided protocol verbs, and
 * already-returned exit and shape facts, and the command ordinal cannot be coerced from a string; a
 * body boundary locates only the last call before the assertion and is kept clearly separate from
 * controller or helper failure evidence.
 */
function operationContext(value: unknown): OperationContext | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const item = value as OperationContext;
    if (
        Object.keys(item).sort().join(",") !== "category,helperExit,operation,ordinal,provenance,shape,verb" ||
        !diagnosticOperations.includes(item.operation) ||
        !diagnosticVerbs.includes(item.verb) ||
        !Number.isInteger(item.ordinal) ||
        item.ordinal < 1 ||
        item.ordinal > 65535 ||
        ![...diagnosticFailures, "HELPER", "BODY"].includes(item.category) ||
        (item.helperExit !== "UNKNOWN" &&
            (!Number.isInteger(item.helperExit) || item.helperExit < 0 || item.helperExit > 255)) ||
        !responseShapes.includes(item.shape) ||
        !["CONTROLLER", "BODY_BOUNDARY"].includes(item.provenance) ||
        (item.provenance === "BODY_BOUNDARY") !== (item.category === "BODY") ||
        (item.operation !== "run" && item.verb !== "UNKNOWN") ||
        (item.operation !== "run" && (item.helperExit !== "UNKNOWN" || item.shape !== "UNKNOWN")) ||
        (item.category === "HELPER" && item.operation !== "run")
    )
        return;
    return {
        operation: item.operation,
        verb: item.verb,
        ordinal: item.ordinal,
        category: item.category,
        helperExit: item.helperExit,
        shape: item.shape,
        provenance: item.provenance,
    };
}

type DiagnosticSummary = {
    schemaVersion: 1;
    fixture: number;
    records: DiagnosticRecord[];
    rejected: boolean;
    incomplete: boolean;
    firstFailure: DiagnosticFailure | null;
    closeObserved: boolean;
    code: number | null;
    signal: (typeof diagnosticSignals)[number] | null;
    nodeCase?: DarwinCaseFacts;
    operationContext?: OperationContext;
};
const diagnosticPrefix = "VERIQ_D1_DIAGNOSTICS ";
const diagnosticByteLimit = 8192;
const diagnosticRecordLimit = 96;

/**
 * Operation diagnostics use a separate OP namespace with finite substages, and the field semantics
 * of legacy creation/cleanup stages are unchanged; a substage missing returned facts is still legal
 * and remains unknown, and only a numeric value already returned by the original call or a boolean
 * predicate already evaluated may enter the record.
 */
const nativeSeedStages = [
    "input",
    "account",
    "key",
    "policy",
    "trusted",
    "array",
    "access",
    "extra-trusted",
    "extra-array",
    "acl",
    "auth",
    "add",
    "helper-start",
    "helper-collect",
    "helper-frame",
    "helper-decode",
    "read",
    "read-type",
    "value",
    "snapshot-match",
    "snapshot-shape",
    "snapshot-item",
    "snapshot-access",
    "snapshot-export",
    "cipher-open",
    "cipher-stat",
    "cipher-read",
    "done",
];
const nativeDenialStages = [
    "baseline",
    "status-before",
    "helper-start",
    "event-before",
    "event-denied",
    "event-after",
    "helper-collect",
    "helper-frame",
    "status-after",
    "unchanged-guard",
    "read",
    "read-type",
    "snapshot-match",
    "snapshot-shape",
    "snapshot-item",
    "snapshot-access",
    "snapshot-export",
    "cipher-open",
    "cipher-stat",
    "cipher-read",
    "done",
];
const nativeStatusStages = [
    "trusted",
    "access",
    "extra-trusted",
    "acl",
    "auth",
    "add",
    "read",
    "snapshot-match",
    "snapshot-access",
    "status-before",
    "status-after",
];
const nativePredicateStages = [
    "input",
    "key",
    "policy",
    "extra-array",
    "helper-frame",
    "helper-decode",
    "read-type",
    "value",
    "snapshot-shape",
    "snapshot-item",
    "baseline",
    "unchanged-guard",
];
const nativeEventStages = ["event-before", "event-denied", "event-after"];

/**
 * Native operation records rebuild only declared fields and constrain stages and fact types item by
 * item, and entered and completed records may not carry values left over from the previous step;
 * event errno appears only together with an actual poll or read failure, and raw marker bytes and
 * helper-inferred exit codes never belong to this protocol.
 */
function nativeOperationRecord(item: Record<string, unknown>): DiagnosticRecord | undefined {
    if (
        Object.keys(item).some(
            (key) =>
                ![
                    "schemaVersion",
                    "stage",
                    "state",
                    "nativeOperation",
                    "substage",
                    "osStatus",
                    "errno",
                    "predicate",
                    "eventFailure",
                    "controllerExit",
                    "controllerReply",
                ].includes(key),
        ) ||
        item.schemaVersion !== 1 ||
        item.stage !== "OP" ||
        !["seed", "read-denial", "remove"].includes(item.nativeOperation as string) ||
        typeof item.substage !== "string" ||
        !(
            item.nativeOperation === "remove"
                ? ["input", "item-delete"]
                : item.nativeOperation === "seed"
                  ? nativeSeedStages
                  : nativeDenialStages
        ).includes(item.substage) ||
        !["entered", "passed", "failed"].includes(item.state as string)
    )
        return;
    const facts = ["osStatus", "errno", "predicate", "eventFailure", "controllerExit", "controllerReply"].filter(
        (key) => key in item,
    );
    // Removal facts bind only the first original delete call, neither the entry nor a pre-call failure
    // may carry status, and success must explicitly store the system zero value; a call stage with no
    // return value retains failure unknown, and fields from seed or read denial are not borrowed to
    // complete removal proof.
    if (item.nativeOperation === "remove") {
        if (facts.some((key) => key !== "osStatus")) return;
        if (
            "osStatus" in item &&
            (typeof item.osStatus !== "number" ||
                !Number.isInteger(item.osStatus) ||
                item.osStatus < -2147483648 ||
                item.osStatus > 2147483647)
        )
            return;
        if (item.substage === "input") {
            if (item.state === "passed" || facts.length) return;
        } else if (
            item.state === "entered" ||
            (item.state === "passed" && item.osStatus !== 0) ||
            (item.state === "failed" && item.osStatus === 0)
        )
            return;
        return {
            schemaVersion: 1,
            stage: "OP",
            state: item.state as DiagnosticRecord["state"],
            nativeOperation: "remove",
            substage: item.substage,
            ...("osStatus" in item ? { osStatus: item.osStatus as number } : {}),
        };
    }
    if (item.state === "entered") {
        if (item.substage !== (item.nativeOperation === "seed" ? "input" : "baseline") || facts.length) return;
    } else if (item.state === "passed") {
        if (item.substage !== "done" || facts.length) return;
    } else if (item.substage === "done") return;
    const safe: DiagnosticRecord = {
        schemaVersion: 1,
        stage: "OP",
        state: item.state as DiagnosticRecord["state"],
        nativeOperation: item.nativeOperation as "seed" | "read-denial",
        substage: item.substage,
    };
    for (const key of ["osStatus", "errno"] as const) {
        if (!(key in item)) continue;
        const value = item[key];
        if (
            typeof value !== "number" ||
            !Number.isInteger(value) ||
            value < (key === "errno" ? 0 : -2147483648) ||
            value > 2147483647
        )
            return;
        if (
            key === "osStatus"
                ? !nativeStatusStages.includes(item.substage)
                : !["cipher-open", "cipher-stat", "cipher-read", ...nativeEventStages].includes(item.substage)
        )
            return;
        safe[key] = value;
    }
    if ("predicate" in item) {
        if (typeof item.predicate !== "boolean" || !nativePredicateStages.includes(item.substage)) return;
        safe.predicate = item.predicate;
    }
    if ("eventFailure" in item) {
        if (
            !nativeEventStages.includes(item.substage) ||
            !["poll-error", "read-error", "eof", "marker", "deadline"].includes(item.eventFailure as string)
        )
            return;
        if (["poll-error", "read-error"].includes(item.eventFailure as string) !== "errno" in item) return;
        safe.eventFailure = item.eventFailure as NonNullable<DiagnosticRecord["eventFailure"]>;
    } else if (nativeEventStages.includes(item.substage) && "errno" in item) return;
    if ("controllerExit" in item || "controllerReply" in item) {
        if (
            item.substage !== "helper-frame" ||
            item.state !== "failed" ||
            (item.controllerExit !== "NON_NORMAL_OR_UNKNOWN" &&
                (typeof item.controllerExit !== "number" ||
                    !Number.isInteger(item.controllerExit) ||
                    item.controllerExit < 0 ||
                    item.controllerExit > 255)) ||
            !["EMPTY", "OK_FRAME_SHAPE", "KNOWN_V1_STATUS", "OTHER"].includes(item.controllerReply as string)
        )
            return;
        safe.controllerExit = item.controllerExit as NonNullable<DiagnosticRecord["controllerExit"]>;
        safe.controllerReply = item.controllerReply as NonNullable<DiagnosticRecord["controllerReply"]>;
    }
    return safe;
}

/**
 * Each fixture admits at most one entry and one terminal state for the first removal, and the
 * validation is used both for streaming filtering and for reviewing serialized reports; an entry
 * without a terminal state must still be marked incomplete, and a second call or duplicate terminal
 * state cannot impersonate supplemental facts of the same deletion.
 */
function validRemoveSequence(records: readonly DiagnosticRecord[]): boolean {
    const removes = records.filter((record) => record.stage === "OP" && record.nativeOperation === "remove");
    return (
        removes.length <= 2 &&
        (!removes.length || requirePresent(removes[0]).state === "entered") &&
        (removes.length < 2 || requirePresent(removes[1]).state !== "entered")
    );
}

/**
 * Private read evidence is rebuilt layer by layer from controller transport observation and helper
 * executed facts, and fields not executed before their stage remain absent; a complete shortcut
 * prefix must be true item by item, status integers do not accept coercion, and unknown transport
 * cannot masquerade as a system error or business success.
 */
function helperReadRecord(item: Record<string, unknown>): DiagnosticRecord | undefined {
    if (
        Object.keys(item).some(
            (key) =>
                !["schemaVersion", "stage", "state", "source", "read", "admission", "transport", "helper"].includes(
                    key,
                ),
        ) ||
        item.schemaVersion !== 1 ||
        item.stage !== "HR" ||
        item.state !== "observed" ||
        item.source !== "NATIVE_CONTROLLER" ||
        !["inspection", "denial"].includes(item.read as string) ||
        item.admission !== "FIRST" ||
        !["AVAILABLE", "MISSING", "REJECTED", "INCOMPLETE"].includes(item.transport as string)
    )
        return;
    const safe: DiagnosticRecord = {
        schemaVersion: 1,
        stage: "HR",
        state: "observed",
        source: "NATIVE_CONTROLLER",
        read: item.read as "inspection" | "denial",
        admission: "FIRST",
        transport: item.transport as NonNullable<DiagnosticRecord["transport"]>,
    };
    if (item.transport !== "AVAILABLE") return "helper" in item ? undefined : safe;
    if (!item.helper || typeof item.helper !== "object" || Array.isArray(item.helper)) return;
    const h = item.helper as Record<string, unknown>;
    const common = ["entry", "no-ui", "store", "status", "permission", "account", "dispatch"];
    const lookupFlow = "lookupStatus" in h || h.phase === "lookup";
    const phases = lookupFlow
        ? [
              "lookup",
              "array",
              "unique",
              ...(item.read === "inspection"
                  ? ["read", "data32", "encoding", "done"]
                  : ["before", "read", "after", "done"]),
          ]
        : item.read === "inspection"
          ? [...common, "read", "array", "unique", "data32", "encoding", "done"]
          : [...common, "channel", "before", "read", "after", "done"];
    if (h.source !== "TEST_HELPER" || typeof h.phase !== "string" || !phases.includes(h.phase)) return;
    const fields: string[] = [];
    // The new flow's array and unique facts come from the same metadata query, and unique simultaneously
    // contains type, exact service account, and reference guard; legacy records without a query slot keep
    // the original semantics, and new-flow query errors cannot be stuffed into the secret read status to
    // obtain a legal record.
    if (lookupFlow) {
        fields.push("lookupStatus");
        if (h.phase !== "lookup") {
            if (h.lookupStatus !== 0) return;
            const predicates = ["array", "unique"];
            const index = predicates.includes(h.phase) ? predicates.indexOf(h.phase) : 2;
            for (let n = 0; n < Math.min(index + 1, 2); n++) {
                const key = requirePresent(predicates[n]);
                if (n < index && h[key] !== true) return;
                if (key in h) fields.push(key);
                else if (n < index) return;
            }
        }
        if (item.read === "inspection" && ["read", "data32", "encoding", "done"].includes(h.phase)) {
            fields.push("readStatus");
            const predicates = ["data32", "encoding"];
            const index = h.phase === "done" ? 2 : predicates.indexOf(h.phase);
            if (index >= 0) {
                if (h.readStatus !== 0) return;
                for (let n = 0; n < Math.min(index + 1, 2); n++) {
                    const key = requirePresent(predicates[n]);
                    if (n < index && h[key] !== true) return;
                    if (key in h) fields.push(key);
                    else if (n < index) return;
                }
            }
        }
    }
    if (item.read === "inspection" && !lookupFlow) {
        if (["read", "array", "unique", "data32", "encoding", "done"].includes(h.phase)) fields.push("readStatus");
        const predicates = ["array", "unique", "data32", "encoding"];
        const index = h.phase === "done" ? 4 : predicates.indexOf(h.phase);
        if (index >= 0) {
            if (h.readStatus !== 0) return;
            for (let n = 0; n < Math.min(index + 1, 4); n++) {
                const key = requirePresent(predicates[n]);
                if (n < index && h[key] !== true) return;
                if (key in h) fields.push(key);
                else if (n < index) return;
            }
        }
    } else if (item.read === "denial") {
        if (["before", "read", "after", "done"].includes(h.phase)) fields.push("beforeStatus");
        if (["read", "after", "done"].includes(h.phase)) fields.push("readStatus");
        if (["after", "done"].includes(h.phase)) fields.push("afterStatus");
        if (h.phase === "done") fields.push("unlockedBefore", "unlockedAfter");
    }
    // When the current call has not yet returned, its status may be absent, but a status that has
    // entered the next step must exist; this distinction preserves the different facts of an exception
    // during the call and a failure after the original status returned, preventing any default zero from
    // becoming success.
    const optional =
        h.phase === "lookup"
            ? "lookupStatus"
            : h.phase === "read"
              ? "readStatus"
              : h.phase === "before"
                ? "beforeStatus"
                : h.phase === "after"
                  ? "afterStatus"
                  : undefined;
    if (Object.keys(h).some((key) => !["source", "phase", ...fields].includes(key))) return;
    const facts: Record<string, string | number | boolean> = {
        source: "TEST_HELPER",
        phase: h.phase,
    };
    for (const key of fields) {
        if (!(key in h)) {
            if (key === optional) continue;
            return;
        }
        const value = h[key];
        if (key.endsWith("Status")) {
            if (typeof value !== "number" || !Number.isInteger(value) || value < -2147483648 || value > 2147483647)
                return;
        } else if (typeof value !== "boolean") return;
        facts[key] = value as number | boolean;
    }
    if (
        (facts.unlockedBefore === true && facts.beforeStatus !== 0) ||
        (facts.unlockedAfter === true && facts.afterStatus !== 0)
    )
        return;
    safe.helper = facts;
    return safe;
}

/**
 * Field validation first rejects all undeclared properties and then rebuilds an ordered safe record,
 * preventing a deserialized object from carrying private information; system status accepts only
 * signed thirty-two-bit integers, errno only nonnegative integers, and boolean facts do not accept
 * numeric substitutes.
 */
function diagnosticRecord(value: unknown): DiagnosticRecord | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const item = value as Record<string, unknown>;
    if (item.stage === "OP") return nativeOperationRecord(item);
    if (item.stage === "HR") return helperReadRecord(item);
    if (
        Object.keys(item).some(
            (key) =>
                ![
                    "schemaVersion",
                    "stage",
                    "state",
                    "osStatus",
                    "errno",
                    "created",
                    "storeReferencePresent",
                    "regularFile",
                    "ownerMatches",
                    "privateMode",
                ].includes(key),
        ) ||
        item.schemaVersion !== 1 ||
        !diagnosticStages.includes(item.stage as (typeof diagnosticStages)[number]) ||
        !["entered", "passed", "failed"].includes(item.state as string)
    )
        return;
    const safe: DiagnosticRecord = {
        schemaVersion: 1,
        stage: item.stage as DiagnosticRecord["stage"],
        state: item.state as DiagnosticRecord["state"],
    };
    for (const key of ["osStatus", "errno"] as const) {
        if (!(key in item)) continue;
        const number = item[key];
        if (
            typeof number !== "number" ||
            !Number.isInteger(number) ||
            number < (key === "errno" ? 0 : -2147483648) ||
            number > 2147483647
        )
            return;
        safe[key] = number;
    }
    for (const key of ["created", "storeReferencePresent", "regularFile", "ownerMatches", "privateMode"] as const) {
        if (!(key in item)) continue;
        if (typeof item[key] !== "boolean") return;
        safe[key] = item[key];
    }
    /**
     * The three file facts may form only the terminal-state prefix reachable by the original
     * short-circuit chain, a failure must end with an actually evaluated false value and success must be
     * all true; when legacy records lack all of them, unknown is retained, and a failed call with errno
     * cannot simultaneously claim later predicates were evaluated.
     */
    if (["regularFile", "ownerMatches", "privateMode"].some((key) => key in item)) {
        if (safe.stage !== "KEYCHAIN_STAT" || safe.state === "entered" || "errno" in item) return;
        if (safe.regularFile === false) {
            if ("ownerMatches" in item || "privateMode" in item || safe.state !== "failed") return;
        } else if (safe.regularFile === true && safe.ownerMatches === false) {
            if ("privateMode" in item || safe.state !== "failed") return;
        } else if (safe.regularFile === true && safe.ownerMatches === true) {
            if (safe.privateMode !== (safe.state === "passed")) return;
        } else return;
    }
    return safe;
}

/**
 * Each fixture's streaming filter retains only validated records, and the single-line raw buffer is
 * fixed at five hundred twelve bytes and overwritten after consumption; the budget includes summary
 * reserve, and after the byte or record limit is reached input continues to be drained but no records
 * are accepted, nor is the controller result changed.
 */
export function createDarwinDiagnosticFilter() {
    const records: DiagnosticRecord[] = [];
    const admittedReads = new Set<string>();
    const pending = Buffer.alloc(512);
    let length = 0,
        dropping = false,
        stopped = false,
        retainedBytes = 512;
    let rejected = false,
        incomplete = false,
        firstFailure: DiagnosticFailure | null = null;
    let closeObserved = false,
        code: number | null = null,
        signal: DiagnosticSummary["signal"] = null;
    let nodeCase: DarwinCaseFacts | undefined;
    let firstOperation: OperationContext | undefined;
    let current: Omit<OperationContext, "category" | "provenance"> | undefined;
    let commandOrdinal = 0;
    let metadataStopped = false;
    const rejectMetadata = () => {
        rejected = true;
        incomplete = true;
        metadataStopped = true;
    };
    const capture = (category: OperationContext["category"], provenance: OperationContext["provenance"]) => {
        if (!metadataStopped && current && !firstOperation) firstOperation = { ...current, category, provenance };
    };
    return {
        /**
         * The command context is recorded after the actual queue completes, and invalid values and
         * exhausted ordinals stop only metadata admission without blocking real operations; fixed verbs are
         * provided by the known caller, and profile, version, key, or arbitrary request fields are never
         * extracted from a frame into diagnostics.
         */
        operation(operation: string, verb: string) {
            if (metadataStopped) return;
            if (
                !diagnosticOperations.includes(operation as OperationContext["operation"]) ||
                !diagnosticVerbs.includes(verb as OperationContext["verb"]) ||
                commandOrdinal >= 65535 ||
                (operation !== "run" && verb !== "UNKNOWN")
            ) {
                rejectMetadata();
                return;
            }
            current = {
                operation: operation as OperationContext["operation"],
                verb: verb as OperationContext["verb"],
                ordinal: ++commandOrdinal,
                helperExit: "UNKNOWN",
                shape: "UNKNOWN",
            };
        },
        /**
         * Helper facts come only from an already-returned controller envelope and the actual reply
         * verification result, and a missing exit code is never guessed as nonzero; expected fault recovery
         * may pass a valid condition, and a legal domain refusal is not treated as a protocol failure that
         * overwrites the later body assertion boundary.
         */
        helper(code: unknown, shape: string, valid: boolean) {
            if (metadataStopped || !current) return;
            if (
                current.operation !== "run" ||
                (code !== "UNKNOWN" &&
                    (typeof code !== "number" || !Number.isInteger(code) || code < 0 || code > 255)) ||
                !responseShapes.includes(shape as OperationContext["shape"]) ||
                typeof valid !== "boolean"
            ) {
                rejectMetadata();
                return;
            }
            current.helperExit = code as number | "UNKNOWN";
            current.shape = shape as OperationContext["shape"];
            if (!valid) capture("HELPER", "CONTROLLER");
        },
        /**
         * Test settlement writes status through an independent Node source, and a body failure freezes the
         * last boundary only when no original operation failure exists yet; a hostile accessor or observation
         * classification exception only marks incompleteness and must not replace the caller's original
         * error or turn a later cleanup refusal into the earliest cause.
         */
        nodeCase(value: DarwinCaseFacts) {
            if (metadataStopped) return;
            try {
                const safe = caseFacts(value);
                if (!safe) {
                    rejectMetadata();
                    return;
                }
                nodeCase = safe;
                if (safe.bodyStatus === "FAILED") capture("BODY", "BODY_BOUNDARY");
            } catch {
                rejectMetadata();
            }
        },
        /**
         * Raw chunks enter the finite line buffer byte by byte, and cross-chunk newlines and invalid
         * encoding use the same validation path; an oversized line is dropped directly until the next
         * newline, and once the overall limit is reached admission stops, with the caller-delivered raw chunk
         * overwritten finally regardless of the parse result.
         */
        push(bytes: Buffer) {
            try {
                for (const byte of bytes) {
                    if (stopped) continue;
                    if (byte !== 10) {
                        if (!dropping && length < pending.length) pending[length++] = byte;
                        else {
                            dropping = true;
                            rejected = true;
                            pending.fill(0);
                            length = 0;
                        }
                        continue;
                    }
                    if (!dropping) {
                        try {
                            const item = diagnosticRecord(
                                JSON.parse(
                                    new TextDecoder("utf-8", { fatal: true }).decode(pending.subarray(0, length)),
                                ),
                            );
                            if (
                                !item ||
                                (item.stage === "HR" && admittedReads.has(requirePresent(item.read))) ||
                                (item.nativeOperation === "remove" && !validRemoveSequence([...records, item]))
                            )
                                rejected = true;
                            else {
                                const size = Buffer.byteLength(JSON.stringify(item)) + 1;
                                if (
                                    records.length >= diagnosticRecordLimit ||
                                    retainedBytes + size > diagnosticByteLimit
                                ) {
                                    stopped = true;
                                    incomplete = true;
                                } else {
                                    if (item.stage === "HR") {
                                        admittedReads.add(requirePresent(item.read));
                                        incomplete ||= item.transport !== "AVAILABLE";
                                    }
                                    records.push(item);
                                    retainedBytes += size;
                                }
                            }
                        } catch {
                            rejected = true;
                        }
                    }
                    pending.fill(0);
                    length = 0;
                    dropping = false;
                }
            } finally {
                bytes.fill(0);
            }
        },
        /**
         * Once the first fixed failure category appears it is no longer overwritten by exit or cleanup
         * errors, and unknown input only reduces observation completeness without becoming log text; this
         * method triggers no kill, retry, or protocol reply, and does not modify the caller's existing error
         * object or throw timing.
         */
        fail(reason: DiagnosticFailure) {
            if (diagnosticFailures.includes(reason)) {
                firstFailure ??= reason;
                capture(reason, "CONTROLLER");
            } else rejected = true;
        },
        /**
         * Exit facts are written only in the real child close callback, and an unrecorded status remains
         * empty rather than assuming success; exit signals map to a finite set, other signals retain only the
         * static OTHER marker, and keychain cleanup completion cannot be inferred from any exit status.
         */
        close(exitCode: number | null, exitSignal: string | null) {
            closeObserved = true;
            code =
                Number.isInteger(exitCode) && exitCode !== null && exitCode >= 0 && exitCode <= 255 ? exitCode : null;
            signal =
                exitSignal === null
                    ? null
                    : diagnosticSignals.includes(exitSignal as NonNullable<DiagnosticSummary["signal"]>)
                      ? (exitSignal as DiagnosticSummary["signal"])
                      : "OTHER";
        },
        /**
         * The summary is generated after the original finite exit settlement, and unclosed stages, residual
         * half lines, and any truncation are retained as incomplete observations; the return value copies
         * validated records and overwrites the raw buffer, and late chunks continue to be drained afterward
         * without filling late information into an existing cleanup success.
         */
        finish(fixture: number): DiagnosticSummary {
            const entered = new Set<string>();
            for (const record of records) {
                const boundary = record.stage === "OP" ? `OP:${record.nativeOperation}` : record.stage;
                if (record.state === "entered") entered.add(boundary);
                else entered.delete(boundary);
            }
            incomplete ||=
                entered.size !== 0 ||
                length !== 0 ||
                dropping ||
                rejected ||
                !closeObserved ||
                records.length === 0 ||
                records.at(-1)?.state === "entered";
            pending.fill(0);
            length = 0;
            stopped = true;
            const summary: DiagnosticSummary = {
                schemaVersion: 1,
                fixture,
                records: records.map((item) => ({ ...item })),
                rejected,
                incomplete,
                firstFailure,
                closeObserved,
                code,
                signal,
                ...(nodeCase ? { nodeCase: { ...nodeCase } } : {}),
                ...(firstOperation ? { operationContext: { ...firstOperation } } : {}),
            };
            if (Buffer.byteLength(JSON.stringify({ ...summary, records: [] })) > 512) {
                delete summary.nodeCase;
                delete summary.operationContext;
                summary.rejected = true;
                summary.incomplete = true;
            }
            return summary;
        },
    };
}

/**
 * The workflow consumes only the fixture's converged summary and reuses the same field validation,
 * and diagnostic lines are removed from the raw TAP log and kept only in the report; at most two
 * distinct ordinals and sixteen KiB, illegal or truncated candidates are not echoed, and the original
 * test failure and cleanup inference remain independent.
 */
export function collectDarwinDiagnostics(streams: Buffer[]) {
    const fixtures: DiagnosticSummary[] = [];
    let rejected = false;
    const outputs = streams.map((bytes) => {
        const lines: string[] = [];
        try {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            for (const line of text.split(/(?<=\n)/)) {
                if (!line.includes("VERIQ_D1_DIAGNOSTICS")) {
                    lines.push(line);
                    continue;
                }
                try {
                    const raw = line.startsWith("# ") ? line.slice(2) : line;
                    if (!raw.startsWith(diagnosticPrefix) || !raw.endsWith("\n")) throw new Error();
                    const encoded = raw.slice(diagnosticPrefix.length, -1);
                    if (Buffer.byteLength(encoded) > diagnosticByteLimit) throw new Error();
                    const item = JSON.parse(encoded) as DiagnosticSummary;
                    if (
                        !item ||
                        Array.isArray(item) ||
                        Object.keys(item)
                            .filter((key) => !["nodeCase", "operationContext"].includes(key))
                            .sort()
                            .join(",") !==
                            "closeObserved,code,firstFailure,fixture,incomplete,records,rejected,schemaVersion,signa" +
                                "l" ||
                        item.schemaVersion !== 1 ||
                        ![1, 2].includes(item.fixture) ||
                        fixtures.some((prior) => prior.fixture === item.fixture) ||
                        typeof item.rejected !== "boolean" ||
                        typeof item.incomplete !== "boolean" ||
                        typeof item.closeObserved !== "boolean" ||
                        (item.firstFailure !== null && !diagnosticFailures.includes(item.firstFailure)) ||
                        (item.code !== null && (!Number.isInteger(item.code) || item.code < 0 || item.code > 255)) ||
                        (item.signal !== null && !diagnosticSignals.includes(item.signal)) ||
                        !Array.isArray(item.records) ||
                        item.records.length > diagnosticRecordLimit
                    )
                        throw new Error();
                    const node = "nodeCase" in item ? caseFacts(item.nodeCase) : undefined;
                    const context = "operationContext" in item ? operationContext(item.operationContext) : undefined;
                    if (
                        ("nodeCase" in item && !node) ||
                        ("operationContext" in item && !context) ||
                        (context?.provenance === "BODY_BOUNDARY" && node?.bodyStatus !== "FAILED")
                    )
                        throw new Error();
                    const records = item.records.map(diagnosticRecord);
                    if (records.some((record) => !record)) throw new Error();
                    if (
                        !validRemoveSequence(records as DiagnosticRecord[]) ||
                        (records.filter((record) => record?.nativeOperation === "remove").length === 1 &&
                            !item.incomplete)
                    )
                        throw new Error();
                    const reads = records.filter((record) => record?.stage === "HR");
                    if (
                        new Set(reads.map((record) => requirePresent(record).read)).size !== reads.length ||
                        (reads.some((record) => requirePresent(record).transport !== "AVAILABLE") && !item.incomplete)
                    )
                        throw new Error();
                    const safe: DiagnosticSummary = {
                        schemaVersion: 1,
                        fixture: item.fixture,
                        records: records as DiagnosticRecord[],
                        rejected: item.rejected,
                        incomplete: item.incomplete,
                        firstFailure: item.firstFailure,
                        closeObserved: item.closeObserved,
                        code: item.code,
                        signal: item.signal,
                        ...(node ? { nodeCase: node } : {}),
                        ...(context ? { operationContext: context } : {}),
                    };
                    if (Buffer.byteLength(JSON.stringify({ ...safe, records: [] })) > 512) throw new Error();
                    if (Buffer.byteLength(JSON.stringify([...fixtures, safe])) > 16384) throw new Error();
                    fixtures.push(safe);
                } catch {
                    rejected = true;
                }
            }
        } catch {
            rejected = true;
            lines.length = 0;
        } finally {
            bytes.fill(0);
        }
        return Buffer.from(lines.join(""));
    });
    return { outputs, fixtures, rejected };
}
let diagnosticOrdinal = 0;

/**
 * The dedicated controller is started from an operator-configured session declaration and rechecks
 * the real UID, login name, and security session at the native layer; the declaration file contains
 * no password or key, the password is generated inside the controller from the system random source,
 * and create/delete preference side effects may occur only in that disposable account.
 */
export async function dedicatedFixture() {
    requireMac();
    const configPath = process.env.VERIQ_D1_DISPOSABLE_SESSION;
    if (!configPath) throw new Error("DARWIN_VAULT_DISPOSABLE_SESSION_REQUIRED");
    const info = await lstat(configPath);
    if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.size > 4096 ||
        info.uid !== requirePresent(process.getuid)() ||
        info.mode & 0o077
    )
        throw new Error("DARWIN_VAULT_SESSION_CONFIG_INVALID");
    const attestation: unknown = JSON.parse(await readFile(configPath, "utf8"));
    const child = spawn(nativePaths.controller, [], {
        env: { PATH: "/usr/bin:/bin" },
        stdio: ["pipe", "pipe", "pipe"],
    });
    const diagnostics = createDarwinDiagnosticFilter();
    const ordinal = ++diagnosticOrdinal;
    let emitted = false;
    let settling = false;
    /**
     * Diagnostic output is deferred until the original controller's bounded exit settlement, avoiding
     * an early stdout refusal that misses already-queued stderr stages; only two fixed ordinals may be
     * exported, and serialization or observation output failure cannot replace the original
     * SESSION_REFUSED or cleanup failure.
     */
    const emitDiagnostics = () => {
        if (emitted || ordinal > 2) return;
        emitted = true;
        try {
            console.error(diagnosticPrefix + JSON.stringify(diagnostics.finish(ordinal)));
        } catch {}
    };
    let pending = Buffer.alloc(0),
        sequence = Promise.resolve(),
        closed = false;
    let receive: ((value: Record<string, unknown>) => void) | undefined;
    let failure: ((error: Error) => void) | undefined;
    const exited = new Promise<void>((resolve) =>
        child.once("close", (code, signal) => {
            diagnostics.close(code, signal);
            if (failure) diagnostics.fail("CLOSED");
            closed = true;
            failure?.(new Error("DARWIN_VAULT_CONTROLLER_EXITED"));
            resolve();
        }),
    );
    /**
     * Controller errors must also wait for a real close before being returned to the caller, and the
     * at-most-one-second exit verification and five-second request deadline are measured separately; if
     * the verification deadline passes, an explicit unknown result is retained, and an already-issued kill
     * is not treated as both the controller and its own storage having completed cleanup.
     */
    const confirmedExit = async () => {
        if (closed) return;
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                diagnostics.fail("EXIT_UNCONFIRMED");
                reject(new Error("DARWIN_VAULT_CONTROLLER_EXIT_UNCONFIRMED"));
            }, 1000);
            void exited.then(() => {
                clearTimeout(timer);
                resolve();
            });
        });
    };
    child.on("error", () => {
        diagnostics.fail("PROCESS_ERROR");
        failure?.(new Error("DARWIN_VAULT_CONTROLLER_FAILED"));
    });
    child.stdin.on("error", () => {});
    child.stderr.on("data", (bytes: Buffer) => diagnostics.push(bytes));
    child.stdout.on("data", (bytes: Buffer) => {
        if (pending.length + bytes.length > 8192) {
            diagnostics.fail("PROTOCOL");
            bytes.fill(0);
            child.kill("SIGKILL");
            return;
        }
        const next = Buffer.concat([pending, bytes]);
        pending.fill(0);
        bytes.fill(0);
        pending = next;
        const newline = pending.indexOf(10);
        if (newline < 0) return;
        try {
            const reply: unknown = JSON.parse(pending.subarray(0, newline).toString("utf8"));
            if (!reply || typeof reply !== "object" || Array.isArray(reply) || newline !== pending.length - 1)
                throw new Error();
            pending.fill(0);
            pending = Buffer.alloc(0);
            receive?.(reply as Record<string, unknown>);
        } catch {
            diagnostics.fail("PROTOCOL");
            child.kill("SIGKILL");
        }
    });
    const command = async (
        operation: string,
        fields: object = {},
        verb: OperationContext["verb"] = "UNKNOWN",
    ): Promise<Record<string, unknown>> => {
        const frame = (fields as { frame?: unknown }).frame;
        const mutation =
            operation === "race" ||
            (operation === "run" && typeof frame === "string" && /^V1 (set|delete) /.test(frame));
        let complete!: () => void;
        const prior = sequence;
        sequence = new Promise<void>((resolve) => {
            complete = resolve;
        });
        await prior;
        diagnostics.operation(operation, verb);
        try {
            if (closed) {
                diagnostics.fail("CLOSED");
                throw new Error("DARWIN_VAULT_CONTROLLER_CLOSED");
            }
            return await new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    diagnostics.fail("DEADLINE");
                    child.kill("SIGKILL");
                    reject(new Error("DARWIN_VAULT_CONTROLLER_DEADLINE"));
                }, 5000);
                failure = (error) => {
                    clearTimeout(timer);
                    reject(error);
                };
                receive = (value) => {
                    clearTimeout(timer);
                    receive = undefined;
                    failure = undefined;
                    if (value.ok !== true) {
                        diagnostics.fail("REFUSED");
                        reject(new Error("DARWIN_VAULT_CONTROLLER_REFUSED"));
                    } else resolve(value);
                };
                child.stdin.write(JSON.stringify({ operation, ...fields }) + "\n");
            });
        } catch {
            if (!closed) child.kill("SIGKILL");
            pending.fill(0);
            await confirmedExit();
            throw new Error(
                mutation ? "DARWIN_VAULT_MUTATION_UNCONFIRMED" : "DARWIN_VAULT_CONTROLLER_OPERATION_FAILED",
            );
        } finally {
            complete();
        }
    };
    try {
        await command("create", { attestation });
    } catch {
        child.kill("SIGKILL");
        try {
            await confirmedExit();
        } finally {
            emitDiagnostics();
        }
        throw new Error("DARWIN_VAULT_SESSION_REFUSED");
    }
    const call = async (operation: string, profile: string, version: string, key?: Buffer, fault?: string) => {
        const reply = await command(
            "run",
            {
                frame: `V1 ${operation} ${profile} ${version}${key ? " " + key.toString("base64url") : ""}\n`,
                fault,
            },
            operation === "get" ? "GET" : operation === "set" ? "SET" : operation === "delete" ? "DELETE" : "UNKNOWN",
        );
        if (
            reply.exitConfirmed !== true ||
            typeof reply.response !== "string" ||
            typeof reply.code !== "number" ||
            reply.response.length > 512
        ) {
            diagnostics.helper(
                typeof reply.code === "number" && Number.isInteger(reply.code) && reply.code >= 0 && reply.code <= 255
                    ? reply.code
                    : "UNKNOWN",
                reply.response === "" ? "EMPTY" : "UNKNOWN",
                false,
            );
            throw new Error("DARWIN_VAULT_EXIT_UNCONFIRMED");
        }
        diagnostics.helper(
            reply.code,
            reply.response === "" ? "EMPTY" : "UNKNOWN",
            fault !== undefined || reply.code === 0,
        );
        return {
            exitConfirmed: true,
            code: reply.code,
            bytes: Buffer.from(reply.response, "ascii"),
        };
    };
    const cleanup = async () => {
        try {
            await command("cleanup");
            child.stdin.end();
            await confirmedExit();
        } finally {
            try {
                pending.fill(0);
                if (!closed) {
                    child.kill("SIGKILL");
                    await confirmedExit();
                }
            } finally {
                if (!settling) emitDiagnostics();
            }
        }
    };
    return {
        /**
         * The dedicated test first preserves the body outcome through the same portable settler and then
         * wipes the original buffers one by one and cleans up, with only diagnostic export deferred until
         * settlement completes; the actual cleanup function's command, termination, deadline, and exit
         * confirmation keep their original order, and the failure object goes back to the original test
         * reporter.
         */
        async settle(body: () => Promise<void>, wipes: (() => void)[]) {
            settling = true;
            try {
                await settleDarwinCase(body, wipes, cleanup, (facts) => diagnostics.nodeCase(facts));
            } finally {
                settling = false;
                emitDiagnostics();
            }
        },
        /**
         * A normal status call allows only an existing V1 fixed-status reply and requires the native
         * process to have exited normally, and any read reply containing a key must not enter this parser;
         * the raw pipe buffer is overwritten before returning or throwing, so test assertions can only obtain
         * a status string that leaks no material.
         */
        async status(operation: string, profile: string, version: string, key?: Buffer) {
            const result = await call(operation, profile, version, key);
            try {
                const match = /^V1 (ok|missing|failed|locked|unavailable|mutation-unconfirmed)\n$/.exec(
                    result.bytes.toString("ascii"),
                );
                diagnostics.helper(
                    result.code,
                    result.bytes.length === 0 ? "EMPTY" : match ? "PARSED_V1" : "INVALID",
                    result.code === 0 && !!match,
                );
                if (result.code !== 0 || !match) {
                    if (operation === "set" || operation === "delete") return "mutation-unconfirmed";
                    throw new Error("DARWIN_VAULT_RESPONSE_INVALID");
                }
                return match[1];
            } finally {
                result.bytes.fill(0);
            }
        },
        /**
         * Exact-version reads are completed through a new real helper process and compared in memory with
         * the expected canonical thirty-two-byte V1 encoding; the actual reply and expected buffer are both
         * overwritten in finally, and failure returns only a boolean so the assertion framework does not
         * print the byte difference of the two keys.
         */
        async matches(profile: string, version: string, key: Buffer) {
            const result = await call("get", profile, version);
            const expected = Buffer.from(`V1 ok ${key.toString("base64url")}\n`);
            try {
                const matched = result.bytes.equals(expected);
                diagnostics.helper(
                    result.code,
                    result.bytes.length === 0 ? "EMPTY" : matched ? "PARSED_V1" : "UNKNOWN",
                    result.code === 0 && result.bytes.length !== 0,
                );
                return result.code === 0 && matched;
            } finally {
                result.bytes.fill(0);
                expected.fill(0);
            }
        },
        /**
         * Test management operations are handed only to a fixed controller that has completed the session
         * declaration, and the caller cannot choose an arbitrary executable or keychain path; the method
         * waits for the operation's explicit result, and the controller performs the actual lock or unlock
         * rather than TypeScript simulating a lock flag.
         */
        async control(operation: string, fields: object = {}) {
            await command(operation, fields);
        },
        /**
         * Two real helpers start simultaneously inside the controller and stop at a confirmed-missing write
         * boundary, and the test requires the real system to return one addition and one duplicate; the return
         * value contains only counts, booleans, and exit facts, does not mistake queued serial calls for a
         * race, and outputs neither key body.
         */
        async race(profile: string, version: string, first: Buffer, second: Buffer) {
            const reply = await command("race", {
                profile,
                version,
                keys: [first.toString("base64url"), second.toString("base64url")],
            });
            return (
                reply.absent === 2 &&
                reply.added === 1 &&
                reply.duplicate === 1 &&
                reply.exited === 2 &&
                reply.outcomes === true &&
                reply.readback === true
            );
        },
        /**
         * An unchanged proof requires three independent results to all hold: the controller actually
         * re-reads the target material, public ACL, and non-secret attributes; any unreadable or mismatched
         * result is not downgraded to the primary ciphertext file being unchanged; the caller receives only a
         * boolean combination, and underlying material and permission subjects stay on the private channel.
         */
        async unchanged(profile: string, version: string) {
            const reply = await command("unchanged", {
                profile,
                version,
            });
            return reply.valueUnchanged === true && reply.aclUnchanged === true && reply.attributesUnchanged === true;
        },
        /**
         * The independent system denial check requires the denied helper to actually attempt a secret read
         * and observe its own before/after unlock, and the controller separately verifies the real status and
         * that the value, ACL, and attributes are unchanged; all facts and the normal exit must hold, and
         * missing fields or any error cannot be treated as policy denial with existing coverage.
         */
        async readDenial(profile: string, version: string) {
            const reply = await command("read-denial", { profile, version });
            return [
                "readAttempted",
                "osDenied",
                "helperUnlockedBefore",
                "helperUnlockedAfter",
                "controllerUnlockedBefore",
                "controllerUnlockedAfter",
                "exitConfirmed",
                "classifiedFailed",
                "valueUnchanged",
                "aclUnchanged",
                "attributesUnchanged",
            ].every((field) => reply[field] === true);
        },
        /**
         * Test faults kill the helper after the system add and delete return respectively, and the caller
         * first confirms there is no deterministic success reply and the process really exited, then checks
         * read-only with the same profile and version; add reads back the original material and delete reads
         * back missing, and neither result may be inferred from the death itself or replayed automatically.
         */
        async uncertainRecovery(profile: string, version: string, key: Buffer) {
            const result = await call("set", profile, version, key, "after-add");
            const uncertain = result.code !== 0 && result.bytes.length === 0;
            result.bytes.fill(0);
            const recovered = await call("get", profile, version);
            const expected = Buffer.from(`V1 ok ${key.toString("base64url")}\n`);
            let verified: boolean;
            try {
                verified = uncertain && recovered.code === 0 && recovered.bytes.equals(expected);
            } finally {
                expected.fill(0);
                recovered.bytes.fill(0);
            }
            if (!verified) return false;
            const deletion = await call("delete", profile, version, undefined, "after-delete");
            const deletionUncertain = deletion.code !== 0 && deletion.bytes.length === 0;
            deletion.bytes.fill(0);
            const missing = await call("get", profile, version);
            try {
                return deletionUncertain && missing.code === 0 && missing.bytes.equals(Buffer.from("V1 missing\n"));
            } finally {
                missing.bytes.fill(0);
            }
        },
        /**
         * Fixture cleanup requires the controller to explicitly complete deletion of its own storage and
         * close its own process, and the error path also overwrites accumulated private responses and verifies
         * the actual exit within bounds; if the kernel does not confirm exit, an unknown cleanup error is
         * thrown rather than letting the end of finally be mistaken for restored system state.
         */
        cleanup,
    };
}
