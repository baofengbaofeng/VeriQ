import { useCollectionPage } from "../../components/collection-page";
import { pageQueryString } from "../../lib/page-query";
import type { PlatformComponents } from "@veriq/contracts";
import { DialogActions, Tooltip, UuidText } from "@veriq/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Button, Field, Select, SelectItem } from "../../components";
import { IconButton } from "../../components/Button";
import { FormDialog } from "../../components/FormDialog";
import { SourceEditor } from "../../components/SourceEditor";
import { StatusTag, type StatusTone } from "../../components/StatusTag";
import { RowActions, TableActionCell, TableActionHeader } from "../../components/TableActions";
import icons from "../../styles/admin-icons.svg?no-inline";
import { ErrorState } from "../../components/ErrorState";
import { TableFilters } from "../../components/TableFilters";
import { DataTable, Table, TableBody, TableStateCell, TableViewport } from "../../components/table-view";
import { useAction } from "../../components/ui";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { tx } from "../../i18n/locale";
import { ApiError, request } from "../../transport/api";
import type { Workspace } from "../workspaces/adapters";
import { hasWorkspacePermission } from "../workspaces/workspace-access";
import { useRequestLifetime } from "../../transport/request-lifetime";

type Schemas = PlatformComponents["schemas"];
type Plan = Schemas["DatabaseEvidencePlan"];
export type ReportDatabaseAccess = { workspaceId: string; canVerify: boolean };

export function reportDatabaseAccess(workspace?: Workspace | null): ReportDatabaseAccess | undefined {
    if (
        !workspace ||
        !hasWorkspacePermission(workspace, "view") ||
        !hasWorkspacePermission(workspace, "view_database_evidence")
    )
        return undefined;
    return {
        workspaceId: workspace.id,
        canVerify: !workspace.archived && hasWorkspacePermission(workspace, "query_database_evidence"),
    };
}

function planLabel(plan: Plan) {
    return [plan.connectionName, plan.attemptId, plan.object].filter(Boolean).join(" ");
}

function planId(plan: Plan) {
    return JSON.stringify([plan.attemptId, plan.connectionId, plan.connectionRevision, plan.object]);
}

const outcomes = {
    SUPPORTED: "Expected value confirmed",
    INCONSISTENT: "Expected value differs",
    UNVERIFIABLE: "Insufficient database evidence",
    OBSERVATION: "Database observation",
} as const;

const compactOutcomes = {
    SUPPORTED: "Evidence confirmed",
    INCONSISTENT: "Evidence mismatch",
    UNVERIFIABLE: "Evidence insufficient",
    OBSERVATION: "Evidence observed",
} as const;

const outcomeTones = {
    SUPPORTED: "success",
    INCONSISTENT: "danger",
    UNVERIFIABLE: "warning",
    OBSERVATION: "neutral",
} satisfies Record<keyof typeof outcomes, StatusTone>;

