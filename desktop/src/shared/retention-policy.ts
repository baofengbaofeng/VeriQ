export {
    localRetentionDefaults,
    parseLocalRetentionCommand,
    type LocalRetentionCommand,
} from "@veriq/runtime/local-retention";

/**
 * 本机维护结果只包含实际有界计数与后续批次提示，renderer 不接受后端附带任意文件路径或原始异常作为展示材料；retained 表
 * 示未满足年龄、上传或停止条件的候选，不能用零退休推断没有缓存或报告。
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
 * 返回值也要做有限结构核验后再进入用户结果表，协议失败不能用空计数假装维护成功；这个校验发生在持久操作之后，因此失败提
 * 示必须保留不确定性，不能向用户承诺原生操作已经撤销。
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
