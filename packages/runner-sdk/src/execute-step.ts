/**
 * This file executes or skips a single compiled step: drives observers, assertions, and child steps: and passes
 * live events to the upper-layer registration callback (execute-step) (execute_step).
 */

import { requirePresent } from "@veriq/contracts/required";
import type { DatasetPhase } from "./datasets.js";
import { armEvent, type EventHandle } from "./observers/events.js";
import type { Dialog } from "@playwright/test";
import { expect } from "@playwright/test";
import {
    accepts,
    isAttemptVariable,
    resolvePointer,
    valueType,
    type JsonObject,
    type JsonValue,
    type CompiledAssertion,
} from "@veriq/contracts";
import { armObserver, type ObserverHandle } from "./observers/network.js";
import {
    binding,
    interruptible,
    ExecutionCancelled,
    budget,
    exchange,
    locator,
    stringBinding,
    type ResolvedStep,
    type StepContext,
    type StepResult,
} from "./context.js";
import { apiRequest } from "./http.js";
import { authorizedURL } from "./request-origin.js";
import { assertionExpectedSource, runAssertion } from "./assertions/http.js";
/**
 * Public function executeStep executes actions, observers, and assertions according to ResolvedStep: interrupts on
 * budget exhaustion or cancellation: child steps advance recursively.
 */
