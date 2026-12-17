import { requirePresent } from "@veriq/contracts/required";
/**
 * Correlates two types of browser events for the same main frame within the authentication window. Retains only bounded
 * protocol identifiers, origin classification, and authorization results; original requests do not enter the
 * wait queue.
 */
export type Owner = "APP" | "API" | "IDP" | "OTHER";
export type Admission =
    | "initial"
    | "initialIdpRead"
    | "chain"
    | "landing"
    | "handoff"
    | "identity"
    | "resource"
    | "submission"
    | "callback";

interface Hop {
    method: string;
    type: string;
    target: Owner;
    redirected: boolean;
}

interface NetworkHop extends Hop {
    tag?: string;
    time?: number;
    loader: string;
    owner: Owner;
}

interface PausedHop extends Hop {
    id: string;
    parent?: string;
    admission: Admission;
    responseTag?: string;
}

interface Pair {
    superseded?: boolean;
    network?: NetworkHop;
    source?: { valid: boolean; fulfilled: boolean };
    fulfilledSourceAtNetwork?: true;
    terminalAt?: number;
    paused?: PausedHop;
    timer: ReturnType<typeof setTimeout>;
}

interface Document {
    kind: "landing" | "identity" | "callback";
    loader: string;
    owner: Owner;
    grant: { valid: boolean; fulfilled: boolean };
    committed: boolean;
}

const waitMs = 15000;
export const identityTimeoutMs = 10000;
const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 256;

/**
 * Computes item by item the document identifiers of requests awaiting pairing, used navigation parent hops, and
 * loadable resources, and reserves ten slots for main frames, current parent hops, and response tickets.
 * Ordinary resources are released after the browser confirms the continue command, while navigation history is
 * retained until authentication ends.
 * Validates parent hops and single-use constraints before each forwarding, preventing stale events from overwriting the
 * next hop of the same network request.
 */
export class LoginNavigationTracker {
    private pairs = new Map<string, Pair>();
    private documents = new Map<string, Document>();
    private completed = new Map<
        string,
        { last: string; previous: string[]; cancellable: boolean; started: number | undefined }
    >();
    private continuing = new Map<string, object>();
    private canceled = new Map<string, { tag: string; id?: string; loader: string; rejected: boolean }>();
    private identityPreparing = false;
    private active = true;
    private commitListener?: { kind: "landing" | "identity"; finish: (ok: boolean) => void };
    private resourceWait?: { pairs: Set<Pair>; timer: ReturnType<typeof setTimeout>; finish: () => void };

    constructor(
        private readonly decide: (
            id: string,
            allowed: boolean,
            document: boolean,
            admission?: Admission,
            responseTag?: string,
            acknowledged?: () => void,
        ) => void,
        private readonly violation: () => void,
    ) {}

    /**
     * Navigation pairs, cancellation credentials, and business responses share a bounded protocol identifier budget;
     * when new items exceed the limit, authentication closes immediately without expanding the original capacity.
     */
    withinBudget(additional: number): boolean {
        let count = 10 + this.documents.size * 2 + this.continuing.size + this.canceled.size;
        for (const record of this.canceled.values()) {
            count++;
            if (record.id !== undefined) count++;
        }
        for (const pair of this.pairs.values()) {
            count++;
            if (pair.network?.loader) count++;
            if (pair.paused) count += pair.paused.parent === undefined ? 1 : 2;
        }
        for (const hop of this.completed.values()) count += 2 + hop.previous.length;
        if (count + additional <= 128) return true;
        this.violation();
        return false;
    }

    private entry(key: string): Pair | undefined {
        if (!this.active) return;
        if (this.canceled.has(key)) {
            this.violation();
            return;
        }
        const existing = this.pairs.get(key);
        if (existing) return existing;
        if (!validId(key)) {
            this.violation();
            return;
        }
        if (!this.withinBudget(1)) return;
        const pair = { timer: setTimeout(this.violation, waitMs) };
        this.pairs.set(key, pair);
        return pair;
    }

    network(key: string, hop: NetworkHop) {
        const pair = this.entry(key);
        if (!pair) return;
        if (!validId(hop.loader) || pair.network || (hop.time !== undefined && !Number.isFinite(hop.time)))
            return this.violation();
        if (pair.terminalAt !== undefined && (hop.time === undefined || pair.terminalAt >= hop.time))
            return this.violation();
        if (hop.type === "Document") {
            if (!this.withinBudget(1)) return;
            pair.network = hop;
        } else {
            const source = [...this.documents.values()].find(
                (doc) => doc.loader === hop.loader && doc.owner === hop.owner,
            );
            if (source) {
                pair.source = source.grant;
                if (source.grant.valid && source.grant.fulfilled) pair.fulfilledSourceAtNetwork = true;
            }
            pair.network = { ...hop, loader: "" };
        }
        if (this.resourceWait && !this.approvedResourceSource(pair)) return this.violation();
        this.match(key, pair);
    }

