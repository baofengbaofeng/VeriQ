/**
 * 本文件编排 Claimed Attempt 的激活、编译、派生子进程与证据收集：崩溃恢复后对账停机：租约耗尽时必须排空进程树。
 */

import { diagnosticFetch } from "../diagnostics.ts";
import {
    mkdtemp,
    access,
    mkdir,
    readFile,
    writeFile,
    copyFile,
    readdir,
    rename,
    open,
    lstat,
    unlink,
    type FileHandle,
} from "node:fs/promises";
import { constants } from "node:fs";
import { basename, join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
    canonicalBytes,
    validateSchema,
    type JobManifestV1,
    type CompletionManifestV1,
    type CompiledAssetBundle,
    type AssetSnapshotV1,
    type ConnectedSourceSnapshotV2,
    type ExecutionSnapshotV1,
    type ConnectedExecutionSnapshotV2,
    type StaticDatasetSelection,
    type EvidenceFileEntryV1,
    type CleanupStatus,
    type PlatformComponents,
} from "@veriq/contracts";
import type { CaseResult } from "@veriq/runner-sdk";
import { RuntimeError } from "../enrollment.ts";
import { leaseDeadline } from "../lease.ts";
import { AgentClient, type Claim } from "../agent/transport.ts";
import { readPending } from "../agent/pending-claim.ts";
import { Heartbeat } from "../agent/heartbeat.ts";
import { isPreSpawnState } from "./pre-spawn.ts";
import { ProcessRecords } from "./records.ts";
import { ProcessSupervisor, type StopReceipt, type OwnedProcess } from "./processes.ts";
import { EventBuffer } from "./events.ts";
import { HttpDatasetTransfers, AttemptBroker, createDarwinBrokerDirectory } from "./broker.ts";
import { requireDarwinSource, type DarwinSourceCapability, type DarwinSourceState } from "./darwin-source.ts";
import { matchesControlledClaim } from "./darwin-proof.ts";
import { WindowsAttemptJournal } from "./windows-journal.ts";
import { allocateScratch, monitorStorage, retireScratch, type DataCleanup, type TaskAllocation } from "./storage.ts";
import { storagePauseReason } from "./storage-admission.ts";
import { loadRelease, sha256 } from "./release.ts";
import { developmentExecutionPaths, containedPath, type ExecutionPaths } from "./paths.ts";
import { browserMode, requireBrowserExecutableMode, type BrowserMode } from "../browser-policy.ts";
import { offlineWorkerEnvironment } from "../offline/worker-environment.ts";
import { privateDirectory, readBoundedFile } from "../offline/config.ts";
/**
 * 公开接口 ClaimedAttempt 绑定一次认领结果与收发单调时刻：供 leaseDeadline 换算与 runAttempt 使用。
 */
export interface ClaimedAttempt {
    runnerId?: string;
    claimRequestId?: string;
    claim: Claim;
    requestStarted: number;
    responseReceived: number;
}
/**
 * 公开接口 LocalEvidence 描述本机证据文件条目：含契约 FileEntry、证据种类与本地路径：上传前不离开 Attempt 工作区。
 */
export interface LocalEvidence {
    file: EvidenceFileEntryV1;
    kind: "TRACE" | "DOWNLOAD" | "LOG" | "SOURCE" | "MANIFEST" | "HTML" | "JUNIT" | "SCREENSHOT";
    localPath: string;
}
/**
 * 公开接口 AttemptResult 汇总一次 Attempt 的完成清单、停机回执以及本机证据文件列表（AttemptResult）。
 */
export interface AttemptResult {
    completion?: CompletionManifestV1;
    stop: StopReceipt;
    files: LocalEvidence[];
    dataCleanup?: DataCleanup;
}
/**
 * 公开接口 SupervisorOptions 配置监督器根目录、AgentClient、发行目录、浏览器可执行文件与存储上限。
 */
export interface SupervisorOptions {
    root: string;
    client: AgentClient;
    releaseDirectory: string;
    browserExecutable: string;
    browserMode?: BrowserMode;
    /**
     * 在线 Runtime 读取已通过沙箱交互自检的实际浏览器版本，只在启动测试型作业时传给运行进程。
     */
    browserVersion?: string;
    storageLimit?: number;
    /**
     * 本机可信调用方可设定正安全整数下限，未设定时每卷保留五百一十二 MiB；任务内容无法更改这项准入。
     */
    minimumFreeBytes?: number;
    /**
     * 源码宿主能力只接收工厂签发的当前对象，构造器实际验证品牌与平台后才允许 Darwin 业务；任务、profile 和 renderer
     * JSON 都没有构造这项非序列化能力的路径，安装就绪仍由独立发行入口负责。
     */
    darwinSource?: DarwinSourceCapability;
    /**
     * 独立安装入口提供已验证的角色与辅助模块物理路径，缺省只适用于现有源码开发调用；业务 Job 不可覆盖这个宿主设置，
     * Runner 子进程继续继承自身固定 Node 的 execPath。
     */
    execution?: ExecutionPaths;
}
type AttemptJournal = import("./windows-journal.ts").WindowsAttemptRecord;
type RecoveredAttempt = StopReceipt & { claimRequestId?: string };
const json = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, "utf8")) as T;
/**
 * 公开类 ExecutionSupervisor 驱动单次 Attempt 全生命周期：含激活、编译装配、进程监护、事件上报与恢复对账。
 */
