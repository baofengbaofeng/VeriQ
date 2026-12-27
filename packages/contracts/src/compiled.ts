/**
 * This file defines the immutable structure of compiled cases/steps/assertions: it preserves source paths and
 * display sourceId for shared use by execution and reporting (compiled).
 */

import type { AssertionV1, StepV1, CaseDslV1, JsonValue } from "./types.generated.js";
/**
 * Public interface CompiledAssertion represents an expanded immutable assertion: includes the source path,
 * optional sourceId, and parameter rows: excludes the template type.
 */
export interface CompiledAssertion {
    assertion: Exclude<
        AssertionV1,
        {
            type: "template";
        }
    >;
    sourcePath: string;
    /**
     * Reports can use this field to display the assertion's identifier in the original DSL; historical
     * compilation plans may omit it and still retain an independent source path.
     */
    sourceId?: string;
    parameters: Record<string, JsonValue>[];
}
/**
 * Public interface CompiledStep represents a compiled step tree node: includes before/after assertions,
 * response assertions, and optional child steps (CompiledStep).
 */
export interface CompiledStep {
    step: StepV1;
    sourcePath: string;
    /**
     * Reports can use this field to display the step's identifier in the original DSL; historical compilation
     * plans may omit it, and child steps still each have their own source path.
     */
    sourceId?: string;
    before: CompiledAssertion[];
    responseAssertions: CompiledAssertion[];
    after: CompiledAssertion[];
    /**
     * Upstream extractions required before a cleanup action can start.
     */
    requiredVariables?: string[];
    children?: CompiledStep[];
}
/**
 * Public interface CompiledCase binds caseVersionId, the DSL document, and the compiled step tree: optional
 * persistenceCheckpointStepId.
 */
export type CaseCleanupCondition = "SUCCESS" | "FAILURE" | "CANCELLED";
export type CaseStepPhase = "PREPARE" | `CLEANUP_${CaseCleanupCondition}`;

export interface CompiledCase {
    caseVersionId: string;
    document: CaseDslV1;
    steps: CompiledStep[];
    prepare?: CompiledStep[];
    cleanup?: { on: CaseCleanupCondition; steps: CompiledStep[] }[];
    persistenceCheckpointStepId?: string;
}

/**
 * Provides a unified expected value type constraint for the compiler and executor, preserving the JSON types
 * returned by datasets without implicitly converting strings, booleans, or numbers.
 */
export function assertionExpectedTypes(a: CompiledAssertion["assertion"]): import("./types.generated.js").ValueType[] {
    if (a.type === "ui") {
        if (a.operator === "countEquals") return ["integer"];
        return ["textEquals", "textContains", "valueEquals"].includes(a.operator) ? ["string"] : ["boolean"];
    }
    if (a.type === "url" || a.type === "request") return ["string"];
    if (["duration", "requestCount", "httpStatus"].includes(a.type)) return ["integer"];
    if (a.operator === "exists") return ["boolean"];
    if (a.operator === "in") return ["array"];
    if (a.operator === "contains") return ["string", "array"];
    return ["string", "number", "boolean", "object", "array", "null"];
}