export function ReportDatabaseEvidence({
    access,
    runId,
    attemptId,
    signal,
}: {
    access: ReportDatabaseAccess;
    runId: string;
    attemptId?: string;
    signal?: AbortSignal;
}) {
    const title = tx("Database evidence");
    const scope = useRequestLifetime(signal)?.signal;
    const section = useRef<HTMLElement>(null);
    const client = useQueryClient();
    const action = useAction();
    const [objects, setObjects] = useState<string[]>([]);
    const [results, setResults] = useState<string[]>([]);
    const [retriedAttempt, setRetriedAttempt] = useState<string>();
    const [verificationOpen, setVerificationOpen] = useState(false);
    const [choice, setChoice] = useState("");
    const [rule, setRule] = useState("");
    const replay = useRef<{ selection: string; requestId: string }>();
    const [snapshotId, setSnapshotId] = useState<string | null>(null);
    const hintId = useId();
    const timestamp = useTableTimestamp();
    const path =
        `/workspaces/${encodeURIComponent(access.workspaceId)}` +
        `/runs/${encodeURIComponent(runId)}/database-evidence`;
    const evidence = useCollectionPage<Schemas["DatabaseEvidencePage"]>({
        sorting: {
            table: "databaseEvidence",
            fields: { createdAt: tx("Evidence time"), outcome: tx("Verification result") },
        },
        queryKey: ["workspace", path, attemptId ?? "", objects, results],
        // Keep the filter menu mounted between selections, without showing stale snapshots.
        placeholderData: (previous, query) =>
            previous && query?.queryKey[1] === path && query.queryKey[2] === (attemptId ?? "")
                ? { ...previous, items: [] }
                : undefined,
        gcTime: 0,
        enabled: !!scope,
        queryFn: ({ pageParam, signal: current }) =>
            request<Schemas["DatabaseEvidencePage"]>(
                path +
                    pageQueryString({
                        ...pageParam,
                        includeObservedAt: true,
                        includeLabels: true,
                        attemptId,
                        objects: objects.join(","),
                        outcomes: results.join(","),
                    }),
                "GET",
                undefined,
                scope ? AbortSignal.any([scope, current]) : current,
            ),
    });
    if (!scope) return null;
    // Keep the toolbar mounted during a read without exposing cached rows or plans after a failed refresh.
    const data =
        evidence.isSuccess && (evidence.isFetchedAfterMount || evidence.isPlaceholderData) ? evidence.data : undefined;
    const plans = data?.plans ?? [];
    const items = data?.items ?? [];
    const objectOptions = data?.objectOptions ?? [];
    const snapshot = items.find((item) => item.snapshotId === snapshotId);
    const selected = plans.find((plan) => planId(plan) === choice);
    const valid =
        selected &&
        (rule === "observe"
            ? selected.allowExploration
            : selected.rules.includes(rule.slice(5)) && rule.startsWith("rule:"));
    if (
        attemptId &&
        attemptId !== retriedAttempt &&
        data &&
        !evidence.isPlaceholderData &&
        !data.total &&
        !objects.length &&
        !results.length &&
        !(access.canVerify && plans.length)
    )
        return null;
    function retryRead() {
        // Keep this attempt's empty result visible so the focused filter survives the retry.
        if (attemptId) setRetriedAttempt(attemptId);
        section.current?.querySelector<HTMLButtonElement>(".vq-table-filter-button")?.focus();
        void evidence.refetch();
    }
    function closeVerification() {
        setVerificationOpen(false);
        setChoice("");
        setRule("");
    }
    function verify(trigger: HTMLElement) {
        if (!scope || scope.aborted || !access.canVerify || !selected || !valid || action.busy) return;
        const selection = JSON.stringify([path, choice, rule]);
        if (replay.current?.selection !== selection) replay.current = { selection, requestId: crypto.randomUUID() };
        const body: Schemas["DatabaseEvidenceVerifyV2"] = {
            attemptId: selected.attemptId,
            connectionId: selected.connectionId,
            connectionRevision: selected.connectionRevision,
            object: selected.object,
            requestId: replay.current.requestId,
            ...(rule === "observe" ? {} : { rule: rule.slice(5) }),
        };
        void action.submit(
            async (complete) => {
                let saved: Schemas["DatabaseEvidenceSnapshot"];
                try {
                    saved = await request<Schemas["DatabaseEvidenceSnapshot"]>(
                        `${path}/verify-v2`,
                        "POST",
                        body,
                        scope,
                    );
                } catch (error) {
                    if (error instanceof ApiError && error.code === "DATABASE_REQUEST_CONFLICT" && !scope.aborted) {
                        setChoice("");
                        setRule("");
                        replay.current = undefined;
                        await client.invalidateQueries({ queryKey: ["workspace", path] });
                    }
                    throw error;
                }
                replay.current = undefined;
                evidence.view.setPage(1);
                await client.invalidateQueries({ queryKey: ["workspace", path] });
                complete(tx(outcomes[saved.outcome]), closeVerification);
            },
            { signal: scope, waitingFrom: trigger, dismissible: false },
        );
    }
    const filters = (
        <TableFilters
            filters={[
                {
                    label: tx("Evidence object"),
                    multiple: true,
                    choices: objectOptions.map((name) => [name, name] as const),
                    value: objects,
                    onChange: setObjects,
                },
                {
                    label: tx("Verification result"),
                    multiple: true,
                    choices: Object.entries(outcomes).map(([code, label]) => [code, tx(label)] as const),
                    value: results,
                    onChange: setResults,
                },
            ]}
            onReset={() => {
                setObjects([]);
                setResults([]);
            }}
        />
    );
    const canVerify = access.canVerify && plans.length > 0;
    const verifyAction = canVerify && (
        <Button onClick={() => setVerificationOpen(true)}>{tx("Verify database state")}</Button>
    );
    return (
        <section ref={section} aria-label={title} className="report-database-evidence">
            {attemptId && canVerify && (
                <div className="report-database-heading">
                    <strong>{title}</strong>
                    {verifyAction}
                </div>
            )}
            <DataTable
                label={title}
                view={{
                    ...evidence.view,
                    rows: items,
                    filteredCount: data?.total ?? 0,
                    pageCount: data?.totalPages || 1,
                }}
                compactControls={!!attemptId}
                beforeDownload={filters}
                busy={evidence.isFetching}
                actions={!attemptId && verifyAction}
            >
                <TableViewport>
                    <Table aria-label={title} appearance="standard">
                        <thead>
                            <tr>
                                <th scope="col" className="vq-table-compact">
                                    {tx("Evidence time")}
                                </th>
                                <th scope="col" className="report-database-result vq-table-center vq-table-compact">
                                    {tx("Verification result")}
                                </th>
                                <th scope="col" className="vq-table-compact">
                                    {tx("Attempt ID")}
                                </th>
                                <th>{tx("Connection name")}</th>
                                <th>{tx("Evidence object")}</th>
                                <th>{tx("Verification rule")}</th>
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={7} loading={evidence.isFetching && !items.length}>
                            {!items.length && (
                                <tr>
                                    <TableStateCell colSpan={7}>
                                        {evidence.error ? (
                                            <ErrorState error={evidence.error} retry={retryRead} />
                                        ) : (
                                            tx("No database evidence recorded.")
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                            {items.map((item) => (
                                <tr key={item.snapshotId}>
                                    <td className="vq-table-timestamp">
                                        <time dateTime={item.observedAt ?? item.createdAt}>
                                            {timestamp(item.observedAt ?? item.createdAt)}
                                        </time>
                                        {!item.observedAt && <> · {tx("Request time")}</>}
                                    </td>
                                    <td>
                                        <StatusTag tone={outcomeTones[item.outcome]}>
                                            {tx((attemptId ? compactOutcomes : outcomes)[item.outcome])}
                                        </StatusTag>
                                    </td>
                                    <td>
                                        <UuidText>{item.attemptId}</UuidText>
                                    </td>
                                    <td>
                                        <Tooltip
                                            focusable
                                            content={`${item.connectionId} · v${item.connectionRevision}`}
                                            disableHoverableContent
                                        >
                                            <span>{item.connectionName}</span>
                                        </Tooltip>
                                    </td>
                                    <td>{item.object}</td>
                                    <td>{item.rule}</td>
                                    <TableActionCell>
                                        <RowActions>
                                            <Tooltip
                                                content={
                                                    <span className="report-evidence-action-tooltip">{tx("View")}</span>
                                                }
                                                disableHoverableContent
                                            >
                                                <IconButton
                                                    aria-label={tx("View")}
                                                    onClick={() => setSnapshotId(item.snapshotId)}
                                                >
                                                    <svg width="16" height="16" aria-hidden="true">
                                                        <use href={`${icons}#view`} />
                                                    </svg>
                                                </IconButton>
                                            </Tooltip>
                                        </RowActions>
                                    </TableActionCell>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            <FormDialog
                open={canVerify && verificationOpen}
                onOpenChange={(open) => !open && closeVerification()}
                title={tx("Verify database state")}
                description={tx("Select a target and a rule to record a new evidence snapshot.")}
                size="large"
                busy={action.busy}
            >
                <form
                    className="report-database-verification"
                    onSubmit={(event) => {
                        event.preventDefault();
                        verify((event.nativeEvent as SubmitEvent).submitter ?? event.currentTarget);
                    }}
                >
                    <Field
                        required
                        label={tx("Verification target")}
                        htmlFor={`${hintId}-target`}
                        hint={tx("Each target lists the connection name, attempt ID and table name.")}
                    >
                        <Select
                            aria-label={tx("Verification target")}
                            id={`${hintId}-target`}
                            columnHeaders={[tx("Connection name"), tx("Attempt ID"), tx("Object")]}
                            selectedColumns={
                                selected && [selected.connectionName ?? "", selected.object, selected.attemptId]
                            }
                            required
                            value={selected ? choice : ""}
                            placeholder={tx("Verification target")}
                            appearance="default-dropdown"
                            escapeClosesSelectOnly
                            onValueChange={(value) => {
                                setChoice(value);
                                setRule("");
                            }}
                        >
                            {plans.map((plan) => (
                                <SelectItem key={planId(plan)} value={planId(plan)} tooltip={planLabel(plan)}>
                                    <span data-option-fields="">
                                        <span>{plan.connectionName}</span>
                                        <span>
                                            <UuidText withTooltip={false}>{plan.attemptId}</UuidText>
                                        </span>
                                        <span>{plan.object}</span>
                                    </span>
                                </SelectItem>
                            ))}
                        </Select>
                    </Field>
                    <Field
                        required
                        label={tx("Verification rule")}
                        htmlFor={`${hintId}-rule`}
                        hint={tx("Choose a named check or an approved observation.")}
                    >
                        <Select
                            aria-label={tx("Verification rule")}
                            id={`${hintId}-rule`}
                            required
                            value={valid ? rule : ""}
                            placeholder={tx("Verification rule")}
                            appearance="default-dropdown"
                            escapeClosesSelectOnly
                            disabled={!selected}
                            onValueChange={setRule}
                        >
                            {selected?.rules.map((name) => (
                                <SelectItem value={`rule:${name}`} key={name}>
                                    {name}
                                </SelectItem>
                            ))}
                            {selected?.allowExploration && (
                                <SelectItem value="observe">{tx("Database observation")}</SelectItem>
                            )}
                        </Select>
                    </Field>
                    <DialogActions>
                        <Button tone="secondary" disabled={action.busy} onClick={closeVerification}>
                            {tx("Cancel")}
                        </Button>
                        <Button type="submit" disabled={!valid || action.busy}>
                            {tx("Execute")}
                        </Button>
                    </DialogActions>
                </form>
            </FormDialog>
            <FormDialog
                className="report-evidence-preview report-evidence-document-preview"
                open={!!snapshot}
                onOpenChange={(open) => {
                    if (!open) setSnapshotId(null);
                }}
                title={tx("Database evidence details")}
                description={
                    snapshot && (
                        <>
                            {tx("Snapshot ID")}{" "}
                            <code className="report-database-snapshot-id">{snapshot.snapshotId}</code>
                        </>
                    )
                }
                size="wide"
            >
                {snapshot && (
                    <div className="report-preview-body">
                        {snapshot.truncated && <p>{tx("The recorded result was truncated.")}</p>}
                        {snapshot.rows.length ? (
                            <SourceEditor
                                label={tx("Evidence rows")}
                                language="json"
                                value={JSON.stringify(snapshot.rows, null, 2)}
                                readOnly
                                automaticTabNavigation
                            />
                        ) : (
                            <p className="report-preview-unsupported">{tx("No matching evidence rows.")}</p>
                        )}
                    </div>
                )}
            </FormDialog>
        </section>
    );
}
