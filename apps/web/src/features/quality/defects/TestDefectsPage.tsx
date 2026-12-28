import { PreviewButton } from "../../../components/attachments/PreviewButton";
import { PageLoading } from "../../../components/PageLoading";
import { Spinner } from "../../../components/Spinner";
import { StatusTag } from "../../../components/StatusTag";
import { useContext, useId, useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import type { components } from "@veriq/contracts/openapi";
import { DialogActions } from "@veriq/ui";
import { Button, Field, Input, Select, SelectItem } from "../../../components";
import { IconButton } from "../../../components/Button";
import { FilterDateRange, FilterMultiSelect } from "../../../components/CollectionFilterFields";
import { DetailTable } from "../../../components/DetailTable";
import { FormDialog } from "../../../components/FormDialog";
import { Sheet } from "../../../components/Sheet";
import { RowActions, TableActionCell, TableActionHeader } from "../../../components/TableActions";
import { TableResetButton } from "../../../components/TableFilters";
import { Tooltip } from "../../../components/Tooltip";
import { useCollectionPage } from "../../../components/collection-page";
import {
    TableViewport,
    Table,
    TableStateCell,
    DataTable,
    TableBody,
    type TableExportColumn,
} from "../../../components/table-view";
import { ErrorState } from "../../../components/ErrorState";
import { Panel, useAction, values } from "../../../components/ui";
import { tx, useAppLocale } from "../../../i18n/locale";
import { useDisplayTimeZone, useTableTimestamp } from "../../../i18n/display-time-zone";
import { dateRangeInstants } from "../../../components/collection-dates";
import { pageQueryString } from "../../../lib/page-query";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { ApiError, binaryRequest, request } from "../../../transport/api";
import { Auth } from "../../accounts/auth-context";
import { useAgentWindow, type AgentWindowTarget } from "../../agent/agent-window";
import { useWorkspace } from "../../workspaces/WorkspaceContext";
import { useWorkspaceDirectory, WorkspaceStatus } from "../../workspaces/WorkspaceDirectory";
import type { Workspace } from "../../workspaces/adapters";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../../workspaces/workspace-access";
import { FilterDialogButton } from "../../../components/FilterDialogButton";
import { RepairContext, type DefectRepairContext } from "./RepairContext";
import { evidenceLabels, submitter, uuid, type SourceEvidenceDraft } from "./defect-form";
import { CreateDefectDrawer } from "./CreateDefectDrawer";
import { DefectExecutionCombobox } from "./DefectExecutionCombobox";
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
type DrawerMode = { type: "create"; open: boolean } | { type: "detail"; id: string; open: boolean };
type DefectFilters = { states: DefectState[]; sources: string[]; from: string; to: string };
const emptyFilters: DefectFilters = { states: [], sources: [], from: "", to: "" };

const stateTones = {
    OPEN: "neutral",
    IN_PROGRESS: "neutral",
    READY_FOR_RETEST: "warning",
    CLOSED: "success",
} as const;

function stateLabel(state: DefectState) {
    return tx(`Test defect state ${state}`);
}

function DefectStateBadge({ state }: { state: DefectState }) {
    return <StatusTag tone={stateTones[state]}>{stateLabel(state)}</StatusTag>;
}

function sourceLabel(defect: Defect) {
    return tx(evidenceLabels[defect.manualExecutionId ? "manual" : "automated"]);
}

function defectPrompt(defect: Defect, context: DefectRepairContext, repository: boolean) {
    const heading = repository
        ? tx("Review this defect against the configured Git repositories. Cite commits and lines.")
        : tx("Review this defect and suggest how to verify a fix.");
    const facts = [
        `${tx("Test defect title")} · ${defect.title}`,
        `${tx("Status")} · ${stateLabel(defect.state)}`,
        ...(defect.issueKey ? [`${tx("External issue Key")} · ${defect.issueKey}`] : []),
        `${tx("Test defect source")} · ${sourceLabel(defect)} · ${defect.manualExecutionId ?? defect.caseExecutionId}`,
    ].join("\n");
    const repair = [
        tx("Repair context"),
        `${tx("System logs in repair context")} · ${context.logCount}`,
        ...(context.runId ? [`${tx("Run ID")} · ${context.runId}`] : []),
        ...(context.sourceRepository
            ? [`${tx("Repair source code repository")} · ${context.sourceRepository.ref}`]
            : []),
        ...(context.knowledgeRepository ? [`${tx("Knowledge repository")} · ${context.knowledgeRepository.ref}`] : []),
        ...context.suggestedActions.map((action) => tx(`Repair action ${action}`)),
    ].join("\n");
    const beforeDescription = `${heading}\n\n${facts}\n\n${repair}\n\n${tx("Test defect description")}\n`;
    return `${beforeDescription}${defect.description}`.slice(0, 8_000);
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

/**
 * The workspace directory authorizes the selection before defect reads or writes start.
 */
export function TestDefectsPage() {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { signal } = useWorkspace();
    if (!user) return <Navigate to="/login" />;
    if (!workspace) {
        return (
            <Panel title="Test defects" hideTitle>
                <WorkspaceStatus />
            </Panel>
        );
    }
    return <DefectsWorkspace key={`${user.id}/${workspace.id}`} workspace={workspace} signal={signal} />;
}

function DefectsWorkspace({ workspace, signal }: { workspace: Workspace; signal?: AbortSignal }) {
    useAppLocale();
    const timestamp = useTableTimestamp();
    const client = useQueryClient();
    const [params, setParams] = useSearchParams();
    const [drawer, setDrawer] = useState<DrawerMode>();
    const createTrigger = useRef<HTMLButtonElement>(null);
    const viewTrigger = useRef<HTMLButtonElement | null>(null);
    const [filters, setFilters] = useState(emptyFilters);
    const [filterOpen, setFilterOpen] = useState(false);
    const viewAllowed = hasWorkspacePermission(workspace, "view");
    const writable = viewAllowed && !workspace.archived && hasWorkspacePermission(workspace, "edit");
    const root = `/workspaces/${workspace.id}/test-defects`;
    const listKey = ["workspace", workspace.id, "test-defects"] as const;
    const timeZone = useDisplayTimeZone();
    const conditions = {
        ...dateRangeInstants(filters.from, filters.to, timeZone),
        state: [...filters.states].sort().join(","),
        source: [...filters.sources].sort().join(","),
    };
    const list = useCollectionPage({
        sorting: { table: "defects", fields: { state: tx("Status"), createdAt: tx("Registered at") } },
        queryKey: [...listKey, conditions],
        enabled: viewAllowed,
        queryFn: ({ pageParam, signal: current }) =>
            request<DefectPage>(
                root + pageQueryString({ ...pageParam, ...conditions }),
                "GET",
                undefined,
                workspaceQuerySignal(current, signal),
            ),
    });
    const data = list.isSuccess && list.isFetchedAfterMount ? list.data : undefined;
    const rows = data?.items ?? [];
    const title = tx("Test defects");
    const hasFilters = Boolean(list.params.q || Object.values(conditions).some(Boolean));
    const linkedId = params.get("defectId");
    const linkedDetail =
        viewAllowed &&
        linkedId &&
        uuid.test(linkedId) &&
        params.getAll("defectId").length === 1 &&
        params.getAll("workspaceId").length === 1 &&
        params.get("workspaceId")?.toLowerCase() === workspace.id &&
        !params.has("caseExecutionId") &&
        !params.has("manualExecutionId")
            ? linkedId.toLowerCase()
            : undefined;
    const detail =
        drawer?.type === "detail" ? drawer : !drawer && linkedDetail ? { id: linkedDetail, open: true } : undefined;
    const draft = writable && !params.has("defectId") ? draftFromLink(params, workspace.id) : undefined;
    const finishCreate = () => {
        setDrawer(undefined);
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
    const columns: TableExportColumn<Defect>[] = [
        { label: tx("Test defect title"), value: (row) => row.title },
        { label: tx("Status"), value: (row) => stateLabel(row.state) },
        { label: tx("External issue Key"), value: (row) => row.issueKey },
        { label: tx("Test defect source type"), value: sourceLabel },
        { label: tx("Registered at"), value: (row) => timestamp(row.createdAt) },
    ];

    return (
        <Panel title="Test defects" hideTitle>
            <WorkspaceStatus />
            {viewAllowed && <PageLoading pending={list.isPending} initialOnly />}
            {viewAllowed && (
                <DataTable
                    actions={
                        writable && (
                            <Button
                                ref={createTrigger}
                                className="vq-test-defect-register"
                                size="regular"
                                onClick={() => setDrawer({ type: "create", open: true })}
                            >
                                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                    <path
                                        d="M8 3v10M3 8h10"
                                        stroke="currentColor"
                                        strokeWidth="1.5"
                                        strokeLinecap="round"
                                    />
                                </svg>
                                {tx("Create test defect")}
                            </Button>
                        )
                    }
                    label={title}
                    searchLabel={tx("Search defect titles or external issue keys")}
                    view={{ ...list.view, rows, filteredCount: data?.total }}
                    busy={list.isFetching}
                    beforeDownload={
                        <>
                            <FilterDialogButton onClick={() => setFilterOpen(true)} />
                            <TableResetButton
                                onReset={() => {
                                    setFilters(emptyFilters);
                                    list.view.setSearch("");
                                    list.view.setPage(1);
                                }}
                            />
                        </>
                    }
                    exportAllowed={canExportWorkspaceTable(workspace)}
                    exportColumns={columns}
                >
                    <TableViewport as="section" aria-label={title} tabIndex={0}>
                        <Table className="vq-test-defect-table" aria-label={title}>
                            <thead>
                                <tr>
                                    {columns.map(({ label }) => (
                                        <th
                                            key={label}
                                            scope="col"
                                            className={label === tx("Status") ? "vq-table-center" : undefined}
                                        >
                                            {label}
                                        </th>
                                    ))}
                                    <TableActionHeader />
                                </tr>
                            </thead>
                            <TableBody columns={columns.length + 1} loading={list.isFetching && !data}>
                                {rows.length === 0 && (
                                    <tr>
                                        <TableStateCell colSpan={columns.length + 1}>
                                            {list.error ? (
                                                <ErrorState error={list.error} retry={() => void list.refetch()} />
                                            ) : (
                                                tx(hasFilters ? "No matching test defects." : "No test defects yet.")
                                            )}
                                        </TableStateCell>
                                    </tr>
                                )}
                                {rows.map((row) => (
                                    <tr key={row.id}>
                                        <th scope="row">
                                            <Tooltip focusable content={row.title} disableHoverableContent>
                                                <span className="vq-test-defect-title">{row.title}</span>
                                            </Tooltip>
                                        </th>
                                        <td>
                                            <DefectStateBadge state={row.state} />
                                        </td>
                                        <td>{row.issueKey}</td>
                                        <td className="vq-table-compact">{sourceLabel(row)}</td>
                                        <td>
                                            <time dateTime={row.createdAt}>{timestamp(row.createdAt)}</time>
                                        </td>
                                        <TableActionCell>
                                            <RowActions>
                                                <IconButton
                                                    tone="secondary"
                                                    aria-label={tx("View test defect")}
                                                    tooltip={tx("View test defect")}
                                                    onClick={(event) => {
                                                        viewTrigger.current = event.currentTarget;
                                                        setDrawer({ type: "detail", id: row.id, open: true });
                                                    }}
                                                >
                                                    <svg aria-hidden="true" width="16" height="16">
                                                        <use href={`${icons}#view`} />
                                                    </svg>
                                                </IconButton>
                                            </RowActions>
                                        </TableActionCell>
                                    </tr>
                                ))}
                            </TableBody>
                        </Table>
                    </TableViewport>
                </DataTable>
            )}
            {filterOpen && (
                <DefectFilterDialog
                    value={filters}
                    close={() => setFilterOpen(false)}
                    apply={(value) => {
                        setFilters(value);
                        list.view.setPage(1);
                        setFilterOpen(false);
                    }}
                />
            )}
            {writable && (drawer?.type === "create" || (!drawer && draft)) && (
                <CreateDefectDrawer
                    key={draft?.executionId}
                    open={drawer?.open ?? true}
                    fallbackFocus={createTrigger}
                    workspaceId={workspace.id}
                    sourceDraft={draft}
                    signal={signal}
                    close={() => setDrawer({ type: "create", open: false })}
                    afterClose={finishCreate}
                />
            )}
            {viewAllowed && detail && (
                <DefectDetailsDrawer
                    key={detail.id}
                    open={detail.open}
                    fallbackFocus={viewTrigger}
                    path={`${root}/${encodeURIComponent(detail.id)}`}
                    workspaceId={workspace.id}
                    signal={signal}
                    writable={writable}
                    canAskAgent={writable && hasWorkspacePermission(workspace, "execute")}
                    canInspectRepository={hasWorkspacePermission(workspace, "manage_workspace")}
                    close={() => {
                        setDrawer({ type: "detail", id: detail.id, open: false });
                        if (linkedDetail) {
                            const next = new URLSearchParams(params);
                            next.delete("defectId");
                            setParams(next, { replace: true });
                        }
                    }}
                    afterClose={() =>
                        setDrawer((current) => (current?.type === "detail" && !current.open ? undefined : current))
                    }
                    saved={refresh}
                />
            )}
        </Panel>
    );
}

function DefectFilterDialog({
    value,
    close,
    apply,
}: {
    value: DefectFilters;
    close: () => void;
    apply: (value: DefectFilters) => void;
}) {
    const id = useId();
    const [draft, setDraft] = useState(value);
    const [invalid, setInvalid] = useState(false);
    return (
        <FormDialog
            open
            onOpenChange={(open) => !open && close()}
            title={tx("Filter test defects")}
            description={tx("Filter defects by status, original execution type or registration date.")}
            size="large"
        >
            <form
                className="vq-collection-filter-form vq-defect-filter-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (draft.from && draft.to && draft.from > draft.to) {
                        setInvalid(true);
                        return;
                    }
                    apply(draft);
                }}
            >
                <div className="vq-collection-filter-row">
                    <Field label={tx("Status")} htmlFor={`${id}-status`}>
                        <FilterMultiSelect
                            id={`${id}-status`}
                            label={tx("Status")}
                            value={draft.states}
                            choices={(Object.keys(transitions) as DefectState[]).map((state) => [
                                state,
                                stateLabel(state),
                            ])}
                            onChange={(states) => setDraft((current) => ({ ...current, states }))}
                        />
                    </Field>
                    <Field label={tx("Test defect source type")} htmlFor={`${id}-source`}>
                        <FilterMultiSelect
                            id={`${id}-source`}
                            label={tx("Test defect source type")}
                            value={draft.sources}
                            choices={[
                                ["MANUAL", tx(evidenceLabels.manual)],
                                ["AUTOMATED", tx(evidenceLabels.automated)],
                            ]}
                            onChange={(sources) => setDraft((current) => ({ ...current, sources }))}
                        />
                    </Field>
                </div>
                <FilterDateRange
                    label={tx("Registration dates")}
                    startLabel={tx("Registration start date")}
                    endLabel={tx("Registration end date")}
                    startDate={draft.from}
                    endDate={draft.to}
                    invalid={invalid}
                    calendarPlacement="top end"
                    onFocus={() => setInvalid(false)}
                    onStartChange={(from) => setDraft((current) => ({ ...current, from }))}
                    onEndChange={(to) => setDraft((current) => ({ ...current, to }))}
                />
                <DialogActions>
                    <Button tone="secondary" onClick={close}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit">{tx("Apply filters")}</Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}

function DefectDetailsDrawer({
    open,
    fallbackFocus,
    path,
    workspaceId,
    signal,
    writable,
    canAskAgent,
    canInspectRepository,
    close,
    afterClose,
    saved,
}: {
    open: boolean;
    fallbackFocus: RefObject<HTMLButtonElement>;
    path: string;
    workspaceId: string;
    signal?: AbortSignal;
    writable: boolean;
    canAskAgent: boolean;
    canInspectRepository: boolean;
    close: () => void;
    afterClose: () => void;
    saved: () => void;
}) {
    useAppLocale();
    const timestamp = useTableTimestamp();
    const [editing, setEditing] = useState<Defect>();
    const agentWindow = useAgentWindow();
    const pendingAgent = useRef<AgentWindowTarget>();
    const action = useAction();
    const detail = useQuery({
        queryKey: ["workspace", workspaceId, "test-defect", path],
        enabled: open,
        queryFn: ({ signal: current }) =>
            request<Defect>(path, "GET", undefined, workspaceQuerySignal(current, signal)),
    });
    const defect = detail.isSuccess && detail.isFetchedAfterMount ? detail.data : undefined;
    const showEdit = writable && Boolean(editing);
    const editTrigger = useRef<HTMLButtonElement>(null);
    const wasEditing = useRef(false);
    useLayoutEffect(() => {
        if (open && wasEditing.current && !showEdit) editTrigger.current?.focus();
        wasEditing.current = showEdit;
    }, [open, showEdit]);
    const title = tx(showEdit ? "Edit test defect" : "Test defect details");
    return (
        <Sheet
            open={open}
            title={title}
            resizable
            fallbackFocus={fallbackFocus}
            onAfterClose={() => {
                const pending = pendingAgent.current;
                pendingAgent.current = undefined;
                afterClose();
                if (pending && writable && canAskAgent && !signal?.aborted) agentWindow?.open(pending);
            }}
            onOpenChange={(next) => {
                if (!next && !action.busy) close();
            }}
        >
            {detail.error && <ErrorState error={detail.error} retry={() => void detail.refetch()} />}
            {!defect && !detail.error && <Spinner label={tx("Loading VeriQ…")} />}
            {defect &&
                (showEdit && editing ? (
                    <EditDefectForm
                        defect={editing}
                        root={`/workspaces/${workspaceId}/test-defects`}
                        signal={signal}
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
                    <div className="vq-test-defect-details">
                        <DetailTable
                            label={title}
                            fields={[
                                { label: tx("Test defect title"), value: defect.title },
                                {
                                    label: tx("Test defect description"),
                                    value: <span className="vq-test-defect-description">{defect.description}</span>,
                                },
                                { label: tx("Status"), value: <DefectStateBadge state={defect.state} /> },
                                { label: tx("External issue Key"), value: defect.issueKey },
                                {
                                    label: tx("Test defect source"),
                                    identifier: true,
                                    value: <SourceEvidence defect={defect} workspaceId={workspaceId} />,
                                },
                                {
                                    label: tx("Test defect retest"),
                                    identifier: true,
                                    value: defect.retestExecutionId ? (
                                        <Link
                                            to={evidenceLink(workspaceId, {
                                                manualExecutionId: defect.retestExecutionId,
                                            })}
                                        >
                                            <span data-vq-identifier>{defect.retestExecutionId}</span>
                                        </Link>
                                    ) : (
                                        defect.retestCaseExecutionId
                                    ),
                                },
                                { label: tx("Revision"), value: defect.revision },
                                {
                                    label: tx("Registered at"),
                                    value: <time dateTime={defect.createdAt}>{timestamp(defect.createdAt)}</time>,
                                },
                                ...(defect.attachments?.length
                                    ? [
                                          {
                                              label: tx("Defect attachments"),
                                              value: (
                                                  <ul className="vq-defect-attachments">
                                                      {defect.attachments.map((file) => (
                                                          <li key={file.id}>
                                                              <PreviewButton
                                                                  name={file.name}
                                                                  path={path + "/attachments/" + file.id}
                                                              />
                                                              <a
                                                                  href={`/api/v1${path}/attachments/${file.id}`}
                                                                  download={file.name}
                                                              >
                                                                  {file.name}
                                                              </a>
                                                          </li>
                                                      ))}
                                                  </ul>
                                              ),
                                          },
                                      ]
                                    : []),
                            ]}
                        />
                        <RepairContext
                            path={path}
                            workspaceId={workspaceId}
                            signal={signal}
                            canAskAgent={canAskAgent && Boolean(agentWindow)}
                            canInspectRepository={canInspectRepository}
                            onAnalyze={(context, repository) => {
                                pendingAgent.current = {
                                    kind: "draft",
                                    workspaceId,
                                    title: `${tx("Test defects")} · ${defect.title}`,
                                    context: { domain: "DEFECT_REPAIR", defectId: defect.id },
                                    prompt: defectPrompt(defect, context, repository),
                                    attachments: (defect.attachments ?? []).map((file) => ({
                                        ...file,
                                        download: async (requestSignal) => {
                                            const active = workspaceQuerySignal(requestSignal, signal);
                                            const response = await binaryRequest(
                                                `${path}/attachments/${file.id}`,
                                                active,
                                            );
                                            if (!response.ok) {
                                                const error = await response.json();
                                                throw new ApiError(
                                                    error.code,
                                                    error.message,
                                                    response.status,
                                                    error.requestId,
                                                );
                                            }
                                            const blob = await response.blob();
                                            active.throwIfAborted();
                                            if (blob.size !== file.sizeBytes)
                                                throw new Error(tx("Unable to read defect attachment."));
                                            return new File([blob], file.name);
                                        },
                                    })),
                                };
                                close();
                            }}
                            editAction={
                                writable && (
                                    <Button ref={editTrigger} size="regular" onClick={() => setEditing(defect)}>
                                        {tx("Edit defect action")}
                                    </Button>
                                )
                            }
                        />
                    </div>
                ))}
        </Sheet>
    );
}

function SourceEvidence({ defect, workspaceId }: { defect: Defect; workspaceId: string }) {
    if (defect.manualExecutionId) {
        return (
            <Link to={evidenceLink(workspaceId, { manualExecutionId: defect.manualExecutionId })}>
                <span data-vq-identifier>{defect.manualExecutionId}</span>
            </Link>
        );
    }
    if (defect.runId) {
        return (
            <Link to={evidenceLink(workspaceId, { runId: defect.runId })}>
                <span data-vq-identifier>{defect.caseExecutionId || defect.runId}</span>
            </Link>
        );
    }
    return defect.caseExecutionId ? <span data-vq-identifier>{defect.caseExecutionId}</span> : null;
}

function EditDefectForm({
    defect,
    root,
    signal,
    busy,
    cancel,
    submit,
}: {
    defect: Defect;
    root: string;
    signal?: AbortSignal;
    busy: boolean;
    cancel: () => void;
    submit: (event: FormEvent<HTMLFormElement>, input: DefectChange) => void;
}) {
    const id = useId();
    const [state, setState] = useState(defect.state);
    const manual = Boolean(defect.manualExecutionId);
    const existingRetest = (manual ? defect.retestExecutionId : defect.retestCaseExecutionId) ?? "";
    const [retestId, setRetestId] = useState(existingRetest);
    const [invalidRetest, setInvalidRetest] = useState(false);
    const issueKeyField = useRef<HTMLInputElement>(null);
    useLayoutEffect(() => {
        issueKeyField.current?.focus();
    }, []);
    const closing = defect.state !== "CLOSED" && state === "CLOSED";
    const showRetest = state === "READY_FOR_RETEST" || closing;
    const availableStates: DefectState[] = [defect.state, ...transitions[defect.state]];

    function save(event: FormEvent<HTMLFormElement>) {
        const form = values(event);
        if (busy || signal?.aborted) return;
        if (showRetest && (closing || retestId) && !uuid.test(retestId)) {
            document.getElementById(`${id}-retest`)?.focus();
            setInvalidRetest(true);
            return;
        }
        const next: DefectChange = { revision: defect.revision };
        const issueKey = form.issueKey.trim();
        if (state !== defect.state) next.state = state;
        if (issueKey !== (defect.issueKey ?? "")) next.issueKey = issueKey;
        if (showRetest && retestId && (closing || retestId !== existingRetest)) {
            next[manual ? "retestExecutionId" : "retestCaseExecutionId"] = retestId;
        }
        if (next.state || next.issueKey !== undefined || next.retestExecutionId || next.retestCaseExecutionId) {
            submit(event, next);
        } else {
            cancel();
        }
    }

    return (
        <form
            className="vq-form"
            onSubmit={save}
            onInput={({ target }) => {
                if (target instanceof HTMLInputElement && target.id === `${id}-retest`) setInvalidRetest(false);
            }}
        >
            <Field
                label={tx("External issue Key")}
                htmlFor={`${id}-issue`}
                hint={tx("Enter the external ticket key, if available (for example, QA-123).")}
            >
                <Input
                    ref={issueKeyField}
                    id={`${id}-issue`}
                    name="issueKey"
                    defaultValue={defect.issueKey ?? ""}
                    maxLength={100}
                />
            </Field>
            <Field
                label={tx("Status")}
                htmlFor={`${id}-state`}
                hint={tx("Select the current stage. Closing the defect requires a passing retest.")}
                required
            >
                <Select
                    id={`${id}-state`}
                    value={state}
                    onValueChange={(value) => {
                        const selected = availableStates.find((option) => option === value);
                        if (selected) {
                            setState(selected);
                            setInvalidRetest(false);
                        }
                    }}
                    required
                    escapeClosesSelectOnly
                >
                    {availableStates.map((option) => (
                        <SelectItem key={option} value={option}>
                            <DefectStateBadge state={option} />
                        </SelectItem>
                    ))}
                </Select>
            </Field>
            {showRetest && (
                <Field
                    label={tx("Retest execution ID")}
                    htmlFor={`${id}-retest`}
                    required={closing}
                    invalid={invalidRetest}
                    hint={tx(
                        manual
                            ? "Select a passing manual retest of the source execution."
                            : "Select a later passing execution of the same published case version.",
                    )}
                >
                    <DefectExecutionCombobox
                        id={`${id}-retest`}
                        root={root}
                        scope={{ defectId: defect.id }}
                        signal={signal}
                        required={closing}
                        disabled={busy}
                        allowEmpty={!closing && !existingRetest}
                        value={retestId}
                        onChange={(value) => {
                            setRetestId(value);
                            setInvalidRetest(false);
                        }}
                        onFocus={() => setInvalidRetest(false)}
                    />
                </Field>
            )}
            <div className="vq-actions vq-test-defect-form-actions">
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
