/**
 * This file implements HTTP/data assertions: matches expected values by field: and runs the compile-time expanded
 * assertion list on exchange objects, so callers can understand the http path.
 */

import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@playwright/test";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
    accepts,
    assertionExpectedTypes,
    valueType,
    validateSchema,
    resolvePointer,
    type CompiledAssertion,
    type HttpDatasetSample,
    type JsonValue,
    type Presence,
    type JsonObject,
} from "@veriq/contracts";
import {
    assertionScope,
    interruptible,
    ExecutionCancelled,
    binding,
    budget,
    exchange,
    type StepContext,
    type AssertionResult,
} from "../context.js";
import { assertUI, uiActual } from "./ui.js";
import { apiRequest } from "../http.js";
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);
/**
 * Public function fieldMatches compares expected and actual fields by assertion operator: fails when the type is not
 * accepted: reused by runAssertion.
 */
export function fieldMatches(actual: Presence, operator: string, expected: JsonValue): boolean {
    if (operator === "exists") return actual.present === expected;
    if (!actual.present) return false;
    const value = actual.value;
    switch (operator) {
        case "equals":
            return isDeepStrictEqual(value, expected);
        case "notEquals":
            return !isDeepStrictEqual(value, expected);
        case "in":
            return Array.isArray(expected) && expected.some((x) => isDeepStrictEqual(x, value));
        case "contains":
            return typeof value === "string" && typeof expected === "string"
                ? value.includes(expected)
                : Array.isArray(value) &&
                      Array.isArray(expected) &&
                      expected.every((e) => value.some((v) => isDeepStrictEqual(e, v)));
        default:
            return false;
    }
}
/**
 * Protected assertions send only a fixed marker, and the server generates the final provenance from the actual
 * frozen source; ordinary assertions retain the author's description.
 */
export function assertionExpectedSource(item: CompiledAssertion, ctx: StepContext): string {
    return ctx.datasetProtected ? "PROTECTED_CASE" : item.assertion.expectedSource;
}
/**
 * Public function runAssertion executes a single compiled assertion on an Exchange/data context: returns
 * AssertionResult. Does not write raw secrets into the result.
 */
