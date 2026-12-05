import { StatusTag } from "../../../components/StatusTag";
import { useContext, useId, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import type { components } from "@veriq/contracts/openapi";
import { Button, Field, Input, Select, SelectItem, Textarea } from "../../../components";
import { DetailTable } from "../../../components/DetailTable";
import { FormDialog } from "../../../components/FormDialog";
import { useCollectionPage } from "../../../components/collection-page";
import { nonBlankTextPattern } from "../../../components/inline-form-validation";
import {
    TableViewport,
    Table,
    TableStateCell,
    DataTable,
    TableBody,
    type TableExportColumn,
} from "../../../components/table-view";
import { Notice, Panel, useAction, values } from "../../../components/ui";
import { tx, useAppLocale } from "../../../i18n/locale";
import { pageQueryString } from "../../../lib/page-query";
import { request } from "../../../transport/api";
import { Auth } from "../../accounts/auth-context";
import { useWorkspace } from "../../workspaces/WorkspaceContext";
import { useWorkspaceDirectory, WorkspaceStatus } from "../../workspaces/WorkspaceDirectory";
import type { Workspace } from "../../workspaces/adapters";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../../workspaces/workspace-access";
import { RepairContext } from "./RepairContext";
import "./defects.css";

type Schemas = components["schemas"];
type Defect = Schemas["TestDefectDTO"];
type DefectState = Schemas["TestDefectState"];
type DefectChange = Schemas["TestDefectUpdate"];
type DefectPage = Schemas["TestDefectPageEnvelope"]["data"];
const transitions = {
    OPEN: ["IN_PROGRESS", "READY_FOR_RETEST"],
    IN_PROGRESS: ["OPEN", "READY_FOR_RETEST"],
    READY_FOR_RETEST: ["IN_PROGRESS", "CLOSED"],
    CLOSED: ["OPEN"],
} satisfies Record<DefectState, DefectState[]>;
type EvidenceType = "manual" | "automated";
type SourceEvidenceDraft = { type: EvidenceType; executionId: string };
type DialogMode = { type: "create" } | { type: "detail"; id: string };

const uuidPattern = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const uuid = new RegExp(String.raw`^${uuidPattern}$(?![\s\S])`);
const evidenceLabels = {
    manual: "Test defect manual execution",
    automated: "Test defect automated execution",
} as const;
const stateTones = {
    OPEN: "neutral",
    IN_PROGRESS: "neutral",
    READY_FOR_RETEST: "warning",
    CLOSED: "success",
} as const;

function stateLabel(state: DefectState) {
    return tx(`Test defect state ${state}`);
}

function sourceLabel(defect: Defect) {
    return tx(evidenceLabels[defect.manualExecutionId ? "manual" : "automated"]);
}

function workspaceQuerySignal(query: AbortSignal, workspace?: AbortSignal) {
    return workspace ? AbortSignal.any([query, workspace]) : query;
}

function evidenceLink(workspaceId: string, target: { manualExecutionId: string } | { runId: string }) {
    const path = "manualExecutionId" in target ? "/quality/manual-tests" : "/reports";
    return `${path}?${new URLSearchParams({ workspaceId, ...target })}`;
}

function draftFromLink(params: URLSearchParams, workspaceId: string): SourceEvidenceDraft | undefined {
    const spaces = params.getAll("workspaceId");
    if (spaces.length !== 1 || spaces[0].toLowerCase() !== workspaceId) return;
    const manual = params.getAll("manualExecutionId");
    const automated = params.getAll("caseExecutionId");
    if (manual.length === 1 && automated.length === 0 && uuid.test(manual[0])) {
        return { type: "manual", executionId: manual[0].toLowerCase() };
    }
    if (automated.length === 1 && manual.length === 0 && uuid.test(automated[0])) {
        return { type: "automated", executionId: automated[0].toLowerCase() };
    }
}

/** The workspace directory authorizes the selection before defect reads or writes start. */
export function TestDefectsPage() {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { signal } = useWorkspace();
    if (!user) return <Navigate to="/login" />;
    if (!workspace) {
        return (
            <Panel title="Test defects">
                <WorkspaceStatus />
            </Panel>
        );
    }
    return <DefectsWorkspace key={`${user.id}/${workspace.id}`} workspace={workspace} signal={signal} />;
}

function DefectsWorkspace({ workspace, signal }: { workspace: Workspace; signal?: AbortSignal }) {
    const { language } = useAppLocale();
    const client = useQueryClient();
    const [params, setParams] = useSearchParams();
    const [dialog, setDialog] = useState<DialogMode>();
    const viewAllowed = hasWorkspacePermission(workspace, "view");
    const writable = viewAllowed && !workspace.archived && hasWorkspacePermission(workspace, "edit");
    const root = `/workspaces/${workspace.id}/test-defects`;
    const listKey = ["workspace", workspace.id, "test-defects"] as const;
    const list = useCollectionPage({
        queryKey: listKey,
        enabled: viewAllowed,
        queryFn: ({ pageParam, signal: current }) =>
            request<DefectPage>(
                root + pageQueryString(pageParam),
                "GET",
                undefined,
                workspaceQuerySignal(current, signal),
            ),
    });
    const data = list.isSuccess && list.isFetchedAfterMount ? list.data : undefined;
    const rows = data?.items ?? [];
    const title = tx("Test defects");
    const draft = writable ? draftFromLink(params, workspace.id) : undefined;
    const clear = () => {
        setDialog(undefined);
        if (draft) {
            setParams(
                (current) => {
                    const next = new URLSearchParams(current);
                    next.delete("manualExecutionId");
                    next.delete("caseExecutionId");
                    return next;
                },
                { replace: true },
            );
        }
    };
    const refresh = () => void client.invalidateQueries({ queryKey: listKey });
    const time = (value: string) => new Date(value).toLocaleString(language, { timeZone: "UTC" });
    const columns: TableExportColumn<Defect>[] = [
        { label: tx("Test defect title"), value: (row) => row.title },
        { label: tx("Status"), value: (row) => stateLabel(row.state) },
        { label: tx("External issue Key"), value: (row) => row.issueKey },
        { label: tx("Test defect source type"), value: sourceLabel },
        { label: tx("Time (UTC)"), value: (row) => time(row.createdAt) },
    ];

    return (
        <Panel
            title="Test defects"
            action={
                writable && (
                    <Button size="regular" onClick={() => setDialog({ type: "create" })}>
                        {tx("Create test defect")}
                    </Button>
                )
            }
        >
            <WorkspaceStatus />
            {viewAllowed && (
                <DataTable
                    label={title}
                    searchLabel={tx("Search test defects")}
                    view={{ ...list.view, rows, filteredCount: data?.total }}
                    busy={list.isFetching}
                    beforeDownload={
                        <Button tone="secondary" onClick={() => list.view.setSearch("")}>
                            {tx("Table show all")}
                        </Button>
                    }
                    exportAllowed={canExportWorkspaceTable(workspace)}
                    exportColumns={columns}
                >
                    {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the table area can scroll independently. */}
                    <TableViewport as="section" aria-label={title} tabIndex={0}>
                        <Table className="vq-test-defect-table" aria-label={title}>
                            <thead>
                                <tr>
                                    {columns.map(({ label }) => (
                                        <th key={label} scope="col">
                                            {label}
                                        </th>
                                    ))}
                                </tr>
                            </thead>
                            <TableBody columns={columns.length} loading={list.isFetching && !data}>
                                {rows.length === 0 && (
                                    <tr>
                                        <TableStateCell colSpan={columns.length}>
                                            {list.error ? (
                                                <Notice error={list.error.message} />
                                            ) : (
                                                tx(list.params.q ? "No matching test defects." : "No test defects yet.")
                                            )}
                                        </TableStateCell>
                                    </tr>
                                )}
                                {rows.map((row) => (
                                    <tr key={row.id}>
                                        <th scope="row">
                                            <Button
                                                tone="ghost"
                                                onClick={() => setDialog({ type: "detail", id: row.id })}
                                            >
                                                <span className="vq-test-defect-title">{row.title}</span>
                                            </Button>
                                        </th>
                                        <td>
                                            <StatusTag tone={stateTones[row.state]}>{stateLabel(row.state)}</StatusTag>
                                        </td>
                                        <td>{row.issueKey || "—"}</td>
                                        <td>{sourceLabel(row)}</td>
                                        <td>{time(row.createdAt)}</td>
                                    </tr>
                                ))}
                            </TableBody>
                        </Table>
                    </TableViewport>
                </DataTable>
            )}
            {writable && (dialog?.type === "create" || (!dialog && draft)) && (
                <CreateDefectDialog
                    key={draft?.executionId}
                    root={root}
                    sourceDraft={draft}
                    signal={signal}
                    close={clear}
                    saved={refresh}
                />
            )}
            {viewAllowed && dialog?.type === "detail" && (
                <DefectDetailsDialog
                    key={dialog.id}
                    path={`${root}/${encodeURIComponent(dialog.id)}`}
                    workspaceId={workspace.id}
                    signal={signal}
                    writable={writable}
                    canAskAgent={writable && hasWorkspacePermission(workspace, "execute")}
                    canInspectRepository={hasWorkspacePermission(workspace, "manage_workspace")}
                    close={clear}
                    saved={refresh}
                />
            )}
        </Panel>
    );
}

function CreateDefectDialog({
    root,
    sourceDraft,
    signal,
    close,
    saved,
}: {
    root: string;
    sourceDraft?: SourceEvidenceDraft;
    signal?: AbortSignal;
    close: () => void;
    saved: () => void;
}) {
    const id = useId();
    const [source, setSource] = useState<EvidenceType>(sourceDraft?.type ?? "manual");
    const replay = useRef<{ fingerprint: string; requestId: string }>();
    const action = useAction();

    function submit(event: FormEvent<HTMLFormElement>) {
        const form = values(event);
        const input: Omit<Schemas["TestDefectCreate"], "requestId"> = {
            title: form.title.trim(),
            description: form.description.trim(),
            issueKey: form.issueKey.trim(),
            [source === "manual" ? "manualExecutionId" : "caseExecutionId"]: form.sourceExecutionId.toLowerCase(),
        };
        const fingerprint = JSON.stringify(input);
        if (replay.current?.fingerprint !== fingerprint) {
            replay.current = { fingerprint, requestId: crypto.randomUUID() };
        }
        const { requestId } = replay.current;
        void action.submit(
            async (complete) => {
                await request<Defect>(root, "POST", { ...input, requestId }, signal);
                saved();
                complete(tx("Test defect created."), close);
            },
            { signal, waitingFrom: submitter(event), dismissible: false },
        );
    }

    return (
        <FormDialog open onOpenChange={close} title={tx("Create test defect")} busy={action.busy}>
            <form className="vq-form" onSubmit={submit}>
                <Field
                    label={tx("Test defect title")}
                    htmlFor={`${id}-title`}
                    required
                    hint={tx("Enter a short title for this test defect.")}
                >
                    <Input
                        id={`${id}-title`}
                        name="title"
                        required
                        maxLength={200}
                        pattern={nonBlankTextPattern(200)}
                    />
                </Field>
                <Field
                    label={tx("Test defect description")}
                    htmlFor={`${id}-description`}
                    required
                    hint={tx("Describe the observed failure.")}
                >
                    <Textarea
                        id={`${id}-description`}
                        name="description"
                        required
                        maxLength={8000}
                        onChange={({ currentTarget }) =>
                            currentTarget.setCustomValidity(
                                currentTarget.value && !currentTarget.value.trim()
                                    ? tx("Describe the observed failure.")
                                    : "",
                            )
                        }
                    />
                </Field>
                <Field label={tx("External issue Key")} htmlFor={`${id}-issue`}>
                    <Input id={`${id}-issue`} name="issueKey" maxLength={100} />
                </Field>
                <Field label={tx("Test defect source type")} htmlFor={`${id}-type`} required>
                    <Select
                        id={`${id}-type`}
                        value={source}
                        onValueChange={(value) => setSource(value === "manual" ? "manual" : "automated")}
                        required
                        escapeClosesSelectOnly
                    >
                        <SelectItem value="manual">{tx(evidenceLabels.manual)}</SelectItem>
                        <SelectItem value="automated">{tx(evidenceLabels.automated)}</SelectItem>
                    </Select>
                </Field>
                <Field
                    label={tx("Source execution ID")}
                    htmlFor={`${id}-source`}
                    required
                    hint={tx("Enter a failed execution ID from this Workspace.")}
                >
                    <Input
                        id={`${id}-source`}
                        name="sourceExecutionId"
                        required
                        pattern={uuidPattern}
                        maxLength={36}
                        defaultValue={sourceDraft?.executionId}
                    />
                </Field>
                <div className="vq-actions">
                    <Button size="regular" tone="secondary" onClick={close} disabled={action.busy}>
                        {tx("Cancel")}
                    </Button>
                    <Button size="regular" type="submit" disabled={action.busy}>
                        {tx("Create test defect")}
                    </Button>
                </div>
            </form>
        </FormDialog>
    );
}

function DefectDetailsDialog({
    path,
    workspaceId,
    signal,
    writable,
    canAskAgent,
    canInspectRepository,
    close,
    saved,
}: {
    path: string;
    workspaceId: string;
    signal?: AbortSignal;
    writable: boolean;
    canAskAgent: boolean;
    canInspectRepository: boolean;
    close: () => void;
    saved: () => void;
}) {
    const { language } = useAppLocale();
    const [editing, setEditing] = useState<Defect>();
    const action = useAction();
    const detail = useQuery({
        queryKey: ["workspace", workspaceId, "test-defect", path],
        queryFn: ({ signal: current }) =>
            request<Defect>(path, "GET", undefined, workspaceQuerySignal(current, signal)),
    });
    const defect = detail.isSuccess && detail.isFetchedAfterMount ? detail.data : undefined;
    const showEdit = writable && Boolean(editing);
    const title = tx(showEdit ? "Edit test defect" : "Test defect details");
    return (
        <FormDialog open onOpenChange={close} title={title} busy={action.busy}>
            {detail.error && <Notice error={detail.error.message} />}
            {!defect && !detail.error && <p role="status">{tx("Loading VeriQ…")}</p>}
            {defect &&
                (showEdit && editing ? (
                    <EditDefectForm
                        defect={editing}
                        busy={action.busy}
                        cancel={() => setEditing(undefined)}
                        submit={(event, change) =>
                            void action.submit(
                                async (complete) => {
                                    await request<Defect>(path, "PATCH", change, signal);
                                    saved();
                                    void detail.refetch();
                                    complete(tx("Test defect updated."), () => setEditing(undefined));
                                },
                                { signal, waitingFrom: submitter(event), dismissible: false },
                            )
                        }
                    />
                ) : (
                    <>
                        <DetailTable
                            label={title}
                            fields={[
                                { label: tx("Test defect title"), value: defect.title },
                                {
                                    label: tx("Test defect description"),
                                    value: <span className="vq-test-defect-description">{defect.description}</span>,
                                },
                                { label: tx("Status"), value: stateLabel(defect.state) },
                                { label: tx("External issue Key"), value: defect.issueKey || "—" },
                                {
                                    label: tx("Test defect source"),
                                    value: <SourceEvidence defect={defect} workspaceId={workspaceId} />,
                                },
                                {
                                    label: tx("Test defect retest"),
                                    value: defect.retestExecutionId ? (
                                        <Link
                                            to={evidenceLink(workspaceId, {
                                                manualExecutionId: defect.retestExecutionId,
                                            })}
                                        >
                                            {defect.retestExecutionId}
                                        </Link>
                                    ) : (
                                        defect.retestCaseExecutionId || "—"
                                    ),
                                },
                                { label: tx("Revision"), value: defect.revision },
                                {
                                    label: tx("Time (UTC)"),
                                    value: new Date(defect.createdAt).toLocaleString(language, { timeZone: "UTC" }),
                                },
                            ]}
                        />
                        <RepairContext
                            path={path}
                            workspaceId={workspaceId}
                            signal={signal}
                            canAskAgent={canAskAgent}
                            canInspectRepository={canInspectRepository}
                        />
                        {writable && (
                            <div className="vq-actions">
                                <Button size="regular" onClick={() => setEditing(defect)}>
                                    {tx("Edit test defect")}
                                </Button>
                            </div>
                        )}
                    </>
                ))}
        </FormDialog>
    );
}

function SourceEvidence({ defect, workspaceId }: { defect: Defect; workspaceId: string }) {
    if (defect.manualExecutionId) {
        return (
            <Link to={evidenceLink(workspaceId, { manualExecutionId: defect.manualExecutionId })}>
                {defect.manualExecutionId}
            </Link>
        );
    }
    if (defect.runId) {
        return (
            <Link to={evidenceLink(workspaceId, { runId: defect.runId })}>
                {defect.caseExecutionId || defect.runId}
            </Link>
        );
    }
    return defect.caseExecutionId || "—";
}

function EditDefectForm({
    defect,
    busy,
    cancel,
    submit,
}: {
    defect: Defect;
    busy: boolean;
    cancel: () => void;
    submit: (event: FormEvent<HTMLFormElement>, input: DefectChange) => void;
}) {
    const id = useId();
    const [state, setState] = useState(defect.state);
    const manual = Boolean(defect.manualExecutionId);
    const existingRetest = (manual ? defect.retestExecutionId : defect.retestCaseExecutionId) ?? "";
    const [retestId, setRetestId] = useState(existingRetest);
    const closing = defect.state !== "CLOSED" && state === "CLOSED";
    const showRetest = state === "READY_FOR_RETEST" || closing;
    const availableStates: DefectState[] = [defect.state, ...transitions[defect.state]];

    function save(event: FormEvent<HTMLFormElement>) {
        const form = values(event);
        const next: DefectChange = { revision: defect.revision };
        const issueKey = form.issueKey.trim();
        const retest = form.retest?.toLowerCase();
        if (state !== defect.state) next.state = state;
        if (issueKey !== (defect.issueKey ?? "")) next.issueKey = issueKey;
        if (retest && (closing || retest !== existingRetest)) {
            next[manual ? "retestExecutionId" : "retestCaseExecutionId"] = retest;
        }
        if (next.state || next.issueKey !== undefined || next.retestExecutionId || next.retestCaseExecutionId) {
            submit(event, next);
        } else {
            cancel();
        }
    }

    return (
        <form className="vq-form" onSubmit={save}>
            <Field label={tx("Status")} htmlFor={`${id}-state`} required>
                <Select
                    id={`${id}-state`}
                    value={state}
                    onValueChange={(value) => {
                        const selected = availableStates.find((option) => option === value);
                        if (selected) setState(selected);
                    }}
                    required
                    escapeClosesSelectOnly
                >
                    {availableStates.map((option) => (
                        <SelectItem key={option} value={option}>
                            {stateLabel(option)}
                        </SelectItem>
                    ))}
                </Select>
            </Field>
            <Field label={tx("External issue Key")} htmlFor={`${id}-issue`}>
                <Input id={`${id}-issue`} name="issueKey" defaultValue={defect.issueKey ?? ""} maxLength={100} />
            </Field>
            {showRetest && (
                <Field
                    label={tx("Retest execution ID")}
                    htmlFor={`${id}-retest`}
                    required={closing}
                    hint={tx(
                        manual
                            ? "Enter a passing manual retest of the source execution."
                            : "Enter a later passing execution of the same published case version.",
                    )}
                >
                    <Input
                        id={`${id}-retest`}
                        name="retest"
                        required={closing}
                        value={retestId}
                        onChange={(event) => setRetestId(event.target.value)}
                        pattern={uuidPattern}
                        maxLength={36}
                    />
                </Field>
            )}
            <div className="vq-actions">
                <Button size="regular" tone="secondary" onClick={cancel} disabled={busy}>
                    {tx("Cancel")}
                </Button>
                <Button size="regular" type="submit" disabled={busy}>
                    {tx("Save")}
                </Button>
            </div>
        </form>
    );
}

function submitter(event: FormEvent<HTMLFormElement>) {
    const button = event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
    return button instanceof HTMLElement ? button : event.currentTarget;
}
