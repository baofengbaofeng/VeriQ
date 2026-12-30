/**
 * Bind compiled steps to one browser execution. Keep per-attempt mutable values, live observations and
 * cancellation together so nested assertions can use the same execution facts without copying browser
 * resources.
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
 * Associate an assertion's wire result with its compiled ID and source location. Nested steps can
 * report the same assertion shape, so preserve the source path for diagnostics.
 */
export interface AssertionResult extends AssertionResultPayloadV1 {
    id: string;
    sourcePath: string;
}
/**
 * Collect the final result tree for one step. Child results describe nested execution, while the
 * separate assertion, observer and event arrays retain the evidence associated with this node.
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
 * Deliver progress before the final tree is available. Each event carries the owning step ID, allowing
 * streamed assertion and observer results to be correlated with the eventual completion record.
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
 * Supply the browser, frozen inputs and execution limits for one phase. Optional hooks connect the step
 * runner to business request tracking, event delivery and authorized artifact access.
 */
export interface StepContextOptions {
    datasetProtected?: boolean;
    datasets?: import("./datasets.js").DatasetResolver;
    /**
     * Notify retry tracking before a direct API call can produce a side effect outside page
     * observation.
     */
    onBusinessRequest?: (method: string) => void;
    /**
     * Allow progress delivery to be awaited so the consumer can apply backpressure to event production.
     */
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
    /**
     * Absolute deadline in milliseconds on the same clock as Date.now. Nested waits must consume the
     * remaining interval.
     */
    deadline?: number;
    downloads?: { directory: string; maxBytes: number };
    /**
     * Resolve logical paths through the attempt's authorized file source. Generated steps need no
     * access to the worker's local filesystem.
     */
    files?: (paths: string[], signal?: AbortSignal) => Promise<{ name: string; mimeType: string; buffer: Buffer }[]>;
}
/**
 * Mutable execution state shared by related steps. Switching the active page leaves the original page
 * available. Named observations and pending operations remain scoped to this context.
 */
export interface StepContext extends StepContextOptions {
    originalPage: Page;
    dialogObservers: Map<Page, number>;
    data: JsonObject;
    vars: JsonObject;
    registry: ObserverRegistry;
    sources: Map<string, Exchange | ObserverHandle>;
    pages: Map<string, Promise<Page>>;
    /**
     * Track actual promises that may still be using a preserved page after their callers have observed
     * cancellation.
     */
    inFlight?: Set<Promise<unknown>>;
    /**
     * Detach cancellation and observer subscriptions when the phase ends. Browser ownership remains
     * with the caller.
     */
    dispose(): void;
}
/**
 * Use the compiler's step union directly so a newly supported action must also be represented in the
 * runner. Individual data and variable references are resolved against the active context when used.
 */
export type ResolvedStep = import("@veriq/contracts").CompiledStep;
/**
 * Allocate fresh observer and source registries and clone the initial bindings. Call dispose when the
 * phase ends. Ordinary cancellation closes the browser context, while a cleanup-aware caller may retain
 * the page and track outstanding work.
 */
export function createStepContext(options: StepContextOptions): StepContext {
    const registry = new ObserverRegistry();
    // Stop observers even when cleanup needs the page to remain open. A cancelled business phase should
    // no longer capture events generated by its cleanup phase.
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
 * Identify an explicit cancellation separately from a failed assertion or an elapsed business timeout.
 * Callers can terminate nested waits without treating an abort as a failed expectation.
 */
export class ExecutionCancelled extends Error {
    constructor() {
        super("CANCELLED");
    }
}
/**
 * Stop waiting when the execution signal aborts. The underlying operation may still settle later. When
 * a page is retained for cleanup, keep tracking that promise until its actual settlement.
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
            // Track the original promise. The wrapper may already have rejected on abort while a
            // browser operation is still running against the retained page.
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
 * Cap a requested wait by the remaining execution deadline. Check cancellation first so an explicitly
 * aborted attempt remains distinguishable from a step that simply ran out of time.
 */
export function budget(ctx: StepContext, requested: number): number {
    if (ctx.signal?.aborted) throw new ExecutionCancelled();
    const n = Math.min(requested, (ctx.deadline ?? Infinity) - Date.now());
    if (n <= 0) throw new Error("BUSINESS_TIMEOUT");
    return n;
}
/**
 * Resolve a compiled value using the active data and variable namespaces. Browser handles and observer
 * registries are deliberately absent from the binding environment.
 */
export function binding(value: JsonValue, ctx: StepContext): JsonValue {
    return resolveBinding(value, { data: ctx.data, vars: ctx.vars });
}
/**
 * Require an actual string for text-only actions. Coercion would turn a missing, numeric or structured
 * value into a different locator or input while hiding a binding error.
 */
export function stringBinding(value: JsonValue, ctx: StepContext): string {
    const v = binding(value, ctx);
    if (typeof v !== "string") throw new Error("BINDING_TYPE_MISMATCH");
    return v;
}
/**
 * Evaluate parameter frames from outermost to innermost. Each frame may reference previous bindings and
 * shadow them for this assertion without mutating the parent step's data.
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
 * Build a locator from a validated catalog entry on the active page. Resolve parent scopes recursively
 * and apply the record key as a further constraint, preserving the catalog's target semantics.
 */
export function locator(key: string, ctx: StepContext, seen = new Set<string>()): Locator {
    // Follow only the current parent chain. Encountering a key twice indicates a cycle, which would
    // otherwise recurse indefinitely before Playwright could evaluate the locator.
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
    // Intersect the scoped locator with the exact bound record identity. A matching label in a
    // neighboring row is insufficient, even if it is the only visible match.
    if (e.recordKey !== undefined)
        result = result.and(ctx.page.locator(`[data-record-key=${JSON.stringify(stringBinding(e.recordKey, ctx))}]`));
    return result;
}
/**
 * Resolve the named request or observer source used by an assertion. A completed exchange is
 * immediately available, while a live observer supplies its first matching exchange through its own
 * wait policy.
 */
export async function exchange(source: string, ctx: StepContext): Promise<Exchange> {
    const value = ctx.sources.get(source.slice(source.indexOf(":") + 1));
    if (!value) throw new Error("SOURCE_UNAVAILABLE");
    return "waitFirst" in value ? value.waitFirst() : value;
}