export async function runAssertion(
    item: CompiledAssertion,
    outer: StepContext,
    counts?: Map<string, number>,
): Promise<AssertionResult> {
    const start = Date.now(),
        a = item.assertion;
    let actual: Presence = { present: false },
        expected: JsonValue = "expected" in a ? a.expected : null,
        ctx = outer;
    let sample: HttpDatasetSample | undefined;
    let queryError = "datasetExpected" in a;
    let errorCode: string | undefined;
    try {
        budget(ctx, 1);
        ctx = { ...assertionScope(item, outer), page: outer.originalPage };
        if ("pageKey" in a && a.pageKey) {
            const page = ctx.pages.get(a.pageKey);
            if (!page) throw new Error("UNKNOWN_PAGE_KEY");
            ctx = { ...ctx, page: await interruptible(ctx, () => page) };
        }
        if ("datasetExpected" in a) {
            budget(ctx, 1);
            const { datasets, deadline, signal: userSignal } = ctx;
            if (!datasets) throw new Error("DATASET_RESOLVER_REQUIRED");
            const sampling = new AbortController();
            const timeout = new Error("BUSINESS_TIMEOUT");
            const userAbort = userSignal && addAbortListener(userSignal, () => sampling.abort(userSignal.reason));
            let timer: ReturnType<typeof setTimeout> | undefined;
            let acceptingSample = true;
            let receivedSample: HttpDatasetSample | undefined;

            // Schedule one wait against the current wall clock; when the single timer limit is exceeded, recheck the
            // original deadline to avoid triggering business timeout early.
            const scheduleTimeout = () => {
                const remaining = (deadline ?? Infinity) - Date.now();
                if (remaining <= 0) {
                    sampling.abort(timeout);
                } else if (Number.isFinite(remaining)) {
                    timer = setTimeout(scheduleTimeout, Math.min(remaining, 2 ** 31 - 1));
                }
            };
            try {
                scheduleTimeout();
                const result = await interruptible(sampling, () =>
                    datasets.read(
                        a.datasetExpected,
                        { data: ctx.data, vars: ctx.vars },
                        sampling.signal,
                        (metadata) => {
                            if (acceptingSample && !sampling.signal.aborted) receivedSample = metadata;
                        },
                    ),
                ).then(
                    (value) => ({ value }),
                    (error: unknown) => ({ error }),
                );

                // The timer callback may arrive after the read completes; before delivering the value and sample
                // provenance, decide again using the actual wall clock and any cancellation that has occurred.
                if (userSignal?.aborted) throw new ExecutionCancelled();
                if (sampling.signal.reason === timeout || (deadline !== undefined && Date.now() >= deadline)) {
                    sampling.abort(timeout);
                    throw timeout;
                }
                sample = receivedSample;
                if ("error" in result) throw result.error;
                expected = result.value;
            } finally {
                // After the assertion leaves sampling, stop accepting metadata and unbind user cancellation; an
                // ignored cancelled read can no longer affect subsequent assertions.
                acceptingSample = false;
                clearTimeout(timer);
                userAbort?.[Symbol.dispose]();
            }
            if (!assertionExpectedTypes(a).some((t) => accepts(t, valueType(expected))))
                throw new Error("DATASET_EXPECTED_TYPE");
            if (
                ["httpStatus", "duration", "requestCount", "request"].includes(a.type) ||
                a.operator === "countEquals"
            ) {
                const { datasetExpected: _query, ...literal } = a;
                if (validateSchema("AssertionV1", { ...literal, expected }).length)
                    throw new Error("DATASET_EXPECTED_TYPE");
            }
            queryError = false;
        } else expected = a.type === "responseSchema" ? a.expected : binding(a.expected, ctx);
        let pass = false;
        if (a.type === "ui" || a.type === "url") {
            actual = await interruptible(ctx, () => assertUI(a, expected, ctx));
            pass = true;
        } else if (a.type === "eventually") {
            const timeout = budget(ctx, a.timeoutMs ?? 10000),
                deadline = Date.now() + timeout;
            const path = binding(a.query.path, ctx);
            if (typeof path !== "string" || a.query.method !== "GET") throw new Error("READ_ONLY_QUERY_REQUIRED");
            await interruptible(ctx, () =>
                expect
                    .poll(
                        async () => {
                            const x = await apiRequest(
                                {
                                    ...ctx,
                                    deadline: Math.min(ctx.deadline ?? Infinity, deadline),
                                },
                                "GET",
                                path,
                                binding(a.query.query ?? {}, ctx) as JsonObject,
                                undefined,
                                undefined,
                                timeout,
                            );
                            actual =
                                x.response.bodyKind === "json"
                                    ? resolvePointer(x.response.body, a.pointer)
                                    : { present: false };
                            return fieldMatches(actual, a.operator, expected);
                        },
                        { timeout, intervals: [a.intervalMs ?? 500] },
                    )
                    .toBe(true),
            );
            pass = true;
        } else if (a.type === "requestCount") {
            const count = counts?.get(a.source.slice(8));
            if (count === undefined) throw new Error("OBSERVER_WINDOW_REQUIRED");
            actual = { present: true, value: count };
            pass = count === expected;
        } else {
            const x = await interruptible(ctx, () => exchange(a.source, ctx));
            switch (a.type) {
                case "httpStatus":
                    actual = { present: true, value: x.response.status };
                    pass = isDeepStrictEqual(x.response.status, expected);
                    break;
                case "duration":
                    actual = { present: true, value: x.durationMs };
                    pass = x.durationMs <= Number(expected);
                    break;
                case "request":
                    actual = {
                        present: true,
                        value: a.operator === "methodEquals" ? x.request.method : x.request.path,
                    };
                    pass = isDeepStrictEqual(actual.value, expected);
                    break;
                case "requestField":
                    actual = resolvePointer(x.request as unknown as JsonValue, a.pointer);
                    pass = fieldMatches(actual, a.operator, expected);
                    break;
                case "responseField":
                    actual =
                        x.response.bodyKind === "json"
                            ? resolvePointer(x.response.body, a.pointer)
                            : { present: false };
                    pass = fieldMatches(actual, a.operator, expected);
                    break;
                case "responseSchema":
                    actual = { present: true, value: x.response.body };
                    pass = x.response.bodyKind === "json" && ajv.compile(a.expected)(x.response.body) === true;
                    break;
            }
        }
        if (!pass) errorCode = "ASSERTION_FAILED";
    } catch (e) {
        if (e instanceof ExecutionCancelled) throw e;
        errorCode =
            e instanceof Error && /^[A-Z_]+$/.test(e.message)
                ? e.message
                : queryError
                  ? "DATASET_READ_ERROR"
                  : "ASSERTION_FAILED";
        if (!queryError && (a.type === "ui" || a.type === "url")) {
            try {
                actual = await uiActual(a, ctx);
            } catch {
                /*
                 * When the page is unavailable and UI or URL evidence cannot be re-acquired, keep the original
                 * assertion error and existing value; missing data remains missing.
                 */
            }
        }
    }
    return {
        id: a.id,
        sourcePath: item.sourcePath,
        status: queryError ? "ERROR" : errorCode ? (a.severity === "WARN" ? "WARN" : "FAILED") : "PASSED",
        severity: a.severity,
        expectedSource: assertionExpectedSource(item, ctx),
        expected: ctx.datasetProtected || "datasetExpected" in a ? null : expected,
        actual: ctx.datasetProtected || "datasetExpected" in a ? { present: false } : actual,
        ...(sample ? { sample } : {}),
        durationMs: Date.now() - start,
        ...(errorCode ? { errorCode } : {}),
    };
}
