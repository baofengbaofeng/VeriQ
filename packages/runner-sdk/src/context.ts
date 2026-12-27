/**
 * This file builds the step execution context: binding resolution, budget interruption, locators, and exchange
 * objects: shared by generated code and assertions, with the exported symbol context annotated for searchability.
 */

import type { Page, Locator } from "@playwright/test";
import {
    resolveBinding,
    validateSchema,
    isStaticLocatorSelector,
    type JsonObject,
    type JsonValue,
    type ElementCatalogV1,
    type EnvironmentV1,
    type CompiledAssertion,
    type AssertionResultPayloadV1,
    type StepFinishedPayloadV1,
    type ObserverResultPayloadV1,
} from "@veriq/contracts";
import { ObserverRegistry, type Exchange, type ObserverHandle } from "./observers/network.js";
/**
 * Public interface AssertionResult describes whether a single assertion passed/failed and a safely projectable
 * digest of the actual value (AssertionResult).
 */
export interface AssertionResult extends AssertionResultPayloadV1 {
    id: string;
    sourcePath: string;
}
/**
 * Public interface StepResult aggregates step outcome, assertion results, and observer output: for event reporting
 * and report projection (StepResult) (StepResult).
 */
export interface StepResult extends StepFinishedPayloadV1 {
    id: string;
    sourcePath: string;
    assertions: AssertionResult[];
    observers: ObserverResultPayloadV1[];
    children: StepResult[];
    events: import("./observers/events.js").EventEvidence[];
    cancelled?: boolean;
}
/**
 * Public type LiveStepEvent enumerates real-time step lifecycle events: for EventBuffer/SDK observers
 * (LiveStepEvent).
 */
export type LiveStepEvent =
    | { type: "STEP_STARTED"; stepId: string }
    | { type: "STEP_FINISHED"; stepId: string; result: StepFinishedPayloadV1 }
    | {
          type: "ASSERTION_RESULT";
          stepId: string;
          assertionId: string;
          result: AssertionResultPayloadV1;
      }
    | { type: "OBSERVER_RESULT"; stepId: string; result: ObserverResultPayloadV1 };
/**
 * Public interface StepContextOptions configures the page, execution, budget, and binding environment required by
 * createStepContext.
 */
export interface StepContextOptions {
    datasetProtected?: boolean;
    datasets?: import("./datasets.js").DatasetResolver;
    onBusinessRequest?: (method: string) => void;
    onEvent?: (event: LiveStepEvent) => Promise<void>;
    page: Page;
    environment: EnvironmentV1;
    catalog: ElementCatalogV1;
    data?: JsonObject;
    vars?: JsonObject;
    signal?: AbortSignal;
    /**
     * Preserves the page and tracks unfinished operations when interrupting business execution, so a later
     * standalone cleanup phase can wait for operations to settle and continue using the same page.
     */
    preservePageOnAbort?: boolean;
    /**
     * Present only in the isolated cleanup context.
     */
    cleanup?: { blocker?: StepResult };
    deadline?: number;
    downloads?: { directory: string; maxBytes: number };
    files?: (paths: string[], signal?: AbortSignal) => Promise<{ name: string; mimeType: string; buffer: Buffer }[]>;
}
/**
 * Public interface StepContext exposes originalPage, the observer registry, and dispose on top of
 * StepContextOptions for generated step code.
 */
export interface StepContext extends StepContextOptions {
    originalPage: Page;
    dialogObservers: Map<Page, number>;
    data: JsonObject;
    vars: JsonObject;
    registry: ObserverRegistry;
    sources: Map<string, Exchange | ObserverHandle>;
    pages: Map<string, Promise<Page>>;
    inFlight?: Set<Promise<unknown>>;
    dispose(): void;
}
/**
 * Public type ResolvedStep represents a compiled step plus runtime-resolved bindings and child step tree; the
 * export ResolvedStep is annotated.
 */
export type ResolvedStep = import("@veriq/contracts").CompiledStep;
/**
 * Public function createStepContext assembles StepContext: injects the cancellation signal and evidence policy:
 * generated code depends only on this stable surface.
 */
export function createStepContext(options: StepContextOptions): StepContext {
    const registry = new ObserverRegistry();
    const abort = () => {
        registry.dispose();
        if (options.preservePageOnAbort) return;
        void options.page
            .context()
            .close()
            .catch(() => {});
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    return {
        ...options,
        ...(options.preservePageOnAbort ? { inFlight: new Set<Promise<unknown>>() } : {}),
        originalPage: options.page,
        dialogObservers: new Map(),
        data: structuredClone(options.data ?? {}),
        vars: structuredClone(options.vars ?? {}),
        registry,
        sources: new Map(),
        pages: new Map(),
        dispose() {
            options.signal?.removeEventListener("abort", abort);
            registry.dispose();
        },
    };
}
/**
 * Public class ExecutionCancelled represents execution cancellation or budget exhaustion: used to interrupt nested
 * waits without disguising them as assertion failures (ExecutionCancelled/BUSINESS_TIMEOUT).
 */
export class ExecutionCancelled extends Error {
    constructor() {
        super("CANCELLED");
    }
}
/**
 * Public function interruptible rejects the Promise when AbortSignal fires: wraps awaitable operations to support
 * cancellation.
 */
export function interruptible<T>(
    ctx: Pick<StepContext, "signal" | "inFlight">,
    operation: () => Promise<T>,
): Promise<T> {
    if (ctx.signal?.aborted) return Promise.reject(new ExecutionCancelled());
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        // Rejections may carry undefined, which is also a valid fulfilled value.
        // Preserve the channel explicitly and release listeners only once.
        const finish = (settle: () => void) => {
            if (settled) return;
            settled = true;
            ctx.signal?.removeEventListener("abort", abort);
            settle();
        };
        const abort = () => finish(() => reject(new ExecutionCancelled()));
        ctx.signal?.addEventListener("abort", abort, { once: true });
        try {
            const pending = operation();
            ctx.inFlight?.add(pending);
            void pending.then(
                (value) => {
                    ctx.inFlight?.delete(pending);
                    finish(() => resolve(value));
                },
                (error) => {
                    ctx.inFlight?.delete(pending);
                    finish(() => reject(error));
                },
            );
        } catch (error) {
            finish(() => reject(error));
        }
    });
}
/**
 * Public function budget derives a nested timeout from the remaining total budget: prevents child waits from
 * exceeding the Attempt's remaining time (budget/BUSINESS_TIMEOUT).
 */
