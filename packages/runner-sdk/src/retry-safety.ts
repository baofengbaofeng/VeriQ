/**
 * This file observes write side effects in the browser context to decide whole-case retry safety: distinguishes
 * read-only finalized, possibly written, and unknown state (retry-safety).
 */

import type { BrowserContext, Page, Request } from "@playwright/test";
/**
 * Public type RetrySafety enumerates retry safety conclusions: READ_ONLY_OBSERVED / WRITE_POSSIBLE / UNKNOWN.
 * Used by the platform to decide whether whole-case retry is allowed.
 */
export type RetrySafety = "READ_ONLY_OBSERVED" | "WRITE_POSSIBLE" | "UNKNOWN";
/**
 * Public class RetryObservation listens to Context requests/pages/WebSockets: reports RetrySafety on finish.
 * Retains no URLs or bodies.
 */
export class RetryObservation {
    private writes: boolean;
    private closed = false;
    private pages = new Set<Page>();
    private request = (request: Request) => this.method(request.method());
    private websocket = () => {
        this.writes = true;
    };
    private page = (page: Page) => {
        this.pages.add(page);
        page.on("websocket", this.websocket);
    };
    private close = () => {
        this.closed = true;
    };
    constructor(
        private context: BrowserContext,
        declaredWrites: boolean,
    ) {
        this.writes = declaredWrites;
        context.on("request", this.request);
        context.on("page", this.page);
        context.on("close", this.close);
        for (const page of context.pages()) this.page(page);
    }
    /**
     * Public method method updates the write side-effect marker based on the HTTP method: anything other than
     * GET/HEAD/OPTIONS is treated as a possible write (method).
     */
    method(method: string) {
        if (!["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) this.writes = true;
    }
    /**
     * Public method finish detaches listeners and returns RetrySafety: READ_ONLY_OBSERVED only when finalized, the
     * Context is closed, and there is no write trace.
     */
    finish(finalized: boolean): RetrySafety {
        this.context.off("request", this.request);
        this.context.off("page", this.page);
        this.context.off("close", this.close);
        for (const page of this.pages) page.off("websocket", this.websocket);
        return this.writes ? "WRITE_POSSIBLE" : finalized && this.closed ? "READ_ONLY_OBSERVED" : "UNKNOWN";
    }
}
