import { TableActionCell, RowActions, TableActionHeader } from "../../../components/TableActions";
import { StatusTag } from "../../../components/StatusTag";
import { Tooltip } from "../../../components/Tooltip";
import { IconButton } from "../../../components/Button";
import { ActionDialog } from "../../../components/ActionDialog";
import { Checkbox, UuidText } from "@veriq/ui";
import { type QueryState, useQuery, useQueryClient } from "@tanstack/react-query";
import "./quality-evidence.css";
import { SettingsPanel, SettingsTabHeader, SettingsTabList } from "../../../components/SettingsTabs";
import { useId, useRef, useState } from "react";
import { TableFilters, TableResetButton } from "../../../components/TableFilters";
import { Button } from "../../../components";
import { useCollectionPage } from "../../../components/collection-page";
import { ErrorState } from "../../../components/ErrorState";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../../components/table-view";
import { useAction } from "../../../components/ui";
import { tx, useAppLocale } from "../../../i18n/locale";
import { pageQueryString } from "../../../lib/page-query";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { ApiError, request, usesHostTransport } from "../../../transport/api";
import { qualityEvidenceMessages } from "./messages";
import { useRequestLifetime } from "../../../transport/request-lifetime";
import { CloudResourceAdapter } from "../../resources/adapters";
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

type Section = "logs" | "git" | "database";

const evidenceConnectionListKey = (path: string, section: Section) => ["evidence-connections", path, section] as const;

export function EvidenceConnections({
    workspaceId,
    archived,
    exportAllowed,
    signal,
}: {
    workspaceId: string;
    archived: boolean;
    exportAllowed: boolean;
    signal?: AbortSignal;
}) {
    useAppLocale();
    const prefix = useId();
    const client = useQueryClient();
    const [selected, setSelected] = useState<Section>("logs");
    const lifetime = useRequestLifetime(signal);
    const path = `/workspaces/${encodeURIComponent(workspaceId)}/quality/evidence-connections`;
    const scope = `${path}/${lifetime?.generation ?? 0}/${archived}`;
    return (
        <div className="vq-workspace-secondary-layout">
            {usesHostTransport() ? (
                <p className="vq-field-hint">{tx("Manage test data sensitivity in the Web console")}</p>
            ) : (
                lifetime?.signal && (
                    <EvidencePolicy
                        key={scope}
                        path={`/workspaces/${encodeURIComponent(workspaceId)}/quality/evidence-policy`}
                        signal={lifetime.signal}
                        archived={archived}
                    />
                )
            )}
            <SettingsTabHeader
                actions={
                    lifetime?.signal &&
                    !archived && (
                        <EvidenceConnectionDialog
                            key={`${scope}/${selected}`}
                            path={path}
                            section={selected}
                            workspaceId={workspaceId}
                            signal={lifetime.signal}
                            onSaved={() =>
                                void client.invalidateQueries({ queryKey: evidenceConnectionListKey(path, selected) })
                            }
                            fallbackId={`${prefix}-${selected}-connections`}
                        />
                    )
                }
            >
                <SettingsTabList
                    tabs={[
                        { id: "logs", label: tx("Log connections"), icon: "nav-document" },
                        { id: "git", label: tx("Git repositories"), icon: "nav-workflow" },
                        { id: "database", label: tx("Database connections"), icon: "nav-database" },
                    ]}
                    selected={selected}
                    activate={setSelected}
                    prefix={prefix}
                    label={tx("Evidence sources")}
                    variant="default"
                />
            </SettingsTabHeader>
            {(["logs", "git", "database"] as const).map((id) => (
                <SettingsPanel key={id} tab={id} prefix={prefix} selected={selected}>
                    <ConnectionList
                        key={scope}
                        sectionId={`${prefix}-${id}-connections`}
                        active={selected === id}
                        path={path}
                        section={id}
                        workspaceId={workspaceId}
                        archived={archived}
                        exportAllowed={exportAllowed}
                        signal={lifetime?.signal}
                    />
                </SettingsPanel>
            ))}
        </div>
    );
}

type Policy = { sensitive: boolean; revision: number };

