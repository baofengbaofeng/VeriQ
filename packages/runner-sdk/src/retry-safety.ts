/**
 * Track whether replaying an entire browser case could repeat a side effect. The observation spans the
 * browser context, including pages opened after the first step, and retains only the facts needed for a
 * retry decision.
 */

import type { BrowserContext, Page, Request } from "@playwright/test";
/**
 * Distinguish a completed observation with no write evidence from one that ended too early to decide.
 * Only the former can support a read-only retry. A declared or observed write takes precedence over
 * incomplete observation.
 */
export type RetrySafety = "READ_ONLY_OBSERVED" | "WRITE_POSSIBLE" | "UNKNOWN";
/**
 * Own the listeners for a single browser context. Combine the case's declaration, explicit API calls
 * and browser traffic monotonically so a later successful read cannot erase an earlier possible write.
 */
export class RetryObservation {
    private writes: boolean;
    private closed = false;
    private pages = new Set<Page>();
    private request = (request: Request) => this.method(request.method());
    // A WebSocket can carry mutations after its HTTP handshake. Treat opening the channel as sufficient
    // evidence of a possible write without collecting frame contents.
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
    /**
     * Begin with the declared write policy and observe both existing and future pages. Attach the page
     * listener first so a popup created during setup is also covered.
     */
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
     * Record a method before waiting for the business response. Only the explicitly recognized read
     * methods leave the existing decision unchanged. Unrecognized methods conservatively mark the case
     * as potentially mutating.
     */
    method(method: string) {
        if (!["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) this.writes = true;
    }
    /**
     * Detach all listeners after the caller's finalization attempt. A read-only result requires both
     * finalization and an observed context close because a surviving page could still initiate a write.
     */
    finish(finalized: boolean): RetrySafety {
        this.context.off("request", this.request);
        this.context.off("page", this.page);
        this.context.off("close", this.close);
        // Remove the exact handler installed on each page, including popups. Context listener removal
        // alone leaves page-level WebSocket subscriptions attached.
        for (const page of this.pages) page.off("websocket", this.websocket);
        return this.writes ? "WRITE_POSSIBLE" : finalized && this.closed ? "READ_ONLY_OBSERVED" : "UNKNOWN";
    }
}
