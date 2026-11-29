/**
 * 在认证窗口内关联同一主框架的两类浏览器事件。只保留有限协议标识、来源分类和授权结果，原始请求不进入等待队列。
 */
export type Owner = "APP" | "API" | "IDP" | "OTHER";
export type Admission = "initial" | "initialIdpRead" | "chain" | "landing" | "handoff" | "identity" | "resource";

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
    kind: "landing" | "identity";
    loader: string;
    owner: Owner;
    grant: { valid: boolean; fulfilled: boolean };
    committed: boolean;
}

const waitMs = 15000;
export const identityTimeoutMs = 10000;
const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 256;

/**
 * 逐项计算待配对请求、已使用的导航父跳以及可加载资源的文档标识，另为主框架、当前父跳与响应票据预留十个位置。
 * 普通资源在浏览器确认继续命令后释放，导航历史保留到认证结束。
 * 每次转发前验证父跳与单次使用约束，防止陈旧事件覆盖同一网络请求的下一跳。
 */
export class SsoLineage {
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
     * 导航配对、取消凭据与业务响应共享有限协议标识预算，新增项目超过上限时立即关闭认证而不扩大原有容量。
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

    private continueResource(id: string, admission: Admission) {
        if (this.continuing.has(id)) return this.violation();
        if (!this.withinBudget(1)) return this.decide(id, false, false);
        const turn = {};
        this.continuing.set(id, turn);
        const acknowledge = () => {
            if (this.continuing.get(id) === turn) this.continuing.delete(id);
        };
        this.decide(id, true, false, admission, undefined, acknowledge);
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
         * 身份收口快照中的旧导航只等待浏览器提供真实取消证明，即使其它文档已履约，也不能进入请求继续路径。
         */
        if (pair.superseded) return;
        const { network, paused } = pair;
        if (!network || !paused) return;
        let allowed =
            network.method === paused.method &&
            network.type === paused.type &&
            network.target === paused.target &&
            network.redirected === paused.redirected &&
            (paused.type !== "Document" || this.completed.get(key)?.last === paused.parent) &&
            !this.usedDocumentId(paused.id);
        if (allowed && paused.admission === "resource") {
            const owner = pair.source;
            allowed = !!owner?.valid;
            if (allowed && !owner?.fulfilled) return;
        }
        clearTimeout(pair.timer);
        this.pairs.delete(key);
        if (paused.type !== "Document") {
            if (!allowed) return this.decide(paused.id, false, false);
            this.continueResource(paused.id, paused.admission);
            const waiting = this.resourceWait;
            if (waiting?.pairs.delete(pair) && !waiting.pairs.size) this.finishResourceWait();
            return;
        }
        const documentKind =
            paused.admission === "handoff"
                ? "landing"
                : paused.admission === "landing" || paused.admission === "identity"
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
     * 只等待已经由履约文档证明来源而尚未收到 Fetch 的资源。冻结现有记录，不重建配对计时器，
     * 收到真实配对后重新执行原业务授权检查，等待期间新增请求不扩展本次集合。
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
     * 身份导航开始时冻结已验证的旧业务主文档，后续调用不扩展快照，记录继续占用原有标识和计时预算。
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
     * 识别身份收口前已经冻结或确认取消的旧跳，仅为挂起与拒绝分支提供查找入口，不授予网络权限。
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
     * 核对旧跳的冻结摘要并保存唯一暂停标识，等待浏览器取消证明，换绑或重复标识冲突均使认证失败关闭。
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
     * 仅根据本阶段冻结的旧跳和浏览器时间确认取消并保留拒绝凭证，已批准导航仍沿用原有履约检查。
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
            time >= network.time!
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
            time < hop.started!
        )
            return;
        const doc = this.documents.get(hop.last);
        if (doc?.committed || doc?.grant.fulfilled || !doc) return;
        return { kind: "admitted", id: hop.last };
    }

    /**
     * 查询浏览器已确认终止的旧跳记录，业务阶段仍保留这些标识，防止迟到暂停重新取得继续请求的许可。
     */
    isCanceledFetch(id: string, rejectedOnly = false): boolean {
        return [...this.canceled.values()].some((record) => record.id === id && (!rejectedOnly || record.rejected));
    }

    /**
     * 查询取消凭据中保留的原网络标识，身份和业务阶段均不得让同一网络标识通过新事件重新取得授权。
     */
    isCanceledHandoff(key: string): boolean {
        return this.canceled.has(key);
    }

    /**
     * 校验取消凭证与唯一暂停标识并登记单次拒绝，重复事件不重发命令，新增标识仍计入原有认证额度。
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

    confirmed(kind: "landing" | "identity"): boolean {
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
