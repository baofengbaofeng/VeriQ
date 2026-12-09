import { TableActionCell, RowActions, TableActionHeader } from "../../../components/TableActions";
import { IconButton } from "../../../components/Button";
import { useQueryClient } from "@tanstack/react-query";
import "./quality-evidence.css";
import { SettingsPanel, SettingsTabList } from "../../../components/SettingsTabs";
import { useId, useState } from "react";
import { Button, Select, SelectItem } from "../../../components";
import { useCollectionPage } from "../../../components/collection-page";
import { ErrorState } from "../../../components/ErrorState";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../../components/table-view";
import { useAction } from "../../../components/ui";
import { tx, useAppLocale } from "../../../i18n/locale";
import { pageQueryString } from "../../../lib/page-query";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { request } from "../../../transport/api";
import { useRequestLifetime } from "../../../transport/request-lifetime";
import { EvidenceConnectionDialog } from "./EvidenceConnectionDialog";
import {
    connectionKindLabel,
    logConnectionKinds,
    repositoryRoleLabel,
    type EvidenceConnection,
    type EvidenceConnectionCheck,
    type EvidenceConnectionPage,
    type LogConnectionKind,
} from "./evidence-connections";

export function EvidenceConnections({
    workspaceId,
    archived,
    signal,
}: {
    workspaceId: string;
    archived: boolean;
    signal?: AbortSignal;
}) {
    useAppLocale();
    const prefix = useId();
    const [selected, setSelected] = useState<"logs" | "git">("logs");
    const lifetime = useRequestLifetime(signal);
    const path = `/workspaces/${encodeURIComponent(workspaceId)}/quality/evidence-connections`;
    const scope = `${path}/${lifetime?.generation ?? 0}/${archived}`;
    return (
        <div className="vq-workspace-secondary-layout">
            <SettingsTabList
                tabs={[
                    { id: "logs", label: tx("Log connections"), icon: "nav-document" },
                    { id: "git", label: tx("Git repositories"), icon: "nav-workflow" },
                ]}
                selected={selected}
                activate={setSelected}
                prefix={prefix}
                label={tx("Evidence sources")}
                variant="default"
            />
            {(["logs", "git"] as const).map((id) => (
                <SettingsPanel key={id} tab={id} prefix={prefix} selected={selected}>
                    <ConnectionList
                        key={scope}
                        active={selected === id}
                        path={path}
                        git={id === "git"}
                        archived={archived}
                        signal={lifetime?.signal}
                    />
                </SettingsPanel>
            ))}
        </div>
    );
}

