import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
import { versionSummary } from "../../components/OptionSummary";
import type { PlatformPaths } from "@veriq/contracts";
import { DialogActions, Tooltip, UuidText } from "@veriq/ui";
import { type FormEvent, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Ban, FolderOpen, GitCompare, Check, CircleX, FilePenLine, RotateCcw, Send, Upload, X } from "lucide-react";
import { Button, Field, IconButton, Input, Textarea } from "../../components";
import { DetailTable } from "../../components/DetailTable";
import { ErrorState } from "../../components/ErrorState";
import { FormDialog } from "../../components/FormDialog";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { StatusTag } from "../../components/StatusTag";
import { RowActions, RowActionSlot, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { TableFilters, TableResetButton } from "../../components/TableFilters";
import { useCollectionPage } from "../../components/collection-page";
import { DataTable, Table, TableViewport, TableBody, TableStateCell } from "../../components/table-view";
import { Panel, Notice, useAction } from "../../components/ui";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { useAppLocale, tx } from "../../i18n/locale";
import { pageQueryString } from "../../lib/page-query";
import { ApiError, request } from "../../transport/api";
import { Auth } from "../accounts/auth-context";
import { ProfileEditor, ProfileReview } from "./ProfileEditor";
import { type Entry, serialize } from "./profile-fields";
import "./revision-comparison.css";

const base = "/admin/config";
type Result = PlatformPaths["/api/v1/admin/config"]["get"]["responses"][200]["content"]["application/json"];
type Row = Result["items"][number];
type View = "groups" | "proposals" | "history" | "consumers";
type Action =
    | "draft"
    | "existing"
    | "submit"
    | "approve"
    | "reject"
    | "publish"
    | "cancel"
    | "rollback"
    | "revoke"
    | "compare";
type Selection = { row: Row; action: Action; requestId: string };
const labels: Record<string, [string, string]> = {
    groups: ["配置", "Settings"],
    proposals: ["变更审批", "Proposals"],
    compare: ["比较版本", "Compare revisions"],
    history: ["历史版本", "History"],
    consumers: ["实例状态", "Instances"],
    api: ["API 服务", "API service"],
    worker: ["后台任务处理", "Background worker"],
    scheduler: ["任务调度", "Task scheduler"],
    SMTP: ["邮件服务", "Mail service"],
    OAUTH: ["OAuth", "OAuth"],
    draft: ["草稿", "Draft"],
    existing: ["选择已有版本", "Select existing profile"],
    submit: ["提交审批", "Submit for review"],
    approve: ["批准", "Approve"],
    reject: ["驳回", "Reject"],
    publish: ["发布", "Publish"],
    cancel: ["撤回", "Withdraw"],
    rollback: ["创建回滚草稿", "Draft rollback"],
    revoke: ["紧急停用", "Emergency disable"],
    unconfigured: ["未配置", "Not configured"],
    disabled: ["已关闭", "Disabled"],
    approved: ["待发布", "Ready to publish"],
    pending: ["待审批", "Pending review"],
    cancelled: ["已撤回", "Withdrawn"],
    expired: ["已过期", "Expired"],
    published: ["已发布", "Published"],
    rejected: ["已驳回", "Rejected"],
    superseded: ["版本已变更", "Superseded"],
    applied: ["已应用", "Applied"],
    failed: ["同步失败", "Sync failed"],
    offline: ["离线", "Offline"],
    syncing: ["同步中", "Syncing"],
};
function useLabels() {
    const zh = useAppLocale().language === "zh";
    const t = useCallback((cn: string, en: string) => (zh ? cn : en), [zh]);
    const label = (key?: string) => (key ? (labels[key]?.[zh ? 0 : 1] ?? key) : "");
    const actionName = (action: Action) => (action === "draft" ? t("创建草稿", "Create draft") : label(action));
    const publisher = (row: Row) => (row.actor === "system" ? t("系统", "System") : row.actor);
    const changeReason = (row: Row) =>
        row.actor === "system" ? t("初始化运行配置", "Initial configuration") : row.reason;
    return { t, label, actionName, publisher, changeReason };
}
export function RuntimeConfiguration() {
    const { user } = useContext(Auth);
    const { label, t } = useLabels();
    const [params, setParams] = useSearchParams();
    const prefix = useId();
    const tabs: View[] = ["groups", "proposals", "history", "consumers"];
    const tab = tabs.find((v) => v === params.get("tab")) ?? "groups";
    const open = (next: View) => setParams({ tab: next });
    if (!user?.systemAdmin)
        return (
            <Panel title={tx("Access restricted")}>
                <Notice
                    error={t(
                        "仅系统管理员可以访问运行配置",
                        "Only system administrators can access runtime configuration",
                    )}
                />
            </Panel>
        );
    return (
        <Panel title={tx("Runtime configuration")} hideTitle>
            <SettingsTabList
                variant="icons"
                prefix={prefix}
                selected={tab}
                label={tx("Runtime configuration")}
                activate={open}
                tabs={tabs.map((id, i) => ({
                    id,
                    label: label(id),
                    icon: ["admin", "nav-document", "nav-audit", "nav-audit"][i],
                }))}
            />
            {tabs.map((id) => (
                <SettingsPanel key={id} prefix={prefix} selected={tab} tab={id}>
                    {id === tab && <ConfigurationTable view={tab} open={open} />}
                </SettingsPanel>
            ))}
        </Panel>
    );
}

function ConfigurationTable({ view, open }: { view: View; open: (view: View) => void }) {
    const { label, t, actionName, publisher, changeReason } = useLabels();
    const stamp = useTableTimestamp();
    const [roles, setRoles] = useState<string[]>([]);
    const [statuses, setStatuses] = useState<string[]>([]);
    const [target, select] = useState<Selection>();
    const filters = view === "consumers" ? { roles: roles.join(","), statuses: statuses.join(",") } : {};
    const listing = useCollectionPage({
        queryKey: ["runtimeConfig", view, filters],
        gcTime: 0,
        refetchInterval: view === "consumers" ? 5000 : false,
        sorting: { table: "runtimeConfig", fields: { createdAt: tx("Created") } },
        queryFn: ({ pageParam, signal }) =>
            request<Result>(base + pageQueryString({ ...pageParam, view, ...filters }), "GET", undefined, signal),
    });
    const data = listing.isError ? undefined : listing.data;
    const rights = data?.rights ?? [];
    const groups = view === "groups",
        proposals = view === "proposals",
        consumers = view === "consumers";
    const centered = "vq-table-center vq-table-compact";
    const heads: { title: string; className?: string }[] = consumers
        ? [
              { title: t("实例", "Instance") },
              { title: t("角色", "Role") },
              { title: t("最新发布序号", "Published"), className: centered },
              { title: t("检查序号", "Checked"), className: centered },
              { title: t("应用序号", "Applied"), className: centered },
              { title: tx("Status"), className: centered },
              { title: t("最近心跳", "Last heartbeat"), className: "vq-table-compact" },
          ]
        : [
              { title: t("配置名称", "Setting name") },
              { title: t("配置键", "Setting key") },
              ...(groups
                  ? [
                        { title: t("当前值", "Current value") },
                        { title: t("当前版本", "Revision"), className: centered },
                        { title: t("更新时间", "Updated"), className: "vq-table-compact" },
                    ]
                  : [
                        { title: t("当前值", "Current value") },
                        { title: t("目标值", "Proposed value") },
                        ...(proposals
                            ? [
                                  { title: tx("Status"), className: centered },
                                  { title: t("提交人", "Author") },
                                  { title: t("审批", "Approval") },
                              ]
                            : [
                                  { title: t("版本", "Revision"), className: centered },
                                  { title: t("发布人", "Publisher") },
                              ]),
                        { title: t("原因", "Reason") },
                        { title: tx("Created"), className: "vq-table-compact" },
                    ]),
          ];
    const actions = (row: Row) => {
        const start = (action: Action) => select({ row, action, requestId: crypto.randomUUID() });
        function icon(action: Action, Icon: typeof Check, show: boolean, danger = false) {
            const name = actionName(action);
            return (
                <RowActionSlot>
                    {show && (
                        <IconButton
                            aria-label={name}
                            tooltip={name}
                            tone={danger ? "danger" : "secondary"}
                            onClick={() => start(action)}
                        >
                            <Icon size={16} aria-hidden="true" />
                        </IconButton>
                    )}
                </RowActionSlot>
            );
        }
        const edit = rights.includes("edit");
        return (
            <TableActionCell>
                <RowActions>
                    {groups ? (
                        <>
                            {icon("draft", FilePenLine, edit)}
                            {icon("existing", FolderOpen, edit)}
                            {icon("revoke", Ban, rights.includes("revoke") && row.value !== "disabled", true)}
                        </>
                    ) : proposals ? (
                        <>
                            {icon("submit", Send, edit && !!row.mine && row.status === "draft")}
                            {icon(
                                "approve",
                                Check,
                                rights.includes("approve") && !row.mine && row.status === "pending",
                            )}
                            {icon(
                                "reject",
                                CircleX,
                                rights.includes("approve") && !row.mine && row.status === "pending",
                                true,
                            )}
                            {icon("publish", Upload, rights.includes("publish") && row.status === "approved")}
                            {icon(
                                "cancel",
                                X,
                                edit && !!row.mine && ["draft", "approved", "pending"].includes(row.status ?? ""),
                                true,
                            )}
                        </>
                    ) : (
                        <>
                            {icon("compare", GitCompare, true)}
                            {icon("rollback", RotateCcw, rights.includes("rollback") && row.version !== row.revision)}
                        </>
                    )}
                </RowActions>
            </TableActionCell>
        );
    };
    const value = (v: string) => (v.length === 36 ? <UuidText>{v}</UuidText> : v);
    const time = (v?: string) => v && <time dateTime={v}>{stamp(v)}</time>;
    const count = heads.length + (consumers ? 0 : 1);
    return (
        <>
            <DataTable
                label={label(view)}
                view={{ ...listing.view, rows: data?.items ?? [], filteredCount: data?.total }}
                busy={listing.isFetching}
                searchLabel={
                    consumers
                        ? t("搜索角色或实例", "Search roles or instances")
                        : t("搜索配置键", "Search configuration keys")
                }
                exportAllowed={false}
                beforeDownload={
                    consumers ? (
                        <TableFilters
                            filters={[
                                {
                                    label: t("角色", "Role"),
                                    multiple: true,
                                    value: roles,
                                    choices: ["api", "worker", "scheduler"].map((role) => [role, label(role)] as const),
                                    onChange: setRoles,
                                },
                                {
                                    label: tx("Status"),
                                    multiple: true,
                                    value: statuses,
                                    choices: ["applied", "syncing", "failed", "offline"].map(
                                        (status) => [status, label(status)] as const,
                                    ),
                                    onChange: setStatuses,
                                },
                            ]}
                            onReset={() => {
                                setRoles([]);
                                setStatuses([]);
                                listing.view.setSearch("");
                            }}
                        />
                    ) : (
                        <TableResetButton onReset={() => listing.view.setSearch("")} />
                    )
                }
                actions={
                    <Button tone="secondary" onClick={() => void listing.refetch()} disabled={listing.isFetching}>
                        {t("刷新", "Refresh")}
                    </Button>
                }
            >
                <TableViewport>
                    <Table appearance="standard" aria-label={label(view)}>
                        <thead>
                            <tr>
                                {heads.map(({ title, className }) => (
                                    <th key={title} scope="col" className={className}>
                                        {title}
                                    </th>
                                ))}
                                {!consumers && <TableActionHeader />}
                            </tr>
                        </thead>
                        <TableBody columns={count} loading={listing.isFetching && !data}>
                            {data?.items.map((row) => {
                                const status = (
                                    <StatusTag
                                        tone={
                                            ["applied", "published", "approved"].includes(row.status ?? "")
                                                ? "success"
                                                : ["failed", "rejected"].includes(row.status ?? "")
                                                  ? "danger"
                                                  : ["pending", "syncing"].includes(row.status ?? "")
                                                    ? "warning"
                                                    : "neutral"
                                        }
                                    >
                                        {label(row.status)}
                                    </StatusTag>
                                );
                                return (
                                    <tr key={row.id ?? row.group}>
                                        {consumers ? (
                                            <>
                                                <td>
                                                    <Tooltip focusable content={row.id} disableHoverableContent>
                                                        <span>{row.instance}</span>
                                                    </Tooltip>
                                                </td>
                                                <td>{label(row.role)}</td>
                                                <td>{data.generation}</td>
                                                <td>{row.checked}</td>
                                                <td>{row.applied}</td>
                                                <td>{status}</td>
                                                <td>{time(row.heartbeat)}</td>
                                            </>
                                        ) : (
                                            <>
                                                <td>
                                                    <strong>{label(row.group)}</strong>
                                                </td>
                                                <td>
                                                    <code style={{ fontFamily: "var(--vq-font-mono, monospace)" }}>
                                                        {row.group}
                                                    </code>
                                                </td>
                                                {groups ? (
                                                    <>
                                                        <td>{value(label(row.value))}</td>
                                                        <td>{row.revision}</td>
                                                        <td>{time(row.updatedAt)}</td>
                                                    </>
                                                ) : (
                                                    <>
                                                        <td>{value(label(row.value))}</td>
                                                        <td>{value(label(row.candidate))}</td>
                                                        <td>{proposals ? status : row.version}</td>
                                                        <td>{publisher(row)}</td>
                                                        {proposals && (
                                                            <td>
                                                                {row.reviewRequired
                                                                    ? t("需他人审批", "Second reviewer")
                                                                    : t("无需复核", "No reviewer")}
                                                            </td>
                                                        )}
                                                        <td>{changeReason(row)}</td>
                                                        <td>{time(row.createdAt)}</td>
                                                    </>
                                                )}
                                                {actions(row)}
                                            </>
                                        )}
                                    </tr>
                                );
                            })}
                            {!data?.items.length && (
                                <tr>
                                    <TableStateCell colSpan={count}>
                                        {listing.error && (
                                            <ErrorState error={listing.error} retry={() => void listing.refetch()} />
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {target?.action === "compare" ? (
                <CompareDialog
                    row={target.row}
                    close={() => select(undefined)}
                    canInspect={rights.some((right) => ["edit", "approve", "publish", "rollback"].includes(right))}
                />
            ) : (
                target && (
                    <ChangeDialog
                        selection={target}
                        close={() => select(undefined)}
                        saved={() => {
                            select(undefined);
                            if (["draft", "existing", "rollback"].includes(target.action)) open("proposals");
                            else void listing.refetch();
                        }}
                    />
                )
            )}
        </>
    );
}
function CompareDialog({ row, close, canInspect }: { row: Row; close: () => void; canInspect: boolean }) {
    const { label, t, publisher, changeReason } = useLabels();
    const stamp = useTableTimestamp();
    const [other, setOther] = useState<Row>();
    const id = useId();
    const header = useRef<HTMLTableRowElement>(null);
    const title = t("对比版本", "Revision to compare");
    const sameValue = row.candidate === other?.candidate;
    const revisionColumns = (r: Row) => [`#${r.version}`, changeReason(r) ?? ""];
    const fields = [
        ["candidate", t("配置值", "Value")],
        ["actor", t("发布人", "Publisher")],
        ["createdAt", t("发布时间", "Published at")],
        ["reason", t("发布原因", "Reason")],
    ] as const;

    function display(key: (typeof fields)[number][0], revision: Row) {
        const value = revision[key];
        if (!value) return null;
        if (key === "createdAt") return <time dateTime={value}>{stamp(value)}</time>;
        if (key === "actor") return publisher(revision);
        if (key === "reason") return changeReason(revision);
        if (value === "disabled") return label(value);
        return <UuidText abbreviate={false}>{value}</UuidText>;
    }

    return (
        <FormDialog
            open
            size="wide"
            className="vq-compare-revisions"
            title={label("compare")}
            description={
                <span className="vq-revision-summary">
                    {label(row.group)}
                    <span role="status">
                        {other && (
                            <StatusTag tone={sameValue ? "success" : "warning"}>
                                {sameValue ? t("配置值相同", "Same value") : t("配置值不同", "Different values")}
                            </StatusTag>
                        )}
                    </span>
                </span>
            }
            onOpenChange={(open) => {
                if (!open) close();
            }}
        >
            <DataTable label={label("compare")}>
                <TableViewport pinEdges={false}>
                    <Table className="vq-revision-comparison" numberRows={false} aria-label={label("compare")}>
                        <colgroup>
                            <col />
                            <col />
                            <col />
                        </colgroup>
                        <thead>
                            <tr ref={header}>
                                <th scope="col">{t("对比项", "Field")}</th>
                                <th scope="col">
                                    {t("基准版本", "Base revision")} <strong>#{row.version}</strong>
                                </th>
                                <th scope="col">
                                    <div className="vq-revision-picker">
                                        <label htmlFor={id}>{title}</label>
                                        <PagedSearchCombobox<Row>
                                            id={id}
                                            portal
                                            fitPopupToContent
                                            singleLineOptions
                                            popupBoundary={header}
                                            queryKey={["runtimeHistory", row.group]}
                                            read={(q, signal) =>
                                                request<Result>(
                                                    base + pageQueryString({ ...q, view: "history", group: row.group }),
                                                    "GET",
                                                    undefined,
                                                    signal,
                                                )
                                            }
                                            rowId={(r) => r.id ?? ""}
                                            columnHeaders={[tx("Version"), tx("Reason")]}
                                            rowColumns={revisionColumns}
                                            selectionSummary={versionSummary}
                                            fallbackColumns={other ? revisionColumns(other) : undefined}
                                            rowTooltip={(r) => revisionColumns(r).filter(Boolean).join(" · ")}
                                            isOptionDisabled={(r) => r.version === row.version}
                                            value={other?.id ?? ""}
                                            onChange={(_, r) => setOther(r)}
                                            fallbackLabel={
                                                other ? revisionColumns(other).filter(Boolean).join(" ") : ""
                                            }
                                            placeholder={t("搜索版本或原因", "Search revision or reason")}
                                            loadingLabel={t("加载中", "Loading")}
                                            toggleLabel={title}
                                            emptyLabel={t("暂无历史版本", "No revisions")}
                                        />
                                    </div>
                                </th>
                            </tr>
                        </thead>
                        <TableBody layout="fields" columns={3}>
                            {fields.map(([key, name]) => {
                                const changed =
                                    other &&
                                    (key === "createdAt" && row.createdAt && other.createdAt
                                        ? stamp(row.createdAt) !== stamp(other.createdAt)
                                        : row[key] !== other[key]);
                                return (
                                    <tr key={key} data-changed={changed || undefined}>
                                        <th
                                            scope="row"
                                            aria-description={changed ? t("有差异", "Different") : undefined}
                                        >
                                            {name}
                                        </th>
                                        <td>{display(key, row)}</td>
                                        <td>{other && display(key, other)}</td>
                                    </tr>
                                );
                            })}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {canInspect && row.group && row.revision && row.candidate && other?.candidate && (
                <ProfileReview
                    key={other.id}
                    history
                    t={t}
                    group={row.group}
                    revision={row.revision}
                    left={row.candidate}
                    right={other.candidate}
                />
            )}
        </FormDialog>
    );
}

class InvalidProfile extends Error {}

function ChangeDialog({ selection, close, saved }: { selection: Selection; close: () => void; saved: () => void }) {
    const { row, action, requestId } = selection;
    const { label, t, actionName, changeReason } = useLabels();
    const a = useAction();
    const [reason, setReason] = useState("");
    const [candidate, setCandidate] = useState("");
    const [profile, setProfile] = useState("");
    const id = useId();
    const editing = action === "draft";
    const creating = editing || action === "existing";
    const [name, setName] = useState("");
    const [items, setItems] = useState<Entry[]>([]);
    const pending = useRef<AbortController>();
    useEffect(() => () => pending.current?.abort(), []);
    const next = action === "existing" ? candidate : action === "revoke" ? "disabled" : row.candidate;
    const ready = editing ? Boolean(name.trim() && items.length) : Boolean(next);
    const title = actionName(action);
    const profileLabel = t("已有版本", "Existing profile");
    const info =
        action === "revoke"
            ? t("立即停用此配置，后续调用将无法使用", "Disable this setting immediately for new calls")
            : action === "rollback"
              ? t("回滚会创建新草稿，需重新审批和发布", "Rollback creates a new draft for review and publication")
              : action === "publish"
                ? t(
                      "提交后请在实例状态页核对应用序号",
                      "Check the applied generation on the Instances tab after publishing",
                  )
                : t(
                      "草稿 24 小时内有效，发布前不会影响服务",
                      "Drafts expire in 24 hours and take effect only after publication",
                  );
    function failureMessage(error: unknown) {
        if (error instanceof InvalidProfile && error.message === "subjects") {
            return t(
                "请按「外部账号=员工 UUID」逐行填写账号映射，外部账号不可重复",
                "Enter one subject=employee UUID per line. Each subject must be unique",
            );
        }
        if (error instanceof InvalidProfile || (editing && error instanceof ApiError && error.status === 422)) {
            return t(
                "请检查配置格式和必填项。变更目标地址后，请重新填写凭据",
                "Check the configuration and required fields. Re-enter credentials if the destination changed",
            );
        }
        if (!(error instanceof ApiError)) return t("无法连接服务，请检查网络", "Check the network and retry");
        if (error.status === 409)
            return t(
                "版本已变化或草稿已过期，请刷新列表后重试",
                "The revision changed or the draft expired. Refresh and retry",
            );
        if (error.status === 403)
            return t(
                "权限不足或需要另一名管理员审批",
                "Insufficient access or another administrator must review this change",
            );
        if (error.status === 422)
            return t("配置值无效，请检查范围和已有版本", "Check the value range and existing profile");
        return error.message;
    }
    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (pending.current || a.busy || !reason.trim() || !ready) return;
        const controller = new AbortController();
        pending.current = controller;
        const { signal } = controller;
        const context = { group: row.group, expectedRevision: row.revision, reason: reason.trim() };
        const waitingFrom = event.currentTarget.querySelector<HTMLElement>("button[type=submit]");
        try {
            await a.submit(
                async (complete) => {
                    // Only a positive response for this exact snapshot permits the subsequent write.
                    let data: ReturnType<typeof serialize> | undefined;
                    if (editing) {
                        if (!row.group) throw new InvalidProfile();
                        try {
                            data = serialize(row.group, items);
                        } catch (error) {
                            throw new InvalidProfile(error instanceof Error ? error.message : "");
                        }
                        const result = await request<{ valid: boolean }>(
                            base,
                            "POST",
                            { ...context, action: "validate", profile: data, requestId: crypto.randomUUID() },
                            signal,
                        );
                        if (signal.aborted) return;
                        if (result?.valid !== true) throw new InvalidProfile();
                    }
                    await request(
                        base,
                        "POST",
                        {
                            ...context,
                            action: editing ? "configure" : action === "existing" ? "draft" : action,
                            requestId,
                            ...(editing ? { label: name.trim(), profile: data } : {}),
                            ...(action === "existing" && { candidate: next }),
                            ...(action === "rollback" && { version: row.version }),
                            ...(row.proposalRevision && { proposalId: row.id, proposalRevision: row.proposalRevision }),
                        },
                        signal,
                    );
                    complete(
                        action === "publish" || action === "revoke"
                            ? t(
                                  "配置已提交，请核对各实例的应用状态",
                                  "Configuration committed. Check the status of each instance",
                              )
                            : t("配置变更已保存", "Configuration change saved"),
                        saved,
                    );
                },
                { waitingFrom, dismissible: false, signal, failureMessage },
            );
        } finally {
            pending.current = undefined;
        }
    }
    return (
        <FormDialog
            open
            title={title}
            size={action === "revoke" ? undefined : action === "existing" ? "medium" : "wide"}
            description={info}
            busy={a.busy}
            onOpenChange={(v) => {
                if (!v) close();
            }}
        >
            <form className="vq-admin-user-create" onSubmit={submit}>
                {!creating && (
                    <DetailTable
                        label={t("配置详情", "Setting details")}
                        fields={[
                            { label: t("配置项", "Setting"), value: label(row.group) },
                            { label: t("当前值", "Current value"), value: label(row.value) },
                            { label: t("目标值", "Proposed value"), value: label(next) },
                            ...(row.reason
                                ? [{ label: t("原始原因", "Original reason"), value: changeReason(row) }]
                                : []),
                        ]}
                    />
                )}
                {editing && (
                    <Field
                        label={t("版本名称", "Version name")}
                        htmlFor={id + "-name"}
                        required
                        hint={t(
                            "用简短名称标识此版本，最多 80 个字符，请勿填写密钥",
                            "Use a short name for this version, up to 80 characters. Omit secrets",
                        )}
                    >
                        <Input
                            id={id + "-name"}
                            name="label"
                            autoComplete="off"
                            required
                            maxLength={80}
                            value={name}
                            disabled={a.busy}
                            onChange={(e) => setName(e.target.value)}
                        />
                    </Field>
                )}
                {editing && row.group && row.revision && (
                    <ProfileEditor
                        t={t}
                        group={row.group}
                        revision={row.revision}
                        items={items}
                        onChange={setItems}
                        disabled={a.busy}
                    />
                )}
                {action === "existing" && (
                    <Field
                        label={profileLabel}
                        htmlFor={`${id}-profile`}
                        required
                        hint={t("选择已登记的加密配置版本", "Choose a previously registered encrypted profile")}
                    >
                        <PagedSearchCombobox<Row>
                            id={`${id}-profile`}
                            queryKey={["runtimeProfile", row.group]}
                            read={(q, signal) =>
                                request<Result>(
                                    base + pageQueryString({ ...q, view: "profiles", group: row.group }),
                                    "GET",
                                    undefined,
                                    signal,
                                )
                            }
                            rowId={(r) => r.id ?? ""}
                            singleLineOptions
                            columnHeaders={[tx("Version name"), tx("ID")]}
                            rowColumns={(r) => [r.label ?? "", r.id ?? ""]}
                            value={candidate}
                            onChange={(v, r) => {
                                setCandidate(v);
                                setProfile(r?.label ?? "");
                            }}
                            fallbackColumns={candidate ? [profile, candidate] : undefined}
                            fallbackLabel={[profile, candidate].filter(Boolean).join(" ")}
                            placeholder={t("搜索版本名称", "Search profiles")}
                            loadingLabel={t("加载中", "Loading")}
                            toggleLabel={profileLabel}
                            emptyLabel={t("暂无可用版本", "No profiles available")}
                        />
                    </Field>
                )}
                {!editing && row.group && row.revision && next && action !== "revoke" && (
                    <ProfileReview
                        key={next}
                        group={row.group}
                        revision={row.revision}
                        t={t}
                        left={row.value}
                        right={next}
                    />
                )}
                <Field
                    label={t("变更原因", "Reason for change")}
                    htmlFor={`${id}-reason`}
                    required
                    hint={t(
                        "说明变更目的和影响，最多 320 个字符，请勿填写敏感信息",
                        "Describe the purpose and impact in up to 320 characters. Omit secrets",
                    )}
                >
                    <Textarea
                        id={`${id}-reason`}
                        rows={3}
                        name="reason"
                        autoComplete="off"
                        disabled={a.busy}
                        required
                        maxLength={320}
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                    />
                </Field>
                <DialogActions>
                    <Button type="button" tone="secondary" disabled={a.busy} onClick={close}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit" disabled={a.busy || !reason.trim() || !ready}>
                        {creating ? actionName("draft") : title}
                    </Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}