export function budget(ctx: StepContext, requested: number): number {
    if (ctx.signal?.aborted) throw new ExecutionCancelled();
    const n = Math.min(requested, (ctx.deadline ?? Infinity) - Date.now());
    if (n <= 0) throw new Error("BUSINESS_TIMEOUT");
    return n;
}
/**
 * Public function binding resolves DSL binding expressions: distinguishes missing from null: a type mismatch throws
 * a stable error (binding/BINDING_TYPE_MISMATCH).
 */
export function binding(value: JsonValue, ctx: StepContext): JsonValue {
    return resolveBinding(value, { data: ctx.data, vars: ctx.vars });
}
/**
 * Public function stringBinding requires the binding result to be a string: for actions and assertions that need
 * text input (stringBinding/BINDING_TYPE_MISMATCH).
 */
export function stringBinding(value: JsonValue, ctx: StepContext): string {
    const v = binding(value, ctx);
    if (typeof v !== "string") throw new Error("BINDING_TYPE_MISMATCH");
    return v;
}
/**
 * Public function assertionScope builds the assertion evaluation scope: injects data/vars: restricts the visible
 * binding surface (assertionScope/CATALOG_SCOPE_CYCLE).
 */
export function assertionScope(item: CompiledAssertion, ctx: StepContext): StepContext {
    let result = ctx;
    for (const frame of item.parameters)
        result = {
            ...result,
            data: { ...result.data, ...(binding(frame, result) as JsonObject) },
        };
    return result;
}
/**
 * Public function locator creates a Playwright Locator from the compiled locator description: it does not accept
 * arbitrary selector strings assembled at runtime.
 */
export function locator(key: string, ctx: StepContext, seen = new Set<string>()): Locator {
    if (seen.has(key)) throw new Error("CATALOG_SCOPE_CYCLE");
    seen.add(key);
    const e = ctx.catalog.elements.find((x) => x.key === key);
    if (!e) throw new Error("TARGET_NOT_FOUND");
    if (validateSchema("LocatorV1", e.locator).length) throw new Error("INVALID_LOCATOR");
    const root = ctx.page;
    const description = e.locator;
    let result: Locator;
    switch (description.by) {
        case "veriqId":
            result = root.locator(`[veriq-id=${JSON.stringify(description.value)}]`);
            break;
        case "role":
            result = root.getByRole(description.role, {
                ...(description.name === undefined ? {} : { name: stringBinding(description.name, ctx) }),
                ...(description.exact === undefined ? {} : { exact: description.exact }),
            });
            break;
        case "text":
            result = root.getByText(stringBinding(description.value, ctx), { exact: description.exact ?? true });
            break;
        case "label":
            result = root.getByLabel(stringBinding(description.value, ctx), { exact: description.exact ?? true });
            break;
        case "placeholder":
            result = root.getByPlaceholder(stringBinding(description.value, ctx), { exact: description.exact ?? true });
            break;
        case "css":
        case "xpath":
            if (!isStaticLocatorSelector(description.value)) throw new Error("INVALID_LOCATOR");
            result = root.locator(`${description.by}=${description.value}`);
            break;
        default:
            throw new Error("INVALID_LOCATOR");
    }
    // Child locators and descendant constraints are attached to the parent scope as a relative chain, rejecting
    // XPath escapes and avoiding exponential growth from copying ancestor expressions level by level.
    if (e.scope) result = locator(e.scope, ctx, seen).locator(result.and(root.locator("css=*")));
    if (e.recordKey !== undefined)
        result = result.and(ctx.page.locator(`[data-record-key=${JSON.stringify(stringBinding(e.recordKey, ctx))}]`));
    return result;
}
/**
 * Public function exchange waits for and returns an exchange captured by an armed network observer: fails closed on
 * timeout or cancellation (exchange/SOURCE_UNAVAILABLE).
 */
export async function exchange(source: string, ctx: StepContext): Promise<Exchange> {
    const value = ctx.sources.get(source.slice(source.indexOf(":") + 1));
    if (!value) throw new Error("SOURCE_UNAVAILABLE");
    return "waitFirst" in value ? value.waitFirst() : value;
}
