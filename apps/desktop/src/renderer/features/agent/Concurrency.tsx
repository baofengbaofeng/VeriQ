import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Checkbox, DialogActions, UuidText } from "@veriq/ui";
import { Button, StatusTag, FormDialog, useAppLocale, useTableTimestamp } from "@veriq/web/desktop";
import type { AgentRequest, Limits, Scope, Slot, Snapshot } from "../../../shared/concurrency";
import { cancelTarget, exchange, newerSnapshot, visibility } from "../../ipc/concurrency";
import { OriginalReport } from "./AttemptReport";
import "./concurrency.css";

function useLabel() {
    const { language } = useAppLocale();
    return (zh: string, en: string) => (language === "zh" ? zh : en);
}

function RequestFailure() {
    const label = useLabel();
    return <p role="alert">{label("请求未完成，请核对当前状态。", "Request failed. Check the current state.")}</p>;
}

const reasons: Record<string, [string, string]> = {
    recovering: ["正在恢复设备会话", "Recovering device session"],
    stop_unconfirmed: ["尚未证实已停止", "Stop unconfirmed"],
    limit: ["本机上限", "Local limit"],
    quota: ["管理员上限", "Administrator quota"],
    cpu: ["处理器", "CPU"],
    memory: ["内存", "Memory"],
    disk: ["磁盘", "Disk"],
    pressure: ["资源不足", "Resource pressure"],
    uploads: ["上传积压", "Upload backlog"],
    paused: ["已暂停接单", "Intake paused"],
    offline: ["设备离线", "Device offline"],
};
const states: Record<Slot["state"], [string, string]> = {
    idle: ["空闲", "Idle"],
    preparing: ["准备", "Preparing"],
    running: ["执行中", "Running"],
    stopping: ["停止中", "Stopping"],
    reconciling: ["对账中", "Reconciling"],
    quarantined: ["隔离", "Quarantined"],
    draining: ["排空", "Draining"],
};

function useAgent({ user, workspace, device }: Scope) {
    const [data, update] = useState<Snapshot>();
    const [lost, disconnect] = useState(false);
    const [rejected, reject] = useState(false);
    const [busy, pending] = useState(false);
    const sequence = useRef(0);
    const latest = useRef<Snapshot | undefined>(undefined);
    const writing = useRef(false);
    const [now, setNow] = useState(Date.now);
    const send = useCallback(
        async (command: AgentRequest) => {
            if (writing.current) return;
            const write = command.op !== "status";
            const ticket = ++sequence.current;
            if (write) {
                writing.current = true;
                pending(true);
                reject(false);
            }
            try {
                const next = await exchange({ user, workspace, device }, command);
                if (ticket !== sequence.current) return;
                if (!newerSnapshot(latest.current, next)) throw new Error("AGENT_SNAPSHOT_STALE");
                latest.current = next;
                update(next);
                disconnect(false);
                setNow(Date.now());
                return next;
            } catch (err) {
                if (ticket !== sequence.current) return;
                const offline = String(err).includes("OFFLINE");
                // A live slot keeps its confirmation open. If it disconnects, only the monitor remains.
                if (write && (command.op !== "cancel" || offline)) reject(true);
                if (!write || offline) {
                    disconnect(true);
                    update(undefined);
                }
            } finally {
                if (write) {
                    writing.current = false;
                    pending(false);
                }
            }
        },
        [user, workspace, device],
    );
    useEffect(() => {
        let active = true;
        let timer: ReturnType<typeof setTimeout>;
        async function poll() {
            await send({ op: "status" });
            if (active) timer = setTimeout(poll, 2000);
        }
        void poll();
        const clock = setInterval(() => setNow(Date.now()), 1000);
        return () => {
            active = false;
            ++sequence.current;
            clearTimeout(timer);
            clearInterval(clock);
        };
    }, [send]);
    return { data, send, busy, rejected, status: lost ? "offline" : visibility(data, now) } as const;
}

type Agent = ReturnType<typeof useAgent>;