export class ExecutionSupervisor {
    readonly processes: ProcessSupervisor;
    private readonly source: DarwinSourceState | undefined;
    private readonly minimumFreeBytes: bigint;
    private completed: AttemptJournal | undefined;
    constructor(private options: SupervisorOptions) {
        browserMode(options.browserMode);
        const minimumFreeBytes = options.minimumFreeBytes === undefined ? 512 * 1024 ** 2 : options.minimumFreeBytes;
        if (!Number.isSafeInteger(minimumFreeBytes) || minimumFreeBytes < 1) {
            throw new Error("INVALID_MINIMUM_FREE_BYTES");
        }
        this.minimumFreeBytes = BigInt(minimumFreeBytes);
        if (options.darwinSource !== undefined) this.source = requireDarwinSource(options.darwinSource);
        this.processes = new ProcessSupervisor(
            join(options.root, "processes"),
            500,
            options.execution?.guardianExecutable,
            options.darwinSource,
        );
    }
    /**
     * 领取准入与正式分配共享同一工作父目录和暂存根，按实际选择的路径观测卷容量，避免宿主入口各自推导。
     */
    checkStorageAdmission() {
        return storagePauseReason(
            this.options.root,
            this.workDirectory(),
            this.temporaryDirectory(),
            this.minimumFreeBytes,
        );
    }
    private workDirectory() {
        return join(this.options.root, "work");
    }
    private temporaryDirectory() {
        return this.source?.temporaryDirectory ?? tmpdir();
    }
    private async journal(value: AttemptJournal) {
        /**
         * 在线日志只接受可核文件和父目录提交的实现，Darwin 持有真实 B 目录完成发布，Linux 保留原 proc 描述符路径；
         * Windows 原路径缺少父目录持久承诺仍拒绝，任何刷新或关闭不确定都阻止派生，不以
         * 普通字符串写入回退。
         */
        if (process.platform === "darwin" && this.source) {
            const parent = this.source.native.openPrivateDirectory(join(this.options.root, "attempts"), true);
            try {
                const bytes = Buffer.from(JSON.stringify(value));
                if (bytes.length > 65536) throw new Error("ATTEMPT_JOURNAL_LIMIT");
                /**
                 * B 内部临时名固定为 UUID，另以原 A2 名称先发布同 Attempt 的启动意图；最终日志与意图退休全部确认后才算
                 * 提交，任何一步不确定都保留可识别 staging 或原生孤立项，不借错误回
                 * 滚删除未知发布。
                 */
                const staging = `${value.claim.attemptId}.json.${randomUUID()}`;
                parent.createExclusive(staging).close();
                parent.replace(staging, `.${randomUUID()}.tmp`, bytes, 65536);
                parent.replace(`${value.claim.attemptId}.json`, `.${randomUUID()}.tmp`, bytes, 65536);
                parent.remove(staging, 65536);
            } finally {
                parent.close();
            }
            return;
        }
        /**
         * Windows 用真实私有 SQLite 的 FULL/WAL 提交承载 Claim 与围栏，祖先链保持至数据库关闭；这项平台分支不调用目录
         * fsync，也不更改原生 Job 的全后代排空要求，关闭或提交失败仍
         * 直接阻止派生。
         */
        if (process.platform === "win32") {
            const journal = await WindowsAttemptJournal.open(this.options.root);
            try {
                await journal.requireNoLegacy();
                journal.save(value);
            } finally {
                journal.close();
            }
            return;
        }
        if (process.platform !== "linux") throw new Error("ONLINE_JOURNAL_DURABILITY_UNSUPPORTED");
        const directory = join(this.options.root, "attempts");
        await privateDirectory(directory);
        const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        const path = join(`/proc/self/fd/${parent.fd}`, `${value.claim.attemptId}.json`);
        const temporary = `${path}.${randomUUID()}`;
        let staged: FileHandle | undefined,
            published = false;
        try {
            const info = await parent.stat();
            if (info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o700)
                throw new Error("UNSAFE_CONFIGURATION");
            staged = await open(temporary, "wx", 0o600);
            await staged.writeFile(JSON.stringify(value));
            await staged.sync();
            await rename(temporary, path);
            published = true;
            /**
             * 文件刷新仅保证临时对象内容，目录刷新才确认原子发布的名称；任何一次失败都向上传播，派生门不会因为内存状态
             * 已改写或磁盘上偶然可见新内容而提前打开。
             */
            await parent.sync();
        } catch (error) {
            /**
             * 只退休本次 wx 创建且尚未发布的原始临时 inode，旧 staging 和被替换的名称都保留以供显式恢复；写入、刷新或
             * rename 失败不能留下自有可清理垃圾，也不能借清理掩盖未知提交或删除别人的
             * 记录。
             */
            if (staged && !published) {
                const owned = await staged.stat();
                const current = await lstat(temporary).catch((missing) => {
                    if ((missing as NodeJS.ErrnoException).code !== "ENOENT") throw missing;
                });
                if (current?.isFile() && current.dev === owned.dev && current.ino === owned.ino) {
                    await unlink(temporary);
                    await parent.sync();
                }
            }
            throw error;
        } finally {
            try {
                await staged?.close();
            } finally {
                await parent.close();
            }
        }
    }
    /**
     * 未派生判定只接受当前明确提交完成的前置状态，既不依赖内存 child 句柄缺失也不解释错误 reason；
     * 恢复还必须排除私有原生记录中的启动意图，以免旧发布窗口中的不一致被当成容量释放授权。
     */
    private async unspawned(record: AttemptJournal, committed: boolean): Promise<StopReceipt | undefined> {
        if (
            !committed ||
            (process.platform !== "linux" && process.platform !== "win32" && !this.source) ||
            !isPreSpawnState(record.state, "ONLINE")
        )
            return;
        /**
         * 旧日志的发布曾缺父目录刷新，单看白名单还不足以排除残留原生启动意图；通过既有私有记录会话检查同一 Attempt
         * 的进程与证明成员，任一存在或读取不确定都转交真实停止而非推断根进程消失。
         */
        try {
            const records = await ProcessRecords.open(join(this.options.root, "processes"));
            if (records) {
                try {
                    for (const suffix of [
                        "process.json",
                        "drained.json",
                        ...(this.source ? ["controlled.json"] : []),
                    ]) {
                        try {
                            await records.read(`${record.claim.attemptId}.${suffix}`, 65536);
                            return;
                        } catch (error) {
                            if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
                        }
                    }
                } finally {
                    await records.close();
                }
            }
        } catch {
            return;
        }
        return {
            attemptId: record.claim.attemptId,
            processStopped: true,
            processStopScope: "NO_PROCESS_SPAWNED",
            reason: "NO_PROCESS_SPAWNED",
            stoppedAt: new Date().toISOString(),
        };
    }
    /**
     * 公开方法 terminateAttempt 委托实际平台拥有者完成停止，Darwin 调用链可传同一进程单调时钟的绝对期限；
     * 在线执行在首停时夹紧剩余租约，恢复读取不续借新的业务授权，未知回执不能释放容量或被 ACK 替代。
     */
    terminateAttempt(id: string, reason: string, deadlineMonotonicMs?: number) {
        return this.processes.terminateAttempt(id, reason, deadlineMonotonicMs);
    }
    /**
     * 恢复尝试终止日志记录的残留进程，并向控制面对账后返回原有停机回执；暂存处置通过独立通知交付本机状态。
     */
    async recover(onCleanup?: (value: DataCleanup) => void, runnerId?: string): Promise<RecoveredAttempt[]> {
        if (process.platform === "win32") return this.recoverWindows(onCleanup, runnerId);
        const directory = join(this.options.root, "attempts");
        const receipts: RecoveredAttempt[] = [];
        /**
         * 恢复中的白名单是容量释放依据，必须复用实际私有记录能力读取，不能按路径跟随链接或接受宽权限文件；
         * 同一只读会话保持目录身份，旧历史也不会在核验前被收紧权限或改写。
         */
        const records = await ProcessRecords.open(directory);
        if (!records) return receipts;
        try {
            const { names, interrupted } = await records.journalNames();
            const recovered = new Set<string>();
            for (const name of names) {
                if (!name.endsWith(".json")) continue;
                const record = (await records.read(name, 65536)) as AttemptJournal;
                if (name !== record.claim.attemptId + ".json") throw new Error("ATTEMPT_JOURNAL_ID_MISMATCH");
                /**
                 * 临时对象可能包含尚未结清的 SPAWNING，即便旧正式日志仍是前置状态也不能走未派生快捷路径；只隔离受影响
                 * Attempt，其余正式日志继续执行原有内核停止核验和对账。
                 */
                let stop =
                    (await this.unspawned(record, !interrupted.has(record.claim.attemptId))) ??
                    (await this.terminateAttempt(record.claim.attemptId, "AGENT_RECOVERY"));
                if (
                    process.platform === "darwin" &&
                    stop.processStopped &&
                    stop.processStopScope === "CONTROLLED_WORKER_BROWSER" &&
                    !(await this.controlledClaim(record.claim))
                )
                    stop = {
                        attemptId: record.claim.attemptId,
                        processStopped: false,
                        reason: "CONTROLLED_OWNER_MISMATCH",
                        stoppedAt: new Date().toISOString(),
                    };
                recovered.add(record.claim.attemptId);
                if (
                    interrupted.has(record.claim.attemptId) &&
                    !stop.processStopped &&
                    stop.reason === "UNKNOWN_PROCESS"
                )
                    stop.reason = "JOURNAL_STAGING_UNCONFIRMED";
                receipts.push(
                    await this.recoverRecord(
                        record,
                        stop,
                        runnerId,
                        onCleanup,
                        () => this.journal(record),
                        () => records.archiveAttempt(record),
                        !interrupted.has(record.claim.attemptId),
                    ),
                );
            }
            /**
             * 仅有临时成员时没有已提交 Claim 或 fence 可用于网络对账，仍返回明确未知以阻止 claimLoop 再认领；
             * 不删除旧文件，不凭临时 JSON 内容发信号或制造未派生成功，其他已提交 Atte
             * mpt 的对账已经完成。
             */
            for (const id of interrupted) {
                if (!recovered.has(id))
                    receipts.push({
                        attemptId: id,
                        processStopped: false,
                        reason: "JOURNAL_STAGING_UNCONFIRMED",
                        stoppedAt: new Date().toISOString(),
                    });
            }
        } finally {
            await records.close();
        }
        return receipts;
    }
    /**
     * Windows 恢复只从已经完成 SQLite 提交的原始 Claim 取得 fence，旧 JSON 或 staging 一律要求显式人工恢复；
     * 孤立进程成员不被忽略，持久前置状态仍必须没有任何原生启动意图，真正派生过
     * 的 Attempt 始终使用 Job 排空证明。
     */
    private async recoverWindows(
        onCleanup?: (value: DataCleanup) => void,
        runnerId?: string,
    ): Promise<RecoveredAttempt[]> {
        const journal = await WindowsAttemptJournal.open(this.options.root);
        const receipts: RecoveredAttempt[] = [];
        let processes: ProcessRecords | undefined;
        try {
            await journal.requireNoLegacy();
            const ids = new Set<string>();
            for (const record of journal.records()) ids.add(record.claim.attemptId);
            processes = await ProcessRecords.open(join(this.options.root, "processes"));
            const processNames = (await processes?.names()) ?? [];
            if (processNames.length) {
                for await (const record of WindowsAttemptJournal.archived(this.options.root))
                    ids.add(record.claim.attemptId);
            }
            for (const name of processNames) {
                const match = /^([a-zA-Z0-9_-]{1,100})\.(?:process|drained)\.json$/.exec(name);
                if (!match || !ids.has(match[1]!)) throw new Error("WINDOWS_ORPHAN_PROCESS_RECOVERY_REQUIRED");
            }
            for (const record of journal.records()) {
                const stop =
                    (await this.unspawned(record, true)) ??
                    (await this.terminateAttempt(record.claim.attemptId, "AGENT_RECOVERY"));
                receipts.push(
                    await this.recoverRecord(
                        record,
                        stop,
                        runnerId,
                        onCleanup,
                        () => journal.save(record),
                        () => journal.archive(record),
                        true,
                    ),
                );
            }
            return receipts;
        } finally {
            try {
                await processes?.close();
            } finally {
                journal.close();
            }
        }
    }
    private async recoverRecord(
        record: AttemptJournal,
        stop: StopReceipt,
        runnerId: string | undefined,
        onCleanup: ((value: DataCleanup) => void) | undefined,
        save: () => Promise<void> | void,
        archive: () => Promise<void> | void,
        canArchive: boolean,
    ): Promise<RecoveredAttempt> {
        // 换绑后仍须在本机核验原进程已经停止才能继续认领；服务端的原容量和归档须由获得授权的旧主体结算。
        if (record.runnerId !== undefined && validateSchema("Id", record.runnerId).length)
            throw new Error("ATTEMPT_JOURNAL_PRINCIPAL_INVALID");
        if (record.runnerId && runnerId && record.runnerId !== runnerId) return stop;
        if (stop.processStopped && stop.processStopScope !== "NO_PROCESS_SPAWNED") record.state = "STOPPED";
        record.dataCleanup = await retireScratch(this.options.root, this.temporaryDirectory(), record, stop);
        record.stop = stop;
        onCleanup?.(record.dataCleanup);
        try {
            await save();
        } catch (error) {
            if (process.platform === "win32") throw error;
            canArchive = false;
            if (stop.processStopScope === "NO_PROCESS_SPAWNED")
                stop = {
                    attemptId: record.claim.attemptId,
                    processStopped: false,
                    reason: "JOURNAL_COMMIT_UNCONFIRMED",
                    stoppedAt: new Date().toISOString(),
                };
        }
        let acknowledgement: PlatformComponents["schemas"]["ReconcileDTO"];
        try {
            acknowledgement = await this.reconcile(record.claim, stop, "PENDING");
        } catch (error) {
            // 旧日志缺少设备标识，只有服务端明确拒绝当前主体时才保留原件待原主体处理，其余错误继续等待重试。
            if (
                runnerId &&
                !record.runnerId &&
                error instanceof RuntimeError &&
                error.status === 403 &&
                error.code === "ATTEMPT_FORBIDDEN"
            )
                return stop;
            throw error;
        }
        if (
            canArchive &&
            stop.processStopped &&
            acknowledgement?.capacityReleased === true &&
            acknowledgement.attemptId === record.claim.attemptId
        ) {
            if (runnerId && !record.runnerId) {
                record.runnerId = runnerId;
                await save();
            }
            // 待定文件清除前重启仍须匹配原请求，因此保留匹配或读取失败的活动日志，直到后续恢复确认可归档。
            if (!record.claimRequestId || !(await this.mayHavePending(record.claimRequestId))) await archive();
        }
        return { ...stop, ...(record.claimRequestId ? { claimRequestId: record.claimRequestId } : {}) };
    }