function ConnectionList({
    path,
    git = false,
    active,
    archived,
    signal,
}: {
    path: string;
    git?: boolean;
    active: boolean;
    archived: boolean;
    signal?: AbortSignal;
}) {
    useAppLocale();
    const heading = useId();
    const client = useQueryClient();
    const action = useAction();
    const [kind, setKind] = useState<LogConnectionKind | "all">("all");
    const kindQuery = git ? "GIT" : kind === "all" ? undefined : kind;
    const group = !git && !kindQuery ? "LOG" : undefined;
    const key = ["evidence-connections", path, git ? "git" : "logs"] as const;
    const connections = useCollectionPage<EvidenceConnectionPage>({
        queryKey: [...key, kindQuery],
        enabled: !!signal && active,
        gcTime: 0,
        queryFn: ({ pageParam, signal: current }) =>
            request<EvidenceConnectionPage>(
                path + pageQueryString({ group, kind: kindQuery, ...pageParam }),
                "GET",
                undefined,
                signal ? AbortSignal.any([signal, current]) : current,
            ),
    });

    const label = tx(git ? "Git repositories" : "Log connections");
    const rows = signal && connections.isSuccess && connections.isFetchedAfterMount ? connections.data.items : [];
    const view = { ...connections.view, rows };
    const reload = () => void client.invalidateQueries({ queryKey: key });
    const editable = !!signal && !archived;
    const columns = 4 + Number(git) + Number(!archived);
    const check = (connection: EvidenceConnection, trigger: HTMLElement) => {
        if (!signal || archived || action.busy) return;
        void action.submit(
            async (complete) => {
                const result = await request<EvidenceConnectionCheck>(
                    `${path}/${encodeURIComponent(connection.id)}/check`,
                    "POST",
                    {},
                    signal,
                );
                complete(
                    result.commit
                        ? tx("Connection check passed at commit {{commit}}.", { commit: result.commit })
                        : tx("Connection check passed."),
                );
            },
            { signal, waitingFrom: trigger, dismissible: false },
        );
    };

    return (
        <section className="vq-evidence-connections" aria-labelledby={heading}>
            <div className="vq-evidence-list-heading">
                <h2 id={heading} tabIndex={-1}>
                    {label}
                </h2>
                {editable && (
                    <EvidenceConnectionDialog
                        path={path}
                        git={git}
                        signal={signal}
                        onSaved={reload}
                        fallbackId={heading}
                    />
                )}
            </div>
            <DataTable
                label={label}
                view={view}
                searchLabel={tx(git ? "Search Git repositories" : "Search log connections")}
                busy={connections.isFetching}
                beforeDownload={
                    <>
                        {!git && (
                            <Select
                                value={kind}
                                onValueChange={(value) =>
                                    setKind(logConnectionKinds.find((candidate) => candidate === value) ?? "all")
                                }
                                aria-label={tx("Filter log connection type")}
                                size="compact"
                                appearance="default-dropdown"
                            >
                                <SelectItem value="all">{tx("All log connection types")}</SelectItem>
                                {logConnectionKinds.map((value) => (
                                    <SelectItem key={value} value={value}>
                                        {tx(connectionKindLabel[value])}
                                    </SelectItem>
                                ))}
                            </Select>
                        )}
                        <Button
                            tone="secondary"
                            onClick={() => {
                                setKind("all");
                                view.setSearch("");
                            }}
                        >
                            {tx("Table show all")}
                        </Button>
                    </>
                }
            >
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the table can scroll horizontally. */}
                <TableViewport as="section" aria-label={tx("Evidence connection table")} tabIndex={0}>
                    <Table aria-label={label}>
                        <thead>
                            <tr>
                                <th scope="col">{tx("Connection name")}</th>
                                <th scope="col">{tx(git ? "Repository role" : "Connection type")}</th>
                                {git && <th scope="col">{tx("Branch")}</th>}
                                <th scope="col">{tx("Status")}</th>
                                <th scope="col">{tx("Credential")}</th>
                                {!archived && <TableActionHeader scope="col" />}
                            </tr>
                        </thead>
                        <TableBody columns={columns} loading={!signal || (connections.isFetching && !rows.length)}>
                            {!rows.length && (
                                <tr>
                                    <TableStateCell colSpan={columns}>
                                        {connections.error ? (
                                            <ErrorState
                                                error={connections.error}
                                                retry={() => void connections.refetch()}
                                            />
                                        ) : (
                                            tx(
                                                connections.params.q || kindQuery !== (git ? "GIT" : undefined)
                                                    ? "No matching evidence connections."
                                                    : "No evidence connections.",
                                            )
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                            {rows.map((row) => (
                                <tr key={row.id}>
                                    <td>{row.name}</td>
                                    <td>{connectionCategory(row)}</td>
                                    {git && <td>{row.kind === "GIT" ? row.settings.branch : null}</td>}
                                    <td>{tx(row.enabled ? "Enabled" : "Disabled")}</td>
                                    <td>
                                        {tx(row.credentialConfigured ? "Credential configured" : "No saved credential")}
                                    </td>
                                    {!archived && (
                                        <TableActionCell>
                                            {signal && (
                                                <RowActions>
                                                    <EvidenceConnectionDialog
                                                        path={path}
                                                        connection={row}
                                                        git={git}
                                                        signal={signal}
                                                        onSaved={reload}
                                                        fallbackId={heading}
                                                    />
                                                    <IconButton
                                                        tone="secondary"
                                                        aria-label={tx("Check connection {{name}}", { name: row.name })}
                                                        title={tx("Check connection")}
                                                        disabled={action.busy}
                                                        onClick={(event) => check(row, event.currentTarget)}
                                                    >
                                                        <svg aria-hidden="true" width="16" height="16">
                                                            <use href={`${icons}#check`} />
                                                        </svg>
                                                    </IconButton>
                                                </RowActions>
                                            )}
                                        </TableActionCell>
                                    )}
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </section>
    );
}

function connectionCategory(row: EvidenceConnection) {
    if (row.kind !== "GIT") return tx(connectionKindLabel[row.kind]);
    return tx(repositoryRoleLabel[row.settings.role]);
}