function EvidencePolicy({ path, signal, archived }: { path: string; signal: AbortSignal; archived: boolean }) {
    const heading = useId();
    const policyHeading = useRef<HTMLHeadingElement>(null);
    const description = useId();
    const client = useQueryClient();
    const action = useAction();
    const [confirmation, setConfirmation] = useState<Policy>();
    const trigger = useRef<HTMLInputElement>(null);
    const queryKey = ["execution-evidence", path];
    const policy = useQuery({
        queryKey,
        gcTime: 0,
        queryFn: ({ signal: querySignal }) =>
            request<Policy>(path, "GET", undefined, AbortSignal.any([signal, querySignal])),
    });
    const current = policy.isSuccess && policy.isFetchedAfterMount ? policy.data : undefined;
    const save = (next: Policy) => {
        setConfirmation(undefined);
        if (signal.aborted || archived || action.busy || !current || next.revision !== current.revision) return;
        void action.submit(
            async (complete) => {
                try {
                    await client.cancelQueries({ queryKey });
                    signal.throwIfAborted();
                    const updated = await request<Policy>(path, "PUT", next, signal);
                    if (signal.aborted) return;
                    await client.cancelQueries({ queryKey });
                    if (signal.aborted) return;
                    client.setQueryData<Policy>(queryKey, (previous) =>
                        previous && previous.revision > updated.revision ? previous : updated,
                    );
                    complete(tx("Test evidence policy saved"));
                } catch (error) {
                    if (!signal.aborted) await policy.refetch();
                    throw error;
                }
            },
            { signal, waitingFrom: trigger.current, dismissible: false },
        );
    };
    return (
        <section className="vq-test-evidence-policy" aria-labelledby={heading}>
            <h3 id={heading} ref={policyHeading} tabIndex={-1}>
                {tx("Test data sensitivity")}
            </h3>
            <div id={description}>
                <p>{tx("Test evidence raw warning")}</p>
                <p>{tx("Test evidence sensitive guidance")}</p>
                <p>{tx("Test evidence policy scope")}</p>
            </div>
            {policy.isError ? (
                <ErrorState
                    error={policy.error}
                    retry={() => {
                        policyHeading.current?.focus();
                        void policy.refetch();
                    }}
                />
            ) : current ? (
                <div className="vq-evidence-policy-actions">
                    <label className="check">
                        <Checkbox
                            ref={trigger}
                            checked={current.sensitive}
                            aria-describedby={description}
                            disabled={archived || action.busy}
                            onChange={(event) => {
                                const next = { revision: current.revision, sensitive: event.target.checked };
                                if (next.sensitive) save(next);
                                else setConfirmation(next);
                            }}
                        />
                        {tx("Test data contains sensitive information")}
                    </label>
                    {confirmation && (
                        <ActionDialog
                            open={confirmation.revision === current.revision}
                            onOpenChange={(open) => {
                                if (!open) setConfirmation(undefined);
                            }}
                            title={tx("Disable sensitive data protection?")}
                            description={tx("Confirm raw test evidence")}
                            action={
                                <Button
                                    tone="danger"
                                    disabled={archived || action.busy}
                                    onClick={() => save(confirmation)}
                                >
                                    {tx("Disable protection")}
                                </Button>
                            }
                        />
                    )}
                </div>
            ) : (
                <p role="status">{tx("Loading")}</p>
            )}
        </section>
    );
}

// The upstream response may contain a URL, credentials or log content. Only
// translate known check errors and public connection metadata.
function checkFailure(connection: EvidenceConnection, error: unknown) {
    if (!(error instanceof ApiError)) return tx("Check NETWORK");
    const code = error.code;
    const specific = "Check " + code;
    if (Object.hasOwn(qualityEvidenceMessages, specific)) return tx(specific);
    if (code === "EVIDENCE_TARGET_NOT_APPROVED" && connection.kind !== "DATABASE") {
        return tx("Check TARGET");
    }
    if (error.status === 401) return tx("Check SESSION");
    if (error.status === 403) return tx("Check PERMISSION");
    if (error.status === 404) return tx("Check MISSING");
    if (error.status === 409) return tx("Check CHANGED");
    if (error.status === 422) return tx("Check SETTINGS");
    if (error.status === 429 || error.status === 503) return tx("Check BUSY");
    if (error.status === 504) return tx("Check EVIDENCE_CHECK_TIMEOUT");
    if (["EVIDENCE_SOURCE_UNAVAILABLE", "DATABASE_EVIDENCE_UNAVAILABLE", "SOURCE_UNAVAILABLE"].includes(code))
        return tx("Check source " + connection.kind);
    return tx("Check UNKNOWN");
}