function Resources({ initial, agent }: { initial: Limits; agent: Agent }) {
    const label = useLabel();
    const [draft, edit] = useState(initial);
    const [saved, setSaved] = useState(false);
    const limitInput = useRef<HTMLInputElement>(null);
    const hints = useId();
    const fields = [
        ["limit", label("本机上限", "Local limit"), 1, 8],
        ["memoryMiB", label("预留内存 (MiB)", "Reserved memory (MiB)"), 128, 1048576],
        ["diskMiB", label("预留磁盘 (MiB)", "Reserved disk (MiB)"), 128, 1048576],
        ["transfers", label("传输并发", "Concurrent transfers"), 1, 8],
    ] as const;
    const stale = draft.revision !== agent.data?.settings.revision;
    return (
        <form
            className="desktop-settings-content"
            onSubmit={async (event) => {
                event.preventDefault();
                if (stale || agent.status !== "live") return;
                const applied = await agent.send({ op: "configure", settings: draft });
                if (applied) {
                    edit(applied.settings);
                    setSaved(true);
                }
            }}
        >
            <fieldset
                className="agent-options"
                disabled={agent.data?.readOnly || agent.busy || agent.status !== "live"}
                onChange={() => setSaved(false)}
            >
                {fields.map(([key, name, min, max]) => (
                    <div key={key}>
                        <label>
                            <span className="field-required" aria-hidden="true">
                                *
                            </span>
                            {name}
                            <input
                                ref={key === "limit" ? limitInput : undefined}
                                aria-describedby={`${hints}-${key}`}
                                type="number"
                                min={min}
                                max={max}
                                required
                                step={1}
                                value={Number.isNaN(draft[key]) ? "" : draft[key]}
                                onChange={(event) => edit({ ...draft, [key]: event.currentTarget.valueAsNumber })}
                            />
                        </label>
                        <small id={`${hints}-${key}`}>
                            {label(`填写 ${min} 到 ${max} 之间的整数。`, `Enter a whole number from ${min} to ${max}.`)}
                        </small>
                    </div>
                ))}
                <label>
                    <Checkbox
                        checked={draft.dynamic}
                        onChange={(event) => edit({ ...draft, dynamic: event.currentTarget.checked })}
                    />
                    {label("动态并发", "Dynamic concurrency")}
                </label>
            </fieldset>
            <p>{label("降额时，已开始的任务会继续执行。", "Lowering a limit lets active tasks finish.")}</p>
            {stale && (
                <p role="alert">
                    {label("设置已变化，请重新加载。", "Settings changed. Reload before saving.")}
                    <Button
                        tone="secondary"
                        onClick={() => {
                            if (agent.data) edit(agent.data.settings);
                            setSaved(false);
                            limitInput.current?.focus();
                        }}
                    >
                        {label("重新加载", "Reload")}
                    </Button>
                </p>
            )}
            {saved && !stale && <p role="status">{label("已保存", "Saved")}</p>}
            <div className="desktop-settings-actions">
                <Button type="submit" disabled={agent.data?.readOnly || agent.busy || stale || agent.status !== "live"}>
                    {label("保存", "Save")}
                </Button>
            </div>
        </form>
    );
}

function SlotCard({
    slot,
    data,
    agent,
    report,
}: {
    slot: Slot;
    data: Snapshot;
    agent: Agent;
    report: (id: string) => void;
}) {
    const label = useLabel();
    const time = useTableTimestamp();
    const [confirm, setConfirm] = useState<Slot>();
    const [cancelFailed, setCancelFailed] = useState(false);
    const target = !data.readOnly && confirm && agent.status === "live" && cancelTarget(confirm, slot);
    const elapsed =
        slot.startedAt && Math.max(0, Math.floor((Date.parse(data.updatedAt) - Date.parse(slot.startedAt)) / 1000));
    return (
        <article className="agent-slot" data-state={slot.state}>
            <header>
                <strong>
                    {label("槽位", "Slot")} {slot.slot}
                </strong>
                <StatusTag
                    tone={slot.state === "quarantined" ? "danger" : slot.state === "running" ? "accent" : "neutral"}
                >
                    {label(...states[slot.state])}
                </StatusTag>
            </header>
            {slot.name && <strong>{slot.name}</strong>}
            {slot.attempt && (
                <>
                    <div>
                        {label("执行尝试", "Attempt")} <UuidText>{slot.attempt}</UuidText>
                    </div>
                    <div>
                        {label("时长", "Duration")} {typeof elapsed === "number" ? `${elapsed}s` : "—"}
                    </div>
                    <div>
                        {label("最近心跳", "Last heartbeat")}{" "}
                        {slot.heartbeat ? <time dateTime={slot.heartbeat}>{time(slot.heartbeat)}</time> : "—"}
                    </div>
                    <div>
                        CPU {metric(slot.cpuPercent, "%")} · {label("内存", "Memory")} {metric(slot.memoryMiB, " MiB")}
                    </div>
                </>
            )}
            {slot.reason && <p>{label(...(reasons[slot.reason] ?? [slot.reason, slot.reason]))}</p>}
            {slot.attempt && (
                <details>
                    <summary>{label("查看详情", "View details")}</summary>
                    <code>{slot.attempt}</code>
                    <div>
                        {label("代次", "Generation")} {slot.generation}
                    </div>
                    {slot.startedAt && <time dateTime={slot.startedAt}>{time(slot.startedAt)}</time>}
                    {!slot.reportId && slot.generation !== undefined && (
                        <OriginalReport
                            key={JSON.stringify([slot.attempt, slot.generation])}
                            scope={{ user: data.user, workspace: data.workspace, device: data.device }}
                            attempt={slot.attempt}
                            generation={slot.generation}
                        />
                    )}
                    {slot.reportId && (
                        <Button tone="secondary" onClick={() => slot.reportId && report(slot.reportId)}>
                            {label("原报告", "Original report")}
                        </Button>
                    )}
                </details>
            )}
            {!data.readOnly && cancelTarget(slot, slot) && (
                <Button
                    tone="danger"
                    disabled={agent.busy}
                    onClick={() => {
                        setCancelFailed(false);
                        setConfirm(slot);
                    }}
                >
                    {label("取消任务", "Cancel task")}
                </Button>
            )}
            <FormDialog
                open={!!confirm}
                onOpenChange={(open) => {
                    if (!open) setConfirm(undefined);
                }}
                busy={agent.busy}
                title={label("确认取消任务", "Confirm task cancellation")}
                size="large"
                className="agent-cancel-dialog"
                confirmation
                description={
                    <>
                        {label("只取消此任务，其他任务将继续执行。", "Other tasks will continue to run.")}
                        {confirm && (
                            <div>
                                {confirm.name} · <code>{confirm.attempt}</code>
                            </div>
                        )}
                        {!target ? (
                            <p role="alert">{label("槽位已变化", "Slot changed")}</p>
                        ) : (
                            cancelFailed && <RequestFailure />
                        )}
                    </>
                }
            >
                <DialogActions>
                    <Button
                        tone="danger"
                        disabled={!target}
                        pendingLabel={agent.busy ? label("请求中…", "Requesting…") : undefined}
                        onClick={async () => {
                            if (!target) return;
                            setCancelFailed(false);
                            if (await agent.send(target)) setConfirm(undefined);
                            else setCancelFailed(true);
                        }}
                    >
                        {label("确认取消", "Confirm cancellation")}
                    </Button>
                </DialogActions>
            </FormDialog>
        </article>
    );
}