export async function executeStep(plan: ResolvedStep, outer: StepContext): Promise<StepResult> {
    let ctx = {
            ...outer,
            page: outer.originalPage,
            sources: new Map(outer.sources),
        },
        s = plan.step,
        start = Date.now(),
        handles: ObserverHandle[] = [];
    const eventHandles: EventHandle[] = [];
    let unexpected = false;
    const dismiss = (d: Dialog) => {
        unexpected = true;
        void d.dismiss().catch(() => {});
    };
    const result: StepResult = {
        id: s.id,
        sourcePath: plan.sourcePath,
        status: "PASSED",
        durationMs: 0,
        assertions: [],
        observers: [],
        children: [],
        events: [],
    };
    if (ctx.cleanup && plan.requiredVariables?.some((name) => !Object.hasOwn(ctx.vars, name))) {
        const cause = ctx.cleanup.blocker;
        result.status = "SKIPPED";
        if (cause) result.blockedByStepId = cause.id;
        if (cause?.blockedByAssertionId) result.blockedByAssertionId = cause.blockedByAssertionId;
        await skipStep(plan, ctx, cause?.id, cause?.blockedByAssertionId);
        return result;
    }
    let datasetPhase: DatasetPhase | undefined;
    function beginPhase() {
        datasetPhase = outer.datasets?.phase?.();
        if (datasetPhase) ctx.datasets = datasetPhase;
    }
    const deferred: CompiledAssertion[] = [];
    let blocker: string | undefined;
    if (s.extract?.some(({ to }) => isAttemptVariable(to))) throw new Error("DUPLICATE_VARIABLE");
    await ctx.onEvent?.({ type: "STEP_STARTED", stepId: s.id });
    async function assertions(items: CompiledAssertion[], counts?: Map<string, number>): Promise<void> {
        for (const item of items) {
            if (item.assertion.type === "requestCount" && !counts) {
                deferred.push(item);
                continue;
            }
            const r = await runAssertion(item, ctx, counts);
            result.assertions.push(r);
            const { id, sourcePath: _, ...payload } = r;
            await ctx.onEvent?.({
                type: "ASSERTION_RESULT",
                stepId: s.id,
                assertionId: id,
                result: payload,
            });
            if (r.status === "ERROR") {
                result.status = "ERROR";
                blocker = r.id;
                throw new Error(r.errorCode);
            }
            if (r.status === "FAILED") {
                if (result.status !== "ERROR") result.status = "FAILED";
                if (r.severity === "BLOCK") {
                    blocker = r.id;
                    throw new Error(r.errorCode ?? "ASSERTION_FAILED");
                }
            }
        }
    }
    try {
        budget(ctx, 1);
        if (s.pageKey) {
            const page = ctx.pages.get(s.pageKey);
            if (!page) throw new Error("UNKNOWN_PAGE_KEY");
            ctx = { ...ctx, page: await interruptible(ctx, () => page) };
        }
        beginPhase();
        await assertions(plan.before);
        datasetPhase?.close();
        datasetPhase = undefined;
        if (outer.datasets) ctx.datasets = outer.datasets;
        if (
            s.action !== "callFlow" &&
            !ctx.dialogObservers.has(ctx.page) &&
            !(s.observers ?? []).some((o) => "kind" in o && o.kind === "dialog")
        )
            ctx.page.on("dialog", dismiss);
        const target = "target" in s ? locator(s.target, ctx) : undefined;
        const timeout = budget(ctx, s.timeoutMs ?? 10000);
        const actionDeadline = Date.now() + timeout;
        if (target) await interruptible(ctx, () => expect(target).toHaveCount(1, { timeout }));
        for (const observer of s.observers ?? []) {
            if ("kind" in observer && typeof observer.kind === "string") {
                eventHandles.push(
                    armEvent(
                        observer as
                            | import("@veriq/contracts").DialogObserverV1
                            | import("@veriq/contracts").NewPageObserverV1
                            | import("@veriq/contracts").DownloadObserverV1,
                        ctx,
                    ),
                );
                continue;
            }
            if (!("method" in observer)) throw new Error("INVALID_OBSERVER");
            const network = observer as import("@veriq/contracts").NetworkObserverV1;
            const spec = {
                ...network,
                path: stringBinding(network.path, ctx),
                ...(network.queryMatch ? { queryMatch: binding(network.queryMatch, ctx) as JsonObject } : {}),
                ...(network.bodyMatch ? { bodyMatch: binding(network.bodyMatch, ctx) as JsonObject } : {}),
            };
            authorizedURL(spec.path, ctx.environment.apiBaseURL, ctx.environment.allowedOrigins);
            const h = armObserver(spec, {
                page: ctx.page,
                apiBaseURL: ctx.environment.apiBaseURL,
                allowedOrigins: ctx.environment.allowedOrigins,
                registry: ctx.registry,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
                ...(ctx.deadline ? { deadline: ctx.deadline } : {}),
            });
            handles.push(h);
            ctx.sources.set(spec.id, h);
        }
        switch (s.action) {
            case "goto":
                await interruptible(ctx, () =>
                    ctx.page.goto(
                        authorizedURL(
                            stringBinding(s.path, ctx),
                            ctx.environment.baseURL,
                            ctx.environment.allowedOrigins,
                        ).href,
                        { timeout },
                    ),
                );
                break;
            case "reload":
                await interruptible(ctx, () => ctx.page.reload({ timeout }));
                break;
            case "click":
                await interruptible(ctx, () => requirePresent(target).click({ timeout }));
                break;
            case "fill":
                await interruptible(ctx, () => requirePresent(target).fill(stringBinding(s.value, ctx), { timeout }));
                break;
            case "press":
                await interruptible(ctx, () => requirePresent(target).press(stringBinding(s.value, ctx), { timeout }));
                break;
            case "check":
                await interruptible(ctx, () => requirePresent(target).check({ timeout }));
                break;
            case "uncheck":
                await interruptible(ctx, () => requirePresent(target).uncheck({ timeout }));
                break;
            case "selectOption": {
                const value = binding(s.value, ctx);
                if (typeof value !== "string" && (!Array.isArray(value) || value.some((x) => typeof x !== "string")))
                    throw new Error("BINDING_TYPE_MISMATCH");
                await interruptible(ctx, () =>
                    requirePresent(target).selectOption(value as string | string[], { timeout }),
                );
                break;
            }
            case "upload": {
                if (!ctx.files) throw new Error("FILE_PROVIDER_REQUIRED");
                // A provider may return after the caller has cancelled. Give it a
                // separate interruptible boundary so its continuation never owns
                // the page mutation, even when cleanup deliberately keeps it open.
                budget(ctx, actionDeadline - Date.now());
                const files = await interruptible(ctx, () => requirePresent(ctx.files).call(ctx, s.value, ctx.signal));
                await interruptible(ctx, () =>
                    requirePresent(target).setInputFiles(files, {
                        timeout: budget(ctx, actionDeadline - Date.now()),
                    }),
                );
                break;
            }
            case "apiRequest": {
                const headers = Object.fromEntries(
                    Object.entries(s.headers ?? {}).map(([k, v]) => [k, stringBinding(v, ctx)]),
                );
                await interruptible(ctx, () =>
                    apiRequest(
                        ctx,
                        s.method,
                        stringBinding(s.path, ctx),
                        binding(s.query ?? {}, ctx) as JsonObject,
                        s.body === undefined ? undefined : binding(s.body, ctx),
                        headers,
                        timeout,
                    ),
                );
                break;
            }
            case "callFlow": {
                if (!plan.children) throw new Error("COMPILED_CHILDREN_REQUIRED");
                const childCtx = {
                    ...ctx,
                    pages: new Map(ctx.pages),
                    data: {
                        ...ctx.data,
                        ...(binding(s.parameters ?? {}, ctx) as JsonObject),
                    },
                };
                for (const child of plan.children) {
                    const r = await executeStep(child, childCtx);
                    result.children.push(r);
                    if (r.status === "SKIPPED") continue;
                    if (r.status !== "PASSED") {
                        if (result.status !== "ERROR" && r.status !== "CANCELLED") result.status = r.status;
                        if (r.status === "ERROR" && r.errorCode) result.errorCode ??= r.errorCode;
                        if (r.cancelled) throw new ExecutionCancelled();
                        if (child.step.failurePolicy !== "CONTINUE") {
                            for (const remaining of plan.children.slice(plan.children.indexOf(child) + 1))
                                await skipStep(remaining, ctx, child.step.id);
                            throw new Error("CHILD_STEP_FAILED");
                        }
                    }
                }
                break;
            }
        }
        if (unexpected) throw new Error("UNEXPECTED_DIALOG");
        for (const handle of eventHandles) {
            const event = await interruptible(ctx, () => handle.finalize());
            result.events.push(event);
            await ctx.onEvent?.({
                type: "OBSERVER_RESULT",
                stepId: s.id,
                result: {
                    observerId: event.observerId,
                    matchedCount: 1,
                    windowMode: "UNTIL_ACTION_SETTLED",
                    durationMs: Date.now() - start,
                    ambiguous: false,
                    requests: [],
                },
            });
        }
        beginPhase();
        const responseStart = result.assertions.length;
        await assertions(plan.responseAssertions);
        if (result.assertions.slice(responseStart).some((a) => a.status === "FAILED"))
            throw new Error("RESPONSE_ASSERTION_FAILED");
        const extracted: JsonObject = {};
        for (const extraction of s.extract ?? []) {
            const x = await interruptible(ctx, () => exchange(extraction.source, ctx));
            const found = extraction.source.startsWith("request:")
                ? resolvePointer(x.request as unknown as JsonValue, extraction.pointer)
                : x.response.bodyKind === "json"
                  ? resolvePointer(x.response.body, extraction.pointer)
                  : { present: false as const };
            if (!found.present) {
                if (extraction.required) throw new Error("EXTRACTION_MISSING");
                delete ctx.vars[extraction.to];
                continue;
            }
            if (!accepts(extraction.valueType, valueType(found.value))) throw new Error("EXTRACTION_TYPE_MISMATCH");
            extracted[extraction.to] = found.value;
        }
        Object.assign(ctx.vars, extracted);
        await assertions(plan.after);
        for (const handle of handles) {
            const observed = await interruptible(ctx, () => handle.finalize());
            result.observers.push(observed);
            await ctx.onEvent?.({ type: "OBSERVER_RESULT", stepId: s.id, result: observed });
        }
        await assertions(deferred, new Map(result.observers.map((o) => [o.observerId, o.matchedCount])));
        for (const handle of eventHandles) await interruptible(ctx, () => handle.finalize());
        if (unexpected) throw new Error("UNEXPECTED_DIALOG");
    } catch (e) {
        const cancelled = e instanceof ExecutionCancelled;
        const failed =
            result.status === "FAILED" ||
            result.assertions.some((a) => a.status === "FAILED") ||
            result.children.some((child) => ["FAILED", "ERROR"].includes(child.status));
        result.status = result.status === "ERROR" ? "ERROR" : cancelled && !failed ? "CANCELLED" : "FAILED";
        result.errorCode ??=
            cancelled && !failed
                ? "CANCELLED"
                : e instanceof Error && /^[A-Z][A-Z_]+$/.test(e.message)
                  ? e.message
                  : "ACTION_FAILED";
        if (cancelled) result.cancelled = true;
        if (blocker) {
            result.blockedByStepId = s.id;
            result.blockedByAssertionId = blocker;
            const all = [...plan.before, ...plan.responseAssertions, ...plan.after];
            // requestCount assertions run after the observation window settles, and when backfilling skipped results
            // they also come after other assertions to preserve the actual blocking order.
            const ordered = [
                ...all.filter((a) => a.assertion.type !== "requestCount"),
                ...all.filter((a) => a.assertion.type === "requestCount"),
            ];
            const blockedIndex = ordered.findIndex((a) => a.assertion.id === blocker);
            for (const item of ordered.slice(blockedIndex + 1)) {
                if (result.assertions.some((a) => a.id === item.assertion.id)) continue;
                const skipped = {
                    id: item.assertion.id,
                    sourcePath: item.sourcePath,
                    status: "SKIPPED" as const,
                    severity: item.assertion.severity,
                    expectedSource: assertionExpectedSource(item, ctx),
                    expected: null,
                    actual: { present: false as const },
                    durationMs: 0,
                    blockedByStepId: s.id,
                    blockedByAssertionId: blocker,
                };
                result.assertions.push(skipped);
                const { id, sourcePath: _, ...payload } = skipped;
                await ctx.onEvent?.({
                    type: "ASSERTION_RESULT",
                    stepId: s.id,
                    assertionId: id,
                    result: payload,
                });
            }
            if (plan.before.some((a) => a.assertion.id === blocker))
                for (const child of plan.children ?? []) await skipStep(child, ctx, s.id, blocker);
        }
    } finally {
        datasetPhase?.close();
        ctx.page.off("dialog", dismiss);
        await Promise.all(eventHandles.map((h) => h.dispose()));
        for (const h of handles) h.dispose();
        result.durationMs = Date.now() - start;
    }
    const {
        id,
        sourcePath: _,
        assertions: _a,
        observers: _o,
        children: _c,
        events: _e,
        cancelled: _x,
        ...payload
    } = result;
    await ctx.onEvent?.({ type: "STEP_FINISHED", stepId: id, result: payload });
    return result;
}

/**
 * Public function skipStep marks this step and its subtree as skipped when an upstream step fails or is skipped:
 * still emits observable events: performs no side-effecting actions (skipStep).
 */
export async function skipStep(
    plan: ResolvedStep,
    ctx: Pick<StepContext, "onEvent">,
    blockedByStepId?: string,
    blockedByAssertionId?: string,
): Promise<void> {
    await ctx.onEvent?.({
        type: "STEP_FINISHED",
        stepId: plan.step.id,
        result: {
            status: "SKIPPED",
            durationMs: 0,
            ...(blockedByStepId ? { blockedByStepId } : {}),
            ...(blockedByAssertionId ? { blockedByAssertionId } : {}),
        },
    });
    for (const child of plan.children ?? []) await skipStep(child, ctx, blockedByStepId, blockedByAssertionId);
}