function ConnectionList({
    sectionId,
    path,
    section,
    workspaceId,
    active,
    archived,
    exportAllowed,
    signal,
}: {
    sectionId: string;
    path: string;
    section: Section;
    workspaceId: string;
    active: boolean;
    archived: boolean;
    exportAllowed: boolean;
    signal?: AbortSignal;
}) {
    useAppLocale();
    const client = useQueryClient();
    const action = useAction();
    const [kind, setKind] = useState<LogConnectionKind | "all">("all");
    const git = section === "git";
    const database = section === "database";
    const fixedKind = git ? "GIT" : database ? "DATABASE" : undefined;
    const kindQuery = fixedKind ?? (kind === "all" ? undefined : kind);
    const group = !git && !kindQuery ? "LOG" : undefined;
    const key = evidenceConnectionListKey(path, section);
    const connections = useCollectionPage<EvidenceConnectionPage>({
        sorting: {
            table: `connections.${section}`,
            fields: {
                ...(section === "logs" && { kind: tx("Connection type") }),
                enabled: tx("Status"),
                createdAt: tx("Created"),
            },
        },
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

    const label = tx(git ? "Git repositories" : database ? "Database connections" : "Log connections");
    const rows = signal && connections.isSuccess && connections.isFetchedAfterMount ? connections.data.items : [];
    const view = { ...connections.view, rows };
    const reset = () => {
        setKind("all");
        view.setSearch("");
        view.setPage(1);
    };
    const reload = () => void client.invalidateQueries({ queryKey: key });
    const columns = 5 + Number(git) + (database ? 2 : 0) + Number(!archived);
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
            {
                signal,
                waitingFrom: trigger,
                dismissible: false,
                failureMessage: (error) => checkFailure(connection, error),
            },
        );
    };

    return (
        <section id={sectionId} className="vq-evidence-connections" aria-label={label} tabIndex={-1}>
            <DataTable
                label={label}
                view={view}
                searchLabel={tx(
                    git
                        ? "Search Git repositories"
                        : database
                          ? "Search database connections"
                          : "Search log connections",
                )}
                busy={connections.isFetching}
                exportAllowed={exportAllowed && active && !!signal && !signal.aborted}
                exportColumns={[
                    { label: tx("Connection name"), value: (row) => row.name },
                    { label: tx(git ? "Repository role" : "Connection type"), value: connectionCategory },
                    {
                        label: tx(git ? "Repository URL" : database ? "Database endpoint" : "Log details"),
                        value: (row) => connectionAddresses(row).join("\n"),
                    },
                    ...(git
                        ? [
                              {
                                  label: tx("Branch"),
                                  value: (row: EvidenceConnection) => (row.kind === "GIT" ? row.settings.branch : ""),
                              },
                          ]
                        : []),
                    ...(database
                        ? [
                              {
                                  label: tx("环境 / Environment"),
                                  value: (row: EvidenceConnection) => {
                                      if (row.kind !== "DATABASE") return "";
                                      const id = row.settings.environmentId;
                                      const lookup = environmentNameKey(workspaceId, id);
                                      return environmentLabel(id, client.getQueryState<string>(lookup));
                                  },
                              },
                              {
                                  label: tx("Evidence object count"),
                                  value: (row: EvidenceConnection) =>
                                      row.kind === "DATABASE" ? row.settings.objects.length : undefined,
                              },
                          ]
                        : []),
                    { label: tx("Status"), value: (row) => tx(row.enabled ? "Enabled" : "Disabled") },
                    {
                        label: tx("Credential"),
                        value: (row) => tx(row.credentialConfigured ? "Credential configured" : "No saved credential"),
                    },
                ]}
                beforeDownload={
                    section === "logs" ? (
                        <TableFilters
                            filters={[
                                {
                                    label: tx("Connection type"),
                                    value: kind === "all" ? "" : kind,
                                    choices: [
                                        ["", tx("All log connection types")],
                                        ...logConnectionKinds.map(
                                            (value) => [value, tx(connectionKindLabel[value])] as const,
                                        ),
                                    ],
                                    onChange: (value) =>
                                        setKind(logConnectionKinds.find((candidate) => candidate === value) ?? "all"),
                                },
                            ]}
                            onReset={reset}
                        />
                    ) : (
                        <TableResetButton onReset={reset} />
                    )
                }
            >
                <TableViewport as="section" aria-label={tx("Evidence connection table")} tabIndex={0}>
                    <Table
                        aria-label={label}
                        className={database ? "vq-directory-table vq-database-connections" : undefined}
                    >
                        <thead>
                            <tr>
                                <th scope="col">{tx("Connection name")}</th>
                                <th scope="col">{tx(git ? "Repository role" : "Connection type")}</th>
                                <th scope="col">
                                    {tx(git ? "Repository URL" : database ? "Database endpoint" : "Log details")}
                                </th>
                                {git && <th scope="col">{tx("Branch")}</th>}
                                {database && (
                                    <>
                                        <th scope="col">{tx("环境 / Environment")}</th>
                                        <th scope="col" className="vq-evidence-object-count">
                                            {tx("Evidence object count")}
                                        </th>
                                    </>
                                )}
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {tx("Status")}
                                </th>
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
                                                connections.params.q || kindQuery !== fixedKind
                                                    ? "No matching evidence connections."
                                                    : "No evidence connections.",
                                            )
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                            {rows.map((row) => (
                                <tr key={row.id}>
                                    <td>{database ? <ConnectionText value={row.name} /> : row.name}</td>
                                    <td>{connectionCategory(row)}</td>
                                    <td>
                                        <ConnectionAddress connection={row} />
                                    </td>
                                    {row.kind === "GIT" && <td>{row.settings.branch}</td>}
                                    {row.kind === "DATABASE" && (
                                        <>
                                            <td>
                                                <EnvironmentName
                                                    workspaceId={workspaceId}
                                                    id={row.settings.environmentId}
                                                    signal={signal}
                                                />
                                            </td>
                                            <td className="vq-evidence-object-count">{row.settings.objects.length}</td>
                                        </>
                                    )}
                                    <td>
                                        <StatusTag tone={row.enabled ? "success" : "neutral"}>
                                            {tx(row.enabled ? "Enabled" : "Disabled")}
                                        </StatusTag>
                                    </td>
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
                                                        section={section}
                                                        workspaceId={workspaceId}
                                                        signal={signal}
                                                        onSaved={reload}
                                                        fallbackId={sectionId}
                                                    />
                                                    <IconButton
                                                        tone="secondary"
                                                        aria-label={tx("Test connection {{name}}", { name: row.name })}
                                                        title={tx("Test connection")}
                                                        disabled={action.busy}
                                                        onClick={(event) => check(row, event.currentTarget)}
                                                    >
                                                        <svg aria-hidden="true" width="16" height="16">
                                                            <use href={`${icons}#nav-flask`} />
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
    if (row.kind === "DATABASE") return row.settings.engine;
    if (row.kind !== "GIT") return tx(connectionKindLabel[row.kind]);
    return tx(repositoryRoleLabel[row.settings.role]);
}

function connectionAddresses(connection: EvidenceConnection) {
    let values: string[];
    switch (connection.kind) {
        case "DATABASE": {
            const { host, port, database } = connection.settings;
            values = [`${host.includes(":") ? `[${host}]` : host}:${port}/${database}`];
            break;
        }
        case "LOCAL":
            values = connection.settings.paths;
            break;
        case "GIT":
            values = [connection.settings.url];
            break;
        case "ELK": {
            const { indices, url } = connection.settings;
            values = indices.map((index) => `${index}@${url}`);
            break;
        }
        case "SSH": {
            const { paths, host, port } = connection.settings;
            const hostname = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
            values = paths.map((path) => `${path}@${hostname}:${port}`);
            break;
        }
    }
    return [...new Set(values)];
}
function ConnectionAddress({ connection }: { connection: EvidenceConnection }) {
    return connectionAddresses(connection).map((value) => <ConnectionText key={value} value={value} />);
}

function ConnectionText({ value, id }: { value: string; id?: string }) {
    return (
        <Tooltip content={id && id !== value ? `${value} · ${id}` : value}>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: focus reveals the complete text and environment ID. */}
            <span className="vq-evidence-address" tabIndex={0}>
                {id === value ? <UuidText withTooltip={false}>{value}</UuidText> : value}
            </span>
        </Tooltip>
    );
}

const environmentNameKey = (workspaceId: string, id: string) =>
    ["workspace", workspaceId, "evidence-environment-name", id] as const;

// Failed refreshes retain cached data even when access to the environment has been revoked.
function environmentLabel(id: string, query?: Pick<QueryState<string>, "status" | "data">) {
    return query?.status === "success" && query.data ? query.data : id;
}

function EnvironmentName({ workspaceId, id, signal }: { workspaceId: string; id: string; signal?: AbortSignal }) {
    const environment = useQuery({
        queryKey: environmentNameKey(workspaceId, id),
        enabled: !!signal && !signal.aborted,
        queryFn: async ({ signal: reading }) => {
            const resource = await new CloudResourceAdapter(workspaceId).resource(
                id,
                signal ? AbortSignal.any([signal, reading]) : reading,
            );
            return resource.name;
        },
        retry: false,
        gcTime: 0,
    });
    return <ConnectionText value={environmentLabel(id, environment)} id={id} />;
}