    private usedDocumentId(id: string) {
        return [...this.completed.values()].some((hop) => hop.last === id || hop.previous.includes(id));
    }

    private continueResource(id: string, admission: Admission, tag?: string) {
        if (this.continuing.has(id)) return this.violation();
        if (!this.withinBudget(1)) return this.decide(id, false, false);
        const turn = {};
        this.continuing.set(id, turn);
        const acknowledge = () => {
            if (this.continuing.get(id) === turn) this.continuing.delete(id);
        };
        this.decide(id, true, false, admission, tag, acknowledge);
    }

    paused(key: string, hop: PausedHop) {
        if (this.continuing.has(hop.id)) return this.violation();
        if (hop.admission === "initialIdpRead") {
            if (
                !this.active ||
                !validId(key) ||
                !validId(hop.id) ||
                (hop.parent !== undefined && !validId(hop.parent)) ||
                this.usedDocumentId(hop.id) ||
                this.pairs.has(key) ||
                [...this.pairs.values()].some((pair) => pair.paused?.id === hop.id)
            )
                return this.decide(hop.id, false, false);
            return this.continueResource(hop.id, "initial");
        }
        const pair = this.entry(key);
        if (pair?.paused?.id === hop.id) {
            clearTimeout(pair.timer);
            this.pairs.delete(key);
            return this.decide(hop.id, false, hop.type === "Document");
        }
        if (!pair || !validId(hop.id) || (hop.parent !== undefined && !validId(hop.parent)) || pair.paused) {
            this.decide(hop.id, false, hop.type === "Document");
            return;
        }
        if (!this.withinBudget(hop.parent === undefined ? 1 : 2))
            return this.decide(hop.id, false, hop.type === "Document");
        pair.paused = hop;
        this.match(key, pair);
    }

    private match(key: string, pair: Pair) {
        /**
         * Old navigations in the identity-closing snapshot wait only for the browser to provide real cancellation
         * proof; even if other documents have been fulfilled, they cannot enter the request-continue path.
         */
        if (pair.superseded) return;
        const { network, paused } = pair;
        if (!network || !paused) return;
        let allowed =
            network.method === paused.method &&
            // Chromium can classify a fetch as XHR at interception and Fetch on the network event.
            (network.type === paused.type ||
                (paused.admission === "submission" &&
                    ["XHR", "Fetch"].includes(network.type) &&
                    ["XHR", "Fetch"].includes(paused.type))) &&
            network.target === paused.target &&
            network.redirected === paused.redirected &&
            (paused.type !== "Document" || this.completed.get(key)?.last === paused.parent) &&
            !this.usedDocumentId(paused.id);
        if (paused.admission === "submission")
            allowed =
                allowed &&
                network.owner === "IDP" &&
                network.target === "IDP" &&
                !!network.tag &&
                network.tag === paused.responseTag &&
                !network.redirected;
        if (allowed && paused.admission === "resource") {
            const owner = pair.source;
            allowed = !!owner?.valid;
            if (allowed && !owner?.fulfilled) return;
        }
        clearTimeout(pair.timer);
        this.pairs.delete(key);
        if (paused.type !== "Document") {
            if (!allowed) return this.decide(paused.id, false, false);
            this.continueResource(paused.id, paused.admission, paused.responseTag);
            const waiting = this.resourceWait;
            if (waiting?.pairs.delete(pair) && !waiting.pairs.size) this.finishResourceWait();
            return;
        }
        const documentKind =
            paused.admission === "handoff"
                ? "landing"
                : paused.admission === "landing" || paused.admission === "identity" || paused.admission === "callback"
                  ? paused.admission
                  : undefined;
        if (documentKind && (network.owner !== paused.target || this.documents.has(paused.id))) allowed = false;
        const earlier = this.completed.get(key);
        if (allowed) allowed = this.withinBudget((earlier ? 1 : 2) + (documentKind ? 2 : 0));
        if (allowed) {
            if (documentKind)
                this.documents.set(paused.id, {
                    kind: documentKind,
                    loader: network.loader,
                    owner: network.owner,
                    grant: { valid: true, fulfilled: false },
                    committed: false,
                });
            if (earlier) {
                earlier.previous.push(earlier.last);
                earlier.last = paused.id;
                earlier.cancellable = paused.admission === "handoff";
                earlier.started = network.time;
            } else
                this.completed.set(key, {
                    last: paused.id,
                    previous: [],
                    cancellable: paused.admission === "handoff",
                    started: network.time,
                });
        }
        this.decide(paused.id, allowed, paused.type === "Document", paused.admission, paused.responseTag);
    }

