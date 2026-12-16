/**
 * The desktop retention command contains only the current workspace identifier, bounded numbers of days, and batch
 * budgets, and cannot carry a profile root, file names, or cleanup paths; main before native confirmation and the
 * Agent before calling the real maintainer reuse the same parsing rules, and static types do not replace actual
 * parameter checks.
 */
export interface LocalRetentionCommand {
    operation: "pruneCache";
    workspaceId: string;
    metadataDays: number;
    bundleDays: number;
    rawSuccessDays: number;
    rawFailureDays: number;
    batchSize: number;
}

/**
 * The default retention policy matches the existing business conventions of the local maintainer, ages successful and
 * failed raw evidence separately, and keeps a longer window for failures; the defaults are only interactive initial
 * values, while the actual expiry, stop proof, and unreturned-data protection are still decided by the standalone
 * Rust Agent's persistent maintenance transaction.
 */
export const localRetentionDefaults = Object.freeze({
    metadataDays: 90,
    bundleDays: 14,
    rawSuccessDays: 14,
    rawFailureDays: 30,
    batchSize: 50,
});

/**
 * Every budget requires a safe integer, days are limited from one to three thousand six hundred fifty, and the batch
 * is at most one hundred; unknown fields are rejected directly rather than silently passing through the underlying
 * filesystem capabilities; the workspace must still match word for word between the background and the current real
 * selection, and a valid UUID does not constitute cross-space authorization.
 */
export function parseLocalRetentionCommand(input: unknown): LocalRetentionCommand {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("LOCAL_RETENTION_INPUT_INVALID");
    const value = input as Record<string, unknown>;
    const keys = ["operation", "workspaceId", ...Object.keys(localRetentionDefaults)];
    if (
        Object.keys(value).length !== keys.length ||
        keys.some((key) => !Object.hasOwn(value, key)) ||
        value.operation !== "pruneCache" ||
        typeof value.workspaceId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.workspaceId)
    )
        throw new Error("LOCAL_RETENTION_INPUT_INVALID");
    for (const name of Object.keys(localRetentionDefaults)) {
        const number = value[name];
        if (
            typeof number !== "number" ||
            !Number.isSafeInteger(number) ||
            number < 1 ||
            number > (name === "batchSize" ? 100 : 3650)
        )
            throw new Error("LOCAL_RETENTION_INPUT_INVALID");
    }
    return {
        operation: "pruneCache",
        workspaceId: value.workspaceId,
        metadataDays: value.metadataDays as number,
        bundleDays: value.bundleDays as number,
        rawSuccessDays: value.rawSuccessDays as number,
        rawFailureDays: value.rawFailureDays as number,
        batchSize: value.batchSize as number,
    };
}

/**
 * Local maintenance results contain only actual bounded counters and a next-batch hint; the renderer does not accept
 * arbitrary file paths or raw exceptions from the backend as display material. retained means candidates that did not
 * meet the age, upload, or stop conditions, and zero retirements cannot imply there are no caches or reports.
 */
export interface LocalRetentionOutcome {
    examinedRuns: number;
    rawRetiredRuns: number;
    metadataRetiredRuns: number;
    bundlesRetired: number;
    retained: number;
    hasMore: boolean;
}

/**
 * Return values also undergo bounded structural verification before entering the user result table, and a protocol
 * failure cannot use empty counters to pretend maintenance succeeded. This check happens after persistent operations,
 * so a failure message must preserve uncertainty and cannot promise the user that native operations were rolled back.
 */
export function parseLocalRetentionOutcome(input: unknown): LocalRetentionOutcome {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("LOCAL_RETENTION_RESULT_INVALID");
    const value = input as Record<string, unknown>;
    const counters = ["examinedRuns", "rawRetiredRuns", "metadataRetiredRuns", "bundlesRetired", "retained"];
    if (
        Object.keys(value).length !== counters.length + 1 ||
        Object.keys(value).some((key) => ![...counters, "hasMore"].includes(key)) ||
        !Object.hasOwn(value, "hasMore") ||
        typeof value.hasMore !== "boolean"
    )
        throw new Error("LOCAL_RETENTION_RESULT_INVALID");
    for (const name of counters) {
        const count = value[name];
        if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
            throw new Error("LOCAL_RETENTION_RESULT_INVALID");
    }
    return {
        examinedRuns: value.examinedRuns as number,
        rawRetiredRuns: value.rawRetiredRuns as number,
        metadataRetiredRuns: value.metadataRetiredRuns as number,
        bundlesRetired: value.bundlesRetired as number,
        retained: value.retained as number,
        hasMore: value.hasMore,
    };
}
