import { useLocalSort } from "../../components/table-sort";
import type { PlatformComponents } from "@veriq/contracts";
import { UuidText } from "@veriq/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Button, Select, SelectItem } from "../../components";
import { IconButton } from "../../components/Button";
import { FormDialog } from "../../components/FormDialog";
import { SourceEditor } from "../../components/SourceEditor";
import { StatusTag, type StatusTone } from "../../components/StatusTag";
import { RowActions, TableActionCell, TableActionHeader } from "../../components/TableActions";
import icons from "../../styles/admin-icons.svg?no-inline";
import { ErrorState } from "../../components/ErrorState";
import { DataTable, Table, TableStateCell, TableViewport } from "../../components/table-view";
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

function planId(plan: Plan) {
    return JSON.stringify([plan.attemptId, plan.connectionId, plan.connectionRevision, plan.object]);
}

const outcomes = {
    SUPPORTED: "Expected value confirmed",
    INCONSISTENT: "Expected value differs",
    UNVERIFIABLE: "Insufficient database evidence",
    OBSERVATION: "Database observation",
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
    const client = useQueryClient();
    const action = useAction();
    const [choice, setChoice] = useState("");
    const [rule, setRule] = useState("");
    const replay = useRef<{ selection: string; requestId: string }>();
    const [snapshotId, setSnapshotId] = useState<string | null>(null);
    const hintId = useId();
    const timestamp = useTableTimestamp();
    const path =
        `/workspaces/${encodeURIComponent(access.workspaceId)}` +
        `/runs/${encodeURIComponent(runId)}/database-evidence`;
    const evidence = useQuery({
        queryKey: ["workspace", path, attemptId ?? ""],
        gcTime: 0,
        enabled: !!scope,
        queryFn: ({ signal: current }) =>
            request<Schemas["DatabaseEvidencePage"]>(
                path + "?includeObservedAt=true" + (attemptId ? `&attemptId=${encodeURIComponent(attemptId)}` : ""),
                "GET",
                undefined,
                scope ? AbortSignal.any([scope, current]) : current,
            ),
    });
    const local = useLocalSort("databaseEvidence", evidence.data?.items ?? [], {
        createdAt: (item) => Date.parse(item.observedAt ?? item.createdAt),
        outcome: (item) => item.outcome,
    });
    if (evidence.error) return <ErrorState error={evidence.error} retry={() => void evidence.refetch()} />;
    if (!scope || !evidence.isSuccess || !evidence.isFetchedAfterMount) return null;
    const { plans, items } = evidence.data;
    const snapshot = items.find((item) => item.snapshotId === snapshotId);
    const selected = plans.find((plan) => planId(plan) === choice);
    const valid =
        selected &&
        (rule === "observe"
            ? selected.allowExploration
            : selected.rules.includes(rule.slice(5)) && rule.startsWith("rule:"));
    if (attemptId && !items.length && !(access.canVerify && plans.length)) return null;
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
                await client.invalidateQueries({ queryKey: ["workspace", path] });
                complete(tx(outcomes[saved.outcome]));
            },
            { signal: scope, waitingFrom: trigger, dismissible: false },
        );
    }
    const controls = access.canVerify && plans.length > 0 && (
        <>
            <span className="vq-visually-hidden" id={`${hintId}-target`}>
                {tx("Choose an attempt, connection and approved object.")}
            </span>
            <Select
                aria-label={tx("Verification target")}
                aria-describedby={`${hintId}-target`}
                value={choice}
                placeholder={tx("Verification target")}
                appearance="default-dropdown"
                escapeClosesSelectOnly
                onValueChange={(value) => {
                    setChoice(value);
                    setRule("");
                }}
            >
                {plans.map((plan) => (
                    <SelectItem key={planId(plan)} value={planId(plan)}>
                        {plan.object} · <UuidText>{plan.connectionId}</UuidText> · <UuidText>{plan.attemptId}</UuidText>
                    </SelectItem>
                ))}
            </Select>
            <span className="vq-visually-hidden" id={`${hintId}-rule`}>
                {tx("Choose a named check or an approved observation.")}
            </span>
            <Select
                aria-label={tx("Verification rule")}
                aria-describedby={`${hintId}-rule`}
                value={rule}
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
                {selected?.allowExploration && <SelectItem value="observe">{tx("Database observation")}</SelectItem>}
            </Select>
            <Button disabled={!valid || action.busy} onClick={(event) => verify(event.currentTarget)}>
                {tx("Verify database state")}
            </Button>
        </>
    );
    return (
        <section aria-label={title} className="report-database-evidence">
            <DataTable label={title} actions={controls}>
                <TableViewport>
                    <Table aria-label={title} appearance="standard">
                        <thead>
                            <tr>
                                {local.header("createdAt", tx("Evidence time"))}
                                <th>{tx("Attempt ID")}</th>
                                <th>{tx("Connection ID")}</th>
                                <th>{tx("Evidence object")}</th>
                                <th>{tx("Verification rule")}</th>
                                {local.header("outcome", tx("Database result"))}
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <tbody>
                            {!items.length && (
                                <tr>
                                    <TableStateCell colSpan={7}>{tx("No database evidence recorded.")}</TableStateCell>
                                </tr>
                            )}
                            {local.ordered.map((item) => (
                                <tr key={item.snapshotId}>
                                    <td className="vq-table-timestamp">
                                        <time dateTime={item.observedAt ?? item.createdAt}>
                                            {timestamp(item.observedAt ?? item.createdAt)}
                                        </time>
                                        {!item.observedAt && <> · {tx("Request time")}</>}
                                    </td>
                                    <td>
                                        <UuidText>{item.attemptId}</UuidText>
                                    </td>
                                    <td>
                                        <UuidText>{item.connectionId}</UuidText> · v{item.connectionRevision}
                                    </td>
                                    <td>{item.object}</td>
                                    <td>{item.rule ?? "—"}</td>
                                    <td>
                                        <StatusTag tone={outcomeTones[item.outcome]}>
                                            {tx(outcomes[item.outcome])}
                                        </StatusTag>
                                    </td>
                                    <TableActionCell>
                                        <RowActions>
                                            <IconButton
                                                aria-label={tx("View")}
                                                tooltip={tx("View")}
                                                onClick={() => setSnapshotId(item.snapshotId)}
                                            >
                                                <svg width="16" height="16" aria-hidden="true">
                                                    <use href={`${icons}#view`} />
                                                </svg>
                                            </IconButton>
                                        </RowActions>
                                    </TableActionCell>
                                </tr>
                            ))}
                        </tbody>
                    </Table>
                </TableViewport>
            </DataTable>
            <FormDialog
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
                    <div className="report-database-snapshot">
                        {snapshot.truncated && <p>{tx("The recorded result was truncated.")}</p>}
                        {snapshot.rows.length ? (
                            <SourceEditor
                                label="Evidence rows"
                                language="json"
                                value={JSON.stringify(snapshot.rows, null, 2)}
                                readOnly
                                automaticTabNavigation
                            />
                        ) : (
                            <p>{tx("No matching evidence rows.")}</p>
                        )}
                    </div>
                )}
            </FormDialog>
        </section>
    );
}