function metric(value: number | undefined, suffix: string) {
    return value == null ? "—" : value + suffix;
}

export function Concurrency({
    scope,
    settings = false,
    report,
}: {
    scope?: Scope | undefined;
    settings?: boolean;
    report?: (id: string) => void;
}) {
    const label = useLabel();
    return scope ? (
        <Monitor key={JSON.stringify(scope)} scope={scope} settings={settings} report={report} />
    ) : (
        <p role="status">
            {label("暂无数据，请确认账号、工作区和设备。", "No data. Check the account, workspace and device.")}
        </p>
    );
}

function Monitor({
    scope,
    settings,
    report,
}: {
    scope: Scope;
    settings: boolean;
    report: ((id: string) => void) | undefined;
}) {
    const label = useLabel();
    const time = useTableTimestamp();
    const agent = useAgent(scope);
    const { data, status, busy, send } = agent;
    const [editing, edit] = useState(settings);
    const live = status === "live";
    const messages = {
        empty: label("暂无数据", "No data"),
        stale: label("数据已过期", "Data out of date"),
        offline: label("设备离线", "Device offline"),
        live: label("在线", "Online"),
    };
    return (
        <div className="agent-panel">
            <div role="status">
                {messages[status]}{" "}
                {data && (
                    <>
                        {" "}
                        · {label("最近刷新", "Last refresh")}{" "}
                        <time dateTime={data.updatedAt}>{time(data.updatedAt)}</time>
                    </>
                )}
            </div>
            {agent.rejected && <RequestFailure />}
            {data && (
                <>
                    <dl className="agent-metrics">
                        {[
                            [label("管理员上限", "Admin quota"), data.quota],
                            [label("本机设定", "Local limit"), data.settings.limit],
                            [label("实际生效", "Effective limit"), live ? data.effective : "—"],
                            [
                                label("限制原因", "Limit reason"),
                                data.reason ? label(...(reasons[data.reason] ?? [data.reason, data.reason])) : "—",
                            ],
                            ...(!editing && live
                                ? [
                                      [label("运行中", "Running"), data.running],
                                      [label("可用槽", "Available"), data.available],
                                      [label("隔离", "Quarantined"), data.quarantined],
                                      [label("上传积压", "Pending uploads"), data.uploadBacklog],
                                      ["CPU", metric(data.cpuPercent, "%")],
                                      [label("已用内存", "Used memory"), metric(data.memoryMiB, " MiB")],
                                      [label("可用磁盘", "Free disk"), metric(data.diskMiB, " MiB")],
                                  ]
                                : []),
                        ].map(([key, value]) => (
                            <div key={key}>
                                <dt>{key}</dt>
                                <dd>{value}</dd>
                            </div>
                        ))}
                    </dl>
                    {live && data.running + data.quarantined > data.effective && (
                        <p>
                            {label("正在降至", "Draining to")} {data.effective}
                        </p>
                    )}
                    {!settings && (
                        <div className="agent-actions">
                            <Button
                                tone="secondary"
                                disabled={data.readOnly || !live || busy}
                                onClick={() => void send({ op: data.paused ? "resume" : "pause" })}
                            >
                                {data.paused ? label("恢复接单", "Resume intake") : label("暂停接单", "Pause intake")}
                            </Button>
                            <Button tone="secondary" onClick={() => edit(!editing)}>
                                {editing
                                    ? label("返回槽位", "Back to slots")
                                    : label("并发与资源", "Concurrency & resources")}
                            </Button>
                        </div>
                    )}
                    {editing ? (
                        <Resources initial={data.settings} agent={agent} />
                    ) : (
                        live &&
                        report && (
                            <div className="agent-slots">
                                {data.slots.map((slot) => (
                                    <SlotCard key={slot.slot} slot={slot} agent={agent} data={data} report={report} />
                                ))}
                            </div>
                        )
                    )}
                </>
            )}
        </div>
    );
}