    private approvedResourceSource(pair: Pair): boolean {
        const hop = pair.network;
        return (
            !!hop &&
            hop.type !== "Document" &&
            !hop.redirected &&
            (hop.method === "GET" || hop.method === "HEAD") &&
            (hop.target === "APP" || hop.target === "API") &&
            (hop.owner === "APP" || hop.owner === "API") &&
            !!pair.fulfilledSourceAtNetwork &&
            !!pair.source?.valid &&
            pair.source.fulfilled
        );
    }

    /**
     * Waits only for resources whose source has been proven by a fulfilled document but whose Fetch has not yet been
     * received. Freezes existing records and does not rebuild pairing timers;
     * after a real pair is received, re-executes the original business authorization check, and new requests during the
     * wait do not extend this set.
     */
    waitForResources(remaining: number): Promise<void> | undefined {
        if (!this.active || !this.pairs.size || this.resourceWait || remaining <= 0) return;
        const pairs = [...this.pairs.values()];
        if (pairs.some((pair) => pair.paused || !this.approvedResourceSource(pair))) return;
        return new Promise((finish) => {
            this.resourceWait = { pairs: new Set(pairs), timer: setTimeout(this.violation, remaining), finish };
        });
    }

    private finishResourceWait() {
        const waiting = this.resourceWait;
        if (!waiting) return;
        delete this.resourceWait;
        clearTimeout(waiting.timer);
        waiting.finish();
    }

    terminal(key: string, time?: number) {
        const pair = this.pairs.get(key);
        if (!pair) return;
        if (time !== undefined && Number.isFinite(time)) {
            if (!pair.network) {
                pair.terminalAt = time;
                return;
            }
            if (pair.network.time !== undefined && time < pair.network.time) return;
        }
        this.violation();
    }

    /**
     * When identity navigation starts, freezes the verified old business main documents; subsequent calls do not extend
     * the snapshot, and records continue to occupy the original identifier and timing budget.
     */
    prepareIdentityHandoffs(): void {
        if (this.identityPreparing) return;
        this.identityPreparing = true;
        if (!this.confirmed("landing")) return;
        for (const pair of this.pairs.values()) {
            const network = pair.network;
            if (
                network &&
                !pair.paused &&
                network.type === "Document" &&
                network.method === "GET" &&
                !network.redirected &&
                (network.target === "APP" || network.target === "API") &&
                network.owner === network.target &&
                Number.isFinite(network.time) &&
                network.tag
            )
                pair.superseded = true;
        }
    }

    /**
     * Identifies old hops already frozen or confirmed cancelled before identity closing; provides only a lookup entry
     * for pause and rejection branches and grants no network permission.
     */
    isIdentityHandoff(key: string): boolean {
        return !!this.pairs.get(key)?.superseded || this.canceled.has(key);
    }

    private occupiedFetchId(id: string, key: string): boolean {
        return (
            this.continuing.has(id) ||
            this.usedDocumentId(id) ||
            [...this.pairs].some(([other, pair]) => other !== key && pair.paused?.id === id) ||
            [...this.canceled].some(([other, record]) => other !== key && record.id === id)
        );
    }

    /**
     * Verifies the frozen digest of the old hop and stores the unique pause identifier, waits for browser cancellation
     * proof; rebinding or duplicate identifier conflicts fail closed.
     */
    holdIdentityHandoff(key: string, id: string, tag: string): void {
        const pair = this.pairs.get(key),
            network = pair?.network;
        if (!pair?.superseded || !network || network.tag !== tag || !validId(id) || this.occupiedFetchId(id, key)) {
            this.violation();
            return;
        }
        if (pair.paused) {
            this.violation();
            return;
        }
        if (!this.withinBudget(1)) return;
        pair.paused = {
            id,
            admission: "handoff",
            responseTag: tag,
            method: network.method,
            type: network.type,
            target: network.target,
            redirected: false,
        };
    }

