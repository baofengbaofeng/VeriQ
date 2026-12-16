export {
    localRetentionDefaults,
    parseLocalRetentionCommand,
    type LocalRetentionCommand,
} from "@veriq/runtime/local-retention";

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