    private async mayHavePending(id: string) {
        try {
            return (await readPending(this.options.root, true))?.clientRequestId === id;
        } catch {
            return true;
        }
    }

    async archiveCompleted(claim: Claim): Promise<void> {
        const record = this.completed;
        this.completed = undefined;
        if (!record || record.claim !== claim) return;
        if (process.platform === "win32") {
            const journal = await WindowsAttemptJournal.open(this.options.root);
            try {
                await journal.archive(record);
            } finally {
                journal.close();
            }
        } else {
            const records = await ProcessRecords.open(join(this.options.root, "attempts"));
            if (!records) throw new Error("ATTEMPT_JOURNAL_MISSING");
            try {
                await records.archiveAttempt(record);
            } finally {
                await records.close();
            }
        }
    }

    /**
     * 历史停止证明除了内部过程与 proof 配对，还必须匹配当前已提交 Claim 的原始 fence 和任务类型；恢复不能用同一
     * Attempt 名称借取另一代或另一种浏览器计划，读取或关闭不确定都保留未知容量，不重建任
     * 何活进程所有权。
     */
    private async controlledClaim(claim: Claim): Promise<boolean> {
        let records: ProcessRecords | undefined;
        let closeError: unknown;
        let outcome = false;
        try {
            records = await ProcessRecords.open(join(this.options.root, "processes"));
            outcome =
                !!records &&
                matchesControlledClaim(await records.read(`${claim.attemptId}.process.json`, 65536), claim);
        } catch {
            outcome = false;
        } finally {
            try {
                await records?.close();
            } catch (error) {
                closeError = error;
            }
        }
        if (closeError !== undefined) return false;
        return outcome;
    }
    private reconcile(claim: Claim, stop: StopReceipt, cleanupStatus: CleanupStatus) {
        return this.options.client.request<PlatformComponents["schemas"]["ReconcileDTO"]>(
            `/api/v1/runtime/attempts/${claim.attemptId}/reconcile`,
            "POST",
            {
                fencingToken: claim.fencingToken,
                processStopped: stop.processStopped,
                ...(stop.processStopScope !== undefined ? { processStopScope: stop.processStopScope } : {}),
                cleanupStatus,
                stoppedAt: stop.stoppedAt,
            },
        );
    }
    /**
     * 公开方法 runAttempt 在租约预算内激活并执行一次 Claim：心跳、存储监控与 fencing 贯穿全程：完成后上传证据并提交
     * CompletionManifest。
     */
    async runAttempt(assignment: ClaimedAttempt, signal: AbortSignal): Promise<AttemptResult> {
        this.completed = undefined;
        const { claim } = assignment;
        leaseDeadline(
            { ...claim, leaseExpiresAt: claim.expiresAt },
            assignment.requestStarted,
            assignment.responseReceived,
        );
        if (process.platform !== "linux" && process.platform !== "win32" && !this.source)
            throw new Error("UNSUPPORTED_PROCESS_PLATFORM");
        const executionPaths = this.options.execution ?? developmentExecutionPaths();
        const workParent = this.workDirectory();
        const work = join(workParent, claim.attemptId);
        const record: AttemptJournal = {
            claim,
            state: "ALLOCATED",
            work,
            ...(assignment.runnerId ? { runnerId: assignment.runnerId } : {}),
            ...(assignment.claimRequestId ? { claimRequestId: assignment.claimRequestId } : {}),
        };
        let journalCommitted = false;
        const commit = async () => {
            /**
             * 每次提交开始先撤销内存中的持久判定，异常时不恢复旧白名单；尤其 ACTIVATING 或 ACTIVATED 写入出错不能被
             * catch 当作已落盘的未派生证明，SPAWNING 提交成功才允许实际派生
             * 。
             */
            journalCommitted = false;
            await this.journal(record);
            journalCommitted = true;
        };
        // 首次提交先保存用于恢复的原始领取与待定标识；提交成功后才允许创建工作目录和本次尝试的暂存。
        await commit();
        await privateDirectory(workParent);
        await mkdir(work, { mode: 0o700 });
        await privateDirectory(work);
        const brokerDirectory = this.source ? await createDarwinBrokerDirectory() : undefined;
        let tmp: string;
        try {
            tmp = await mkdtemp(join(this.temporaryDirectory(), "veriq-a-"));
            if (this.source) this.source.native.openPrivateDirectory(tmp, false).close();
        } catch (error) {
            await brokerDirectory?.close();
            throw error;
        }
        record.allocation = await allocateScratch(this.options.root, work, tmp);
        try {
            await commit();
        } catch (error) {
            // 补写分配身份失败时保留已建的工作目录与暂存以供恢复核对，避免按可能已被替换的路径删除现场。
            await brokerDirectory?.close();
            throw error;
        }
        const client = this.options.client,
            events = new EventBuffer(claim, client),
            controller = new AbortController();
        const cleanupAuthority = new AbortController();
        let declaredCancelCleanup = false,
            startedBusiness = false,
            pageCleanupDeadline: number | undefined;
        let reason: string | undefined,
            child: OwnedProcess | undefined,
            liveTransfers: HttpDatasetTransfers | undefined,
            broker: AttemptBroker | undefined,
            monitor: ReturnType<typeof monitorStorage> | undefined;
        let stop: StopReceipt | undefined, caseResult: CaseResult | undefined, manifest: JobManifestV1 | undefined;
        const files: LocalEvidence[] = [];
        let startIssued = false,
            stopOperation: Promise<StopReceipt> | undefined;
        let privateEndpoint: string | undefined,
            retainPrivateReports = false;
        const pendingDownloads: string[] = [];
        const privacyReporter = join(work, "node_modules/@veriq/runner-sdk/src/endpoint-json-reporter.js");
        let heartbeat!: Heartbeat;
        /**
         * 第一次停止同步保存唯一操作，正在 await start 的调用也已经拥有后端登记而必须关闭准入；Darwin
         * 预算在此夹紧租约剩余量减一秒，之后 catch 与正常收尾复用同一 promise，不先等待业务
         * ACK 或退出再发送取消。
         */
        const stopOnce = (why: string) =>
            (stopOperation ??= this.terminateAttempt(
                claim.attemptId,
                why,
                this.source ? performance.now() + Math.max(0, heartbeat.remaining() - 1000) : undefined,
            ));
        const stopRequest = (why: string) => {
            const authorizedCancel = why === "USER_CANCELLED_WITH_CLEANUP";
            const stopReason = authorizedCancel ? "USER_CANCELLED" : why;
            reason ??= stopReason;
            const available = heartbeat ? heartbeat.remaining() - 4000 : 0;
            if (
                authorizedCancel &&
                startedBusiness &&
                declaredCancelCleanup &&
                reason === "USER_CANCELLED" &&
                !cleanupAuthority.signal.aborted &&
                available > 1000
            ) {
                pageCleanupDeadline ??= performance.now() + Math.min(12000, available);
                controller.abort();
                return;
            }
            cleanupAuthority.abort();
            controller.abort();
            if (this.source && startIssued) void stopOnce(reason).catch(() => {});
        };
        const aborted = () => stopRequest("USER_CANCELLED");
        signal.addEventListener("abort", aborted, { once: true });
        if (signal.aborted) aborted();
        heartbeat = new Heartbeat(client, claim, assignment.requestStarted, assignment.responseReceived, stopRequest);
        heartbeat.start();
        let flushTimer: ReturnType<typeof setInterval> | undefined;
        const content = (hash: string) =>
            `/api/v1/runtime/workspaces/${manifest!.workspaceId}/attempts/${claim.attemptId}/content/${hash}`;
        const write = async (path: string, bytes: Uint8Array) => {
            if (
                path.startsWith("/") ||
                path.split("/").some((p) => !p || p === "." || p === "..") ||
                path.includes("\\")
            )
                throw new Error("UNSAFE_FILE_PATH");
            await mkdir(dirname(join(work, path)), { recursive: true, mode: 0o700 });
            await writeFile(join(work, path), bytes, { mode: 0o600, flag: "wx" });
        };
        let total = 0;
        const download = async (hash: string) => {
            const bytes = await client.download(content(hash), hash, claim, controller.signal);
            total += bytes.length;
            if (total > 128 * 1024 * 1024) throw new Error("CLOSURE_LIMIT");
            return bytes;
        };
        let result: AttemptResult;
        let dataCleanup: DataCleanup | undefined;
        try {
            const raw = await client.download(claim.snapshotUrl, claim.snapshotSha256, claim, controller.signal);
            manifest = JSON.parse(Buffer.from(raw).toString()) as JobManifestV1;
            if (
                validateSchema("JobManifestV1", manifest).length ||
                manifest.jobId !== claim.jobId ||
                manifest.kind !== claim.jobKind
            )
                throw new Error("ASSIGNMENT_MISMATCH");
            const release = await loadRelease(this.options.releaseDirectory, manifest.engineVersion);
            const subject = await download(manifest.snapshotSha256);
            const incoming = JSON.parse(Buffer.from(subject).toString());
            if (incoming.workspaceId !== manifest.workspaceId) throw new Error("WORKSPACE_MISMATCH");
            if (
                manifest.kind === "VALIDATE" &&
                (incoming.schemaVersion === "2.0"
                    ? validateSchema("ConnectedSourceSnapshotV2", incoming).length
                    : validateSchema("AssetSnapshotV1", incoming).length ||
                      incoming.assets.some((asset: { kind: string }) => asset.kind === "DATASET"))
            )
                throw new Error("CONNECTED_SOURCE_REQUIRED");
            let execution: ExecutionSnapshotV1 | ConnectedExecutionSnapshotV2 | undefined,
                bundle: CompiledAssetBundle | undefined;
            if (manifest.kind === "TEST") {
                if (manifest.executionSnapshotSha256 !== manifest.snapshotSha256)
                    throw new Error("EXECUTION_BINDING_MISMATCH");
                execution = incoming as ExecutionSnapshotV1 | ConnectedExecutionSnapshotV2;
                if (
                    (execution.schemaVersion === "2.0"
                        ? validateSchema("ConnectedExecutionSnapshotV2", execution).length
                        : validateSchema("ExecutionSnapshotV1", execution).length ||
                          execution.dataRow ||
                          execution.datasetVersionId ||
                          execution.datasetBindings) ||
                    execution.workspaceId !== manifest.workspaceId ||
                    execution.caseExecutionId !== manifest.caseExecutionId ||
                    execution.caseVersionId !== manifest.caseVersionId
                )
                    throw new Error("EXECUTION_BINDING_MISMATCH");

                const descriptor = await download(manifest.compiledBundleSha256);
                bundle = JSON.parse(Buffer.from(descriptor).toString()) as CompiledAssetBundle;
                if (validateSchema("CompiledAssetBundle", bundle).length) throw new Error("INVALID_COMPILED_BUNDLE");
                const member = bundle.files.find((file) => file.path === "source/asset-snapshot.json");
                if (!member) throw new Error("SOURCE_CONTEXT_REQUIRED");
                const sourceBytes = await download(member.sha256);
                const source = JSON.parse(Buffer.from(sourceBytes).toString());
                if (
                    sourceBytes.length !== member.sizeBytes ||
                    source.workspaceId !== manifest.workspaceId ||
                    source.sourceHash !== execution.assetSourceHash ||
                    bundle.sourceHash !== source.sourceHash ||
                    (execution.schemaVersion === "2.0"
                        ? validateSchema("ConnectedSourceSnapshotV2", source).length
                        : validateSchema("AssetSnapshotV1", source).length ||
                          source.assets.some((asset: { kind: string }) => asset.kind === "DATASET"))
                )
                    throw new Error("CONNECTED_SOURCE_REQUIRED");
                const selectedCaseVersionId = execution.caseVersionId;
                const selected = (source as AssetSnapshotV1 | ConnectedSourceSnapshotV2).assets.find(
                    (asset) => asset.kind === "CASE" && asset.versionId === selectedCaseVersionId,
                );
                declaredCancelCleanup =
                    selected?.kind === "CASE" &&
                    selected.document.lifecycle?.cleanup?.some(({ on }) => on === "CANCELLED") === true;
                await write("source/asset-snapshot.json", sourceBytes);
                await write("execution.json", subject);
                await write("bundle.json", descriptor);
            } else if (manifest.kind === "VALIDATE") await write("source/asset-snapshot.json", subject);
            // 本地生成的用例文件只允许来自已批准发行的重新编译，远端旧包中的上下文与附加文件不会被直接写入任务目录。
            for (const [path, bytes] of Object.entries(release.files)) await write(path, bytes);
            await write("subject.json", subject);
            const frozen = execution ?? JSON.parse(Buffer.from(subject).toString());
            if (frozen.workspaceId !== manifest.workspaceId) throw new Error("WORKSPACE_MISMATCH");
            if (manifest.kind === "CLEANUP") {
                const identity = frozen.environment?.fixtureIdentity;
                if (
                    frozen.namespace !== manifest.namespace ||
                    frozen.fixtureVersionId !== manifest.fixtureVersionId ||
                    !identity ||
                    !frozen.caseExecutionId ||
                    ![1, 2].includes(frozen.attemptNo) ||
                    frozen.secretVersions?.length !== 1 ||
                    frozen.secretVersions[0].secretRef !== identity.secretRef ||
                    frozen.secretVersions[0].versionId !== identity.secretVersionId
                )
                    throw new Error("INVALID_CLEANUP_SUBJECT");
            }
            const datasetProtected = !!(
                execution?.datasetVersionId || Object.keys(execution?.datasetBindings ?? {}).length
            );
            let browserExecutable = this.options.browserExecutable;
            if (manifest.kind === "TEST")
                browserExecutable = await requireBrowserExecutableMode(browserExecutable, this.options.browserMode);
            const workerEnvironment = offlineWorkerEnvironment(
                tmp,
                join(work, "provider.mjs"),
                manifest.kind !== "TEST" || browserMode(this.options.browserMode) === "headless",
                process.env,
                { runnerExecutable: executionPaths.runnerExecutable },
            );
            if (manifest.kind === "TEST") {
                try {
                    await access(browserExecutable, constants.X_OK);
                } catch {
                    throw new Error("BROWSER_PREFLIGHT_FAILED");
                }
            }
            const selectedRole = execution?.environment.roles.find((role) => role.roleKey === execution?.roleKey);
            const browserSso = execution?.authAdapters?.some(
                (adapter) =>
                    adapter.versionId === selectedRole?.authAdapterVersionId &&
                    adapter.configuration.kind === "BROWSER_SSO",
            );
            if (browserSso && execution?.browser !== "chromium") throw new Error("SSO_SCOPE_UNAVAILABLE");
            // 登录页和回跳地址可能在失败前进入浏览器证据，锁定角色采用浏览器认证时从进程启动起关闭原始制品。
            // 仅有认证保护不得赋予读取数据集的权限，传输授权仍使用原来的冻结数据绑定判定。
            const evidenceProtected = datasetProtected || browserSso === true;
            let loading = false,
                compiled = false;
            let transfer: { bytes: Uint8Array; id: string; next: number } | undefined;
            liveTransfers = new HttpDatasetTransfers(async (selection, signal) => {
                if (
                    !compiled ||
                    manifest?.kind !== "TEST" ||
                    !datasetProtected ||
                    !Object.values(execution?.datasetBindings ?? {}).includes(selection.versionId)
                )
                    throw new Error("DATASET_NOT_ASSIGNED");
                return client.binary(
                    `/api/v1/runtime/attempts/${claim.attemptId}/datasets/http`,
                    claim,
                    signal,
                    undefined,
                    selection,
                );
            }, controller.signal);
            broker = new AttemptBroker(join(brokerDirectory?.path ?? tmp, "control.sock"), async (message) => {
                if (message.type === "compiled" && manifest!.kind === "TEST") {
                    compiled = true;
                    return {};
                }
                if (message.type === "httpDataset") return liveTransfers!.receive(message);
                if (message.type === "dataset") {
                    if (controller.signal.aborted || frozen.schemaVersion !== "2.0")
                        throw new Error("ATTEMPT_STOPPING");
                    if (message.selection) {
                        if (loading || transfer || validateSchema("StaticDatasetSelection", message.selection).length)
                            throw new Error("INVALID_DATASET_TRANSFER");
                        const selection = message.selection as StaticDatasetSelection;
                        if ((manifest!.kind === "VALIDATE") !== (selection.selection === "VALIDATION_SOURCE"))
                            throw new Error("DATASET_NOT_ASSIGNED");
                        if (
                            compiled &&
                            selection.selection === "DATASET" &&
                            !Object.values(execution?.datasetBindings ?? {}).includes(selection.versionId)
                        )
                            throw new Error("DATASET_NOT_ASSIGNED");
                        loading = true;
                        let bytes: Uint8Array;
                        try {
                            bytes = await client.binary(
                                `/api/v1/runtime/attempts/${claim.attemptId}/datasets/static`,
                                claim,
                                controller.signal,
                                undefined,
                                selection,
                            );
                        } finally {
                            loading = false;
                        }
                        if (controller.signal.aborted || !bytes.length || bytes.length > 16 * 1024 * 1024)
                            throw new Error("DATASET_TRANSFER_LIMIT");
                        transfer = { bytes, id: randomUUID(), next: 0 };
                    } else if (!transfer || message.id !== transfer.id || message.offset !== transfer.next)
                        throw new Error("INVALID_DATASET_TRANSFER");
                    const { bytes, id, next } = transfer!;
                    const part = Buffer.from(bytes.subarray(next, next + 32768)).toString("base64");
                    transfer!.next = Math.min(next + 32768, bytes.length);
                    if (transfer!.next === bytes.length) transfer = undefined;
                    return { id, size: bytes.length, offset: next, part };
                }
                if (message.type === "credential") {
                    if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
                    const reference = message.reference as {
                        workspaceId: string;
                        secretRef: string;
                        versionId: string;
                    };
                    if (
                        reference.workspaceId !== manifest!.workspaceId ||
                        !frozen.secretVersions?.some(
                            (s: { secretRef: string; versionId: string }) =>
                                s.secretRef === reference.secretRef && s.versionId === reference.versionId,
                        )
                    )
                        throw new Error("SECRET_NOT_FROZEN");
                    // 只有引用与工作区及冻结凭据版本匹配时，才向控制面凭据接口发送设备授权和本次尝试的租约证明。
                    // 该请求禁止重定向，设备授权头不会用于业务站点请求。
                    return this.resolveCredential(claim, reference, controller.signal);
                }
                if (message.type === "status")
                    return {
                        cancelled: controller.signal.aborted,
                        cleanupAllowed:
                            !cleanupAuthority.signal.aborted &&
                            (pageCleanupDeadline === undefined || performance.now() < pageCleanupDeadline - 1000) &&
                            heartbeat.remaining() > 1000,
                    };
                if (message.type === "event") {
                    const event = message.event as Parameters<EventBuffer["sdk"]>[0];
                    await events.sdk(event);
                    if (event.type === "CASE_FINISHED") caseResult = event.result;
                    return {};
                }
                if (message.type === "restricted") {
                    const evidence = message.evidence as {
                        kind: "DOWNLOAD";
                        path: string;
                        sensitivity: "CREDENTIAL_RESTRICTED";
                    };
                    if (
                        evidenceProtected ||
                        evidence.kind !== "DOWNLOAD" ||
                        evidence.sensitivity !== "CREDENTIAL_RESTRICTED" ||
                        !containedPath(this.source ? join(work, "downloads") : tmp, resolve(evidence.path))
                    )
                        throw new Error("UNSAFE_EVIDENCE");
                    if (this.source) {
                        pendingDownloads.push(evidence.path);
                        return {};
                    }
                    const bytes = await readFile(evidence.path);
                    const name = `download-${files.length}.bin`;
                    await writeFile(join(work, name), bytes, { mode: 0o600, flag: "wx" });
                    files.push({
                        kind: "DOWNLOAD",
                        localPath: join(work, name),
                        file: {
                            path: name,
                            sha256: sha256(bytes),
                            sizeBytes: bytes.length,
                            sensitivity: "CREDENTIAL_RESTRICTED",
                        },
                    });
                    return {};
                }
                throw new Error("INVALID_IPC_OPERATION");
            });
            await broker.open();
            const invocation = {
                online: true,
                datasetProtected: evidenceProtected,
                kind: manifest.kind,
                work,
                tmp,
                socket: broker.path,
                nonce: broker.nonce,
                downloads: join(this.source ? work : tmp, "downloads"),
                downloadLimit: 16 * 1024 * 1024,
                npmCli: executionPaths.npmCli,
                tsx: executionPaths.tsx,
            };
            await mkdir(invocation.downloads, { mode: 0o700 });
            if (!this.source) await write("invocation.json", canonicalBytes(invocation));
            await write("release.json", canonicalBytes(release.entry));
            for (const file of ["provider.mjs", "compile-entry.mjs"])
                await copyFile(
                    file === "provider.mjs" ? executionPaths.providerEntry : executionPaths.compileEntry,
                    join(work, file),
                );
            let playwrightConfig: Record<string, unknown> | undefined;
            if (bundle && execution) {
                const entry = bundle.entrypoints.find((e) => e.caseVersionId === execution!.caseVersionId);
                if (!entry) throw new Error("MISSING_CASE_ENTRYPOINT");
                const config = {
                    testDir: "./cases",
                    testMatch: entry.path.split("/").pop(),
                    workers: 1,
                    retries: 0,
                    reporter: evidenceProtected
                        ? [["null"]]
                        : [
                              ["json", { outputFile: join(tmp, "playwright.json") }],
                              ["junit", { outputFile: join(tmp, "junit.xml") }],
                              ["html", { outputFolder: join(tmp, "html"), open: "never" }],
                          ],
                    outputDir: join(tmp, "test-results"),
                    use: {
                        browserName: execution.browser,
                        headless: browserMode(this.options.browserMode) === "headless",
                        locale: execution.environment.locale,
                        timezoneId: execution.environment.timezone,
                        serviceWorkers: "block",
                        trace: evidenceProtected ? "off" : "on",
                        acceptDownloads: !evidenceProtected,
                        launchOptions: {
                            executablePath: browserExecutable,
                            chromiumSandbox: true,
                            downloadsPath: invocation.downloads,
                        },
                    },
                };
                playwrightConfig = config;
                if (!this.source)
                    await write("playwright.config.mjs", Buffer.from(`export default ${JSON.stringify(config)};`));
            }
            if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
            record.state = "ACTIVATING";
            await commit();
            await client.request(
                `/api/v1/runtime/attempts/${claim.attemptId}/activate`,
                "POST",
                { leaseToken: claim.leaseToken, fencingToken: claim.fencingToken },
                controller.signal,
            );
            record.state = "ACTIVATED";
            await commit();
            heartbeat.activated();
            if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
            events.append({
                type: "ATTEMPT_STARTED",
                payload: {
                    engineVersion: manifest.engineVersion,
                    ...(manifest.kind === "TEST" && this.options.browserVersion
                        ? { browserVersion: this.options.browserVersion }
                        : {}),
                    sourceHash:
                        manifest.kind === "VALIDATE"
                            ? manifest.sourceHash
                            : (execution?.assetSourceHash ?? manifest.snapshotSha256),
                },
            });
            flushTimer = setInterval(() => void events.flush().catch(() => stopRequest("EVENT_UPLOAD_FAILED")), 250);
            monitor = monitorStorage(tmp, this.options.storageLimit ?? 64 * 1024 * 1024, async (why) => {
                stopRequest(why);
                if (startIssued) await stopOnce(why);
            });
            record.state = "SPAWNING";
            await commit();
            if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
            startIssued = true;
            const starting = this.processes.start(
                claim.attemptId,
                {
                    executable: executionPaths.runnerExecutable,
                    args: [executionPaths.workerEntry, join(work, "invocation.json")],
                    cwd: work,
                    env: {
                        ...workerEnvironment,
                        ...(evidenceProtected ? { VERIQ_DATASET_PROTECTED: "1", PLAYWRIGHT_NO_COPY_PROMPT: "1" } : {}),
                    },
                },
                this.source
                    ? {
                          kind: manifest.kind,
                          headless: browserMode(this.options.browserMode) === "headless",
                          ownerGeneration: claim.fencingToken,
                          downloadsPath: invocation.downloads,
                          ...(evidenceProtected ? { protectedTemporaryName: basename(tmp) } : {}),
                          prepare: (context) => {
                              if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
                              context.publish(
                                  "invocation.json",
                                  Buffer.from(
                                      canonicalBytes({
                                          ...invocation,
                                          controlled: context.controlled,
                                      }),
                                  ),
                              );
                              if (playwrightConfig) {
                                  if (!context.wsEndpoint) throw new Error("DARWIN_BROWSER_ENDPOINT_REQUIRED");
                                  privateEndpoint = context.wsEndpoint;
                                  const use = {
                                      ...(playwrightConfig.use as Record<string, unknown>),
                                      connectOptions: { wsEndpoint: context.wsEndpoint },
                                  };
                                  delete (use as Record<string, unknown>).launchOptions;
                                  context.publish(
                                      "playwright.config.mjs",
                                      Buffer.from(
                                          `export default ${JSON.stringify({
                                              ...playwrightConfig,
                                              reporter: evidenceProtected
                                                  ? playwrightConfig.reporter
                                                  : [
                                                        ...(playwrightConfig.reporter as unknown[]),
                                                        [
                                                            privacyReporter,
                                                            {
                                                                outputFile: join(tmp, "playwright.json"),
                                                            },
                                                        ],
                                                    ],
                                              use,
                                          })};`,
                                      ),
                                  );
                              }
                          },
                      }
                    : undefined,
            );
            if (controller.signal.aborted && this.source) void stopOnce(reason ?? "ATTEMPT_STOPPING").catch(() => {});
            child = await starting;
            if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
            record.state = "RUNNING";
            await commit();
            if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
            startedBusiness = true;
            child.send({ type: "START" });
            const cancelled = new Promise<void>((resolve) => {
                if (controller.signal.aborted) resolve();
                else controller.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            await Promise.race([child.exited, cancelled]);
            if (controller.signal.aborted && pageCleanupDeadline !== undefined) {
                const authorityRevoked = new Promise<void>((resolve) => {
                    if (cleanupAuthority.signal.aborted) resolve();
                    else cleanupAuthority.signal.addEventListener("abort", () => resolve(), { once: true });
                });
                await Promise.race([
                    child.exited,
                    authorityRevoked,
                    delay(Math.max(0, pageCleanupDeadline - performance.now()), undefined, { ref: false }),
                ]);
            } else if (controller.signal.aborted && !this.source)
                await Promise.race([
                    child.exited,
                    delay(Math.max(0, Math.min(30000, heartbeat.remaining() - 1000)), undefined, {
                        ref: false,
                    }),
                ]);
            stop = await stopOnce(reason ?? "COMPLETED");
            if (!stop.processStopped) throw new Error("PROCESS_STOP_UNCONFIRMED");
            record.state = "STOPPED";
            record.stop = stop;
            await commit();
            monitor.close();
            /**
             * 源码浏览器端点只保留在本次宿主闭包；真实 CLI 与停止证明完成后，先从冻结 SDK 的纯标准库模块独立复核最终
             * JSON，再允许下载证据读取、附件复制、哈希、元数据或完成提交，任何未知状态保留私有原始
             * 报告而失败关闭。
             */
            if (this.source && manifest.kind === "TEST" && !evidenceProtected) {
                if (
                    controller.signal.aborted &&
                    (pageCleanupDeadline === undefined || cleanupAuthority.signal.aborted || !caseResult)
                )
                    throw new Error(reason ?? "ATTEMPT_STOPPING");
                try {
                    this.source.native.openPrivateDirectory(tmp, false).close();
                    if (!privateEndpoint) throw new Error("REPORT_PRIVACY_UNCONFIRMED");
                    const gate = (await import(pathToFileURL(privacyReporter).href)) as {
                        verifyEndpointJsonFile?: (path: string, endpoints: readonly string[]) => Promise<void>;
                    };
                    if (typeof gate.verifyEndpointJsonFile !== "function")
                        throw new Error("REPORT_PRIVACY_UNCONFIRMED");
                    await gate.verifyEndpointJsonFile(join(tmp, "playwright.json"), [privateEndpoint]);
                    this.source.native.openPrivateDirectory(tmp, false).close();
                } catch {
                    retainPrivateReports = true;
                    throw new Error("REPORT_PRIVACY_UNCONFIRMED");
                }
                for (const path of pendingDownloads) {
                    const bytes = await readBoundedFile(path, 16 * 1024 * 1024),
                        name = `download-${files.length}.bin`;
                    await writeFile(join(work, name), bytes, { mode: 0o600, flag: "wx" });
                    files.push({
                        kind: "DOWNLOAD",
                        localPath: join(work, name),
                        file: {
                            path: name,
                            sha256: sha256(bytes),
                            sizeBytes: bytes.length,
                            sensitivity: "CREDENTIAL_RESTRICTED",
                        },
                    });
                }
            }
            const workerResult = await json<{
                kind: string;
                businessOutcome: "PASSED" | "ERROR";
                cleanupStatus: CleanupStatus;
                failureCode?: string;
                diagnostics?: {
                    code: string;
                    path: string;
                    pathStatus: "EXACT" | "REDACTED";
                    message: string;
                }[];
            }>(join(work, "worker-result.json"));
            const cleanupStatus =
                manifest.kind === "TEST" ? (caseResult?.cleanupStatus ?? "PENDING") : workerResult.cleanupStatus;
            if (manifest.kind === "TEST" && !caseResult) throw new Error("MISSING_CASE_RESULT");
            if (manifest.kind !== "TEST") {
                events.append({ type: "CLEANUP_RESULT", payload: { cleanupStatus } });
                events.append({
                    type: "ATTEMPT_FINISHED",
                    payload: { outcome: workerResult.businessOutcome, cleanupStatus },
                });
            }
            const add = async (
                path: string,
                kind: LocalEvidence["kind"],
                name = path,
                sensitivity: EvidenceFileEntryV1["sensitivity"] = "REDACTED",
            ) => {
                const bytes = await readFile(join(work, path));
                files.push({
                    kind,
                    localPath: join(work, path),
                    file: {
                        path: name,
                        sha256: sha256(bytes),
                        sizeBytes: bytes.length,
                        sensitivity,
                    },
                });
            };
            if (manifest.kind === "TEST" && !evidenceProtected) {
                for (const [relative, name, kind] of [
                    ["junit.xml", "junit.xml", "JUNIT"],
                    ["html/index.html", "report.html", "HTML"],
                    ["screenshot.png", "screenshot.png", "SCREENSHOT"],
                ] as const) {
                    try {
                        await copyFile(join(tmp, relative), join(work, name));
                    } catch (error) {
                        // 取消可能在可选截图写出前关闭页面，因此仅忽略复制截图时找不到文件的错误，其他复制错误上报。
                        // 必需的 Trace 由后续证据检查结算。
                        if (kind === "SCREENSHOT" && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
                        throw error;
                    }
                    await add(name, kind, name, "CREDENTIAL_RESTRICTED");
                }
                const traces: string[] = [];
                const visit = async (path: string): Promise<void> => {
                    for (const entry of await readdir(path, { withFileTypes: true })) {
                        const full = join(path, entry.name);
                        if (entry.isDirectory()) await visit(full);
                        else if (entry.name === "trace.zip") traces.push(full);
                    }
                };
                await visit(tmp);
                for (const path of traces) {
                    const name = `trace-${files.length}.zip`;
                    await copyFile(path, join(work, name));
                    await add(name, "TRACE", name, "CREDENTIAL_RESTRICTED");
                }
            }
            if (manifest.kind === "VALIDATE") {
                const output =
                    workerResult.businessOutcome === "PASSED"
                        ? await json<CompiledAssetBundle>(join(work, "bundle.json"))
                        : undefined;
                for (const file of output?.files ?? release.entry.files) await add(file.path, "SOURCE");
                if (output) {
                    if (!files.some((f) => f.file.path === "engine/compiler.tgz"))
                        await add("engine/compiler.tgz", "SOURCE");
                    await add("bundle.json", "MANIFEST");
                } else await add("compiler.log", "LOG");
            }
            for (const file of files) {
                const artifactId = await this.upload(claim, file);
                events.append({
                    type: "ARTIFACT_CREATED",
                    payload: { artifactId, file: file.file, kind: file.kind },
                });
            }
            dataCleanup = await retireScratch(this.options.root, this.temporaryDirectory(), record, stop);
            if (dataCleanup === "STOP_UNCONFIRMED") throw new Error("TASK_DATA_CLEANUP_UNCONFIRMED");
            const evidence = files.map((f) => f.file),
                requiredEvidence = files.filter((f) => ["TRACE", "LOG"].includes(f.kind)).map((f) => f.file.sha256);
            const common = {
                schemaVersion: "1.0" as const,
                attemptId: claim.attemptId,
                jobManifestSha256: claim.snapshotSha256,
                cleanupStatus,
                evidence,
                requiredEvidence,
                processStopped: true as const,
                ...(stop.processStopScope !== undefined ? { processStopScope: stop.processStopScope } : {}),
            };
            let completion: CompletionManifestV1;
            if (manifest.kind === "TEST")
                completion = {
                    ...common,
                    kind: "TEST",
                    retrySafety: caseResult!.retrySafety ?? "UNKNOWN",
                    businessOutcome: caseResult!.businessOutcome,
                    caseVersionId: manifest.caseVersionId,
                    expectedPlansSha256: sha256(await readFile(join(work, "metadata/expected-plans.json"))),
                };
            else if (manifest.kind === "CLEANUP")
                completion = {
                    ...common,
                    kind: "CLEANUP",
                    businessOutcome: workerResult.businessOutcome,
                    fixtureVersionId: manifest.fixtureVersionId,
                    namespace: manifest.namespace,
                };
            else if (workerResult.businessOutcome === "PASSED")
                completion = {
                    ...common,
                    kind: "VALIDATE",
                    businessOutcome: "PASSED",
                    compiledBundleSha256: sha256(await readFile(join(work, "bundle.json"))),
                    engineInventorySha256: release.inventoryHash,
                };
            else
                completion = {
                    ...common,
                    kind: "VALIDATE",
                    businessOutcome: "ERROR",
                    engineInventorySha256: release.inventoryHash,
                    failureCode: workerResult.failureCode ?? "COMPILATION_FAILED",
                    ...(workerResult.diagnostics ? { diagnostics: workerResult.diagnostics } : {}),
                    evidence: evidence as [EvidenceFileEntryV1, ...EvidenceFileEntryV1[]],
                    requiredEvidence: requiredEvidence as [string, ...string[]],
                };
            if (validateSchema("CompletionManifestV1", completion).length) throw new Error("INVALID_COMPLETION");
            const completionBytes = canonicalBytes(completion);
            await writeFile(join(work, "completion.json"), completionBytes, { mode: 0o600 });
            await this.upload(claim, {
                kind: "MANIFEST",
                localPath: join(work, "completion.json"),
                file: {
                    path: "completion.json",
                    sha256: sha256(completionBytes),
                    sizeBytes: completionBytes.length,
                    sensitivity: "REDACTED",
                },
            });
            await events.flush();
            const receipt = await client.request<PlatformComponents["schemas"]["FinishDTO"]>(
                `/api/v1/runtime/attempts/${claim.attemptId}/finish`,
                "POST",
                {
                    leaseToken: claim.leaseToken,
                    fencingToken: claim.fencingToken,
                    kind: manifest.kind,
                    outcome: manifest.kind === "TEST" ? caseResult!.outcome : workerResult.businessOutcome,
                    manifestSha256: sha256(completionBytes),
                    lastSequence: events.lastSequence,
                    cleanupStatus,
                },
            );
            if (
                receipt?.accepted === true &&
                receipt.attemptId === claim.attemptId &&
                receipt.manifestSha256 === sha256(completionBytes)
            )
                this.completed = record;
            result = { completion, stop, files };
        } catch (error) {
            const failure =
                error instanceof RuntimeError
                    ? error.code
                    : error instanceof Error && /^[A-Z][A-Z_]{1,79}$/.test(error.message)
                      ? error.message
                      : "EXECUTION_ERROR";
            if (stop) stop.reason = failure;
            reason ??= failure;
            stop ??= stopOperation
                ? await stopOperation
                : ((!startIssued ? await this.unspawned(record, journalCommitted) : undefined) ??
                  (await stopOnce(reason ?? "EXECUTION_ERROR")));
            if (stop.processStopScope === "NO_PROCESS_SPAWNED") stop.reason = failure;
            record.stop = stop;
            try {
                await commit();
            } catch {
                /**
                 * 正常进程停止仍由独立内核证明支持，但未派生结论不能跨越当前日志提交失败继续释放容量；
                 * 保留失败返回值且不覆盖磁盘上可能仍是旧代际的内容，供下一次显式恢复重新核验。
                 */
                if (stop.processStopScope === "NO_PROCESS_SPAWNED")
                    stop = {
                        attemptId: claim.attemptId,
                        processStopped: false,
                        reason: "JOURNAL_COMMIT_UNCONFIRMED",
                        stoppedAt: new Date().toISOString(),
                    };
            }
            await this.reconcile(claim, stop, caseResult?.cleanupStatus ?? (child ? "PENDING" : "NOT_REQUIRED")).catch(
                () => {},
            );
            result = { stop, files };
        } finally {
            heartbeat.close();
            clearInterval(flushTimer);
            monitor?.close();
            signal.removeEventListener("abort", aborted);
            try {
                liveTransfers?.close();
                await broker?.close();
            } finally {
                await brokerDirectory?.close();
            }
            if (stop) {
                dataCleanup ??= retainPrivateReports
                    ? "REPORT_RETAINED"
                    : await retireScratch(this.options.root, this.temporaryDirectory(), record, stop);
                // 前次必要提交已经确认后才补记本机处置，避免收尾把未确认的停止状态随可选字段一起发布。
                if (journalCommitted) {
                    record.dataCleanup = dataCleanup;
                    try {
                        await this.journal(record);
                    } catch {
                        this.completed = undefined;
                        // 可选补记失败时，本机提示仍使用已计算的保留状态，业务完成或失败结果已由各自路径结算。
                    }
                }
            }
        }
        return { ...result, ...(dataCleanup ? { dataCleanup } : {}) };
    }
    private async resolveCredential(
        claim: Claim,
        reference: {
            secretRef: string;
            versionId: string;
        },
        signal: AbortSignal,
    ) {
        return this.options.client.session.withCredential(async (config) => {
            const response = await diagnosticFetch(
                fetch,
                "runtime.credential_resolve",
                `${config.server}/api/v1/runtime/attempts/${claim.attemptId}/credentials/resolve`,
                {
                    method: "POST",
                    redirect: "error",
                    credentials: "omit",
                    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
                    headers: {
                        Authorization: `Bearer ${config.deviceToken}`,
                        "Content-Type": "application/json",
                        "X-VeriQ-Lease-Token": claim.leaseToken,
                        "X-VeriQ-Fencing-Token": String(claim.fencingToken),
                    },
                    body: JSON.stringify({
                        secretRef: reference.secretRef,
                        versionId: reference.versionId,
                    }),
                },
            );
            if (!response.ok) throw new Error("CREDENTIAL_RESOLUTION_FAILED");
            const reader = response.body!.getReader();
            let size = 0;
            const chunks: Uint8Array[] = [];
            while (true) {
                const item = await reader.read();
                if (item.done) break;
                size += item.value.length;
                if (size > 65536) {
                    await reader.cancel();
                    throw new Error("CREDENTIAL_RESPONSE_LIMIT");
                }
                chunks.push(item.value);
            }
            return JSON.parse(Buffer.concat(chunks).toString()).data.value;
        });
    }
    private async upload(claim: Claim, evidence: LocalEvidence): Promise<string> {
        const bytes = await readFile(evidence.localPath);
        if (bytes.length > 32 * 1024 * 1024 || sha256(bytes) !== evidence.file.sha256)
            throw new Error("EVIDENCE_CHANGED");
        const reply = await this.options.client.request<{
            artifactId: string;
            uploadUrl: string;
        }>(`/api/v1/runtime/attempts/${claim.attemptId}/artifact-uploads`, "POST", {
            leaseToken: claim.leaseToken,
            fencingToken: claim.fencingToken,
            kind: evidence.kind,
            filename: evidence.file.path,
            contentType: "application/octet-stream",
            sha256: evidence.file.sha256,
            sizeBytes: bytes.length,
            sensitivity: evidence.file.sensitivity,
        });
        for (let offset = 0; offset < Math.max(1, bytes.length); offset += 1024 * 1024)
            await this.options.client.binary(
                `${reply.uploadUrl}?offset=${offset}`,
                claim,
                AbortSignal.timeout(15000),
                bytes.subarray(offset, offset + 1024 * 1024),
            );
        return reply.artifactId;
    }
}