    /**
     * Confirms cancellation based only on the old hop frozen in this phase and the browser time, and retains a
     * rejection credential; approved navigations still use the original fulfillment check.
     */
    canceledHandoff(
        key: string,
        time: number,
    ): { kind: "pending"; id?: string; tag: string } | { kind: "admitted"; id: string } | undefined {
        const pair = this.pairs.get(key),
            network = pair?.network;
        if (
            pair?.superseded &&
            network?.tag &&
            Number.isFinite(network.time) &&
            Number.isFinite(time) &&
            time >= requirePresent(network.time)
        ) {
            clearTimeout(pair.timer);
            this.pairs.delete(key);
            const record = {
                tag: network.tag,
                loader: network.loader,
                ...(pair.paused ? { id: pair.paused.id } : {}),
                rejected: false,
            };
            this.canceled.set(key, record);
            return { kind: "pending", ...record };
        }
        const hop = this.completed.get(key);
        if (
            this.pairs.has(key) ||
            !hop?.cancellable ||
            !Number.isFinite(hop.started) ||
            !Number.isFinite(time) ||
            time < requirePresent(hop.started)
        )
            return;
        const doc = this.documents.get(hop.last);
        if (doc?.committed || doc?.grant.fulfilled || !doc) return;
        return { kind: "admitted", id: hop.last };
    }

    /**
     * Queries old hop records the browser has confirmed terminated; the business phase still retains these identifiers
     * to prevent late pauses from regaining permission to continue requests.
     */
    isCanceledFetch(id: string, rejectedOnly = false): boolean {
        return [...this.canceled.values()].some((record) => record.id === id && (!rejectedOnly || record.rejected));
    }

    /**
     * Queries the original network identifier retained in the cancellation credential; neither identity nor business
     * phase may let the same network identifier regain authorization through new events.
     */
    isCanceledHandoff(key: string): boolean {
        return this.canceled.has(key);
    }

    /**
     * Validates the cancellation credential and unique pause identifier and registers a one-time rejection; duplicate
     * events do not resend commands, and new identifiers still count against the original authentication budget.
     */
    rejectCanceledHandoff(key: string, id: string, tag: string): boolean {
        const record = this.canceled.get(key);
        if (
            !record ||
            record.tag !== tag ||
            !validId(id) ||
            this.occupiedFetchId(id, key) ||
            (record.id !== undefined && record.id !== id)
        ) {
            this.violation();
            return false;
        }
        if (record.rejected) {
            this.violation();
            return false;
        }
        if (record.id === undefined && !this.withinBudget(1)) return false;
        record.id = id;
        record.rejected = true;
        return true;
    }

    response(id: string, successfulDocument: boolean) {
        const doc = this.documents.get(id);
        if (!doc) return;
        if (successfulDocument) doc.grant.fulfilled = true;
        else {
            doc.grant.valid = false;
            this.documents.delete(id);
            if (doc.kind === "identity" && this.commitListener?.kind === doc.kind) this.commitListener.finish(false);
        }
        this.notifyCommit();
        for (const [key, pair] of this.pairs) this.match(key, pair);
    }

    confirmed(kind: Document["kind"]): boolean {
        return [...this.documents.values()].some((doc) => doc.kind === kind && doc.committed && doc.grant.fulfilled);
    }

    frame(loader: string, owner: Owner) {
        for (const pair of this.pairs.values()) {
            if (pair.superseded && pair.network?.loader === loader) {
                this.violation();
                return;
            }
        }
        for (const record of this.canceled.values()) {
            if (record.loader === loader) record.tag = "";
        }
        for (const doc of this.documents.values()) {
            if (doc.loader === loader && doc.owner === owner) doc.committed = true;
        }
        this.notifyCommit();
    }

    private notifyCommit() {
        const listener = this.commitListener;
        if (listener && this.confirmed(listener.kind)) listener.finish(true);
    }

    async committed(kind: "landing" | "identity" = "landing"): Promise<boolean> {
        if (!this.active || this.commitListener) return false;
        if (this.confirmed(kind)) return true;
        return new Promise((resolve) => {
            const timer = setTimeout(
                () => this.commitListener?.finish(false),
                kind === "landing" ? waitMs : identityTimeoutMs,
            );
            this.commitListener = {
                kind,
                finish: (ok) => {
                    clearTimeout(timer);
                    delete this.commitListener;
                    resolve(ok);
                },
            };
        });
    }

    isContinuing(id: string): boolean {
        return this.continuing.has(id);
    }

    close(preserveInFlight = false): boolean {
        this.active = false;
        this.commitListener?.finish(false);
        this.finishResourceWait();
        const empty = this.pairs.size === 0;
        const abandoned = [...this.pairs.values()];
        this.pairs.clear();
        this.documents.clear();
        this.completed.clear();
        if (!preserveInFlight || !empty) {
            this.continuing.clear();
            this.canceled.clear();
        }
        for (const pair of abandoned) {
            clearTimeout(pair.timer);
            if (pair.paused) this.decide(pair.paused.id, false, pair.paused.type === "Document");
        }
        return empty;
    }
}
