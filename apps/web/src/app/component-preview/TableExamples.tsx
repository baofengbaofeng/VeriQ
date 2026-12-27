import { Spinner } from "../../components/Spinner";
import { useSampleState } from "./preview-state";
import { useLocalSort } from "../../components/table-sort";
import { StatusTag } from "../../components/StatusTag";
import { IconLink, RowActions, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { useId, useState } from "react";
import { Field, IconButton } from "../../components";
import { DetailTable } from "../../components/DetailTable";
import { ErrorState } from "../../components/ErrorState";
import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
import { Tooltip } from "../../components/Tooltip";
import { TableFilters } from "../../components/TableFilters";
import { useCollectionPage } from "../../components/collection-page";
import { useOperationFeedback } from "../../components/operation-feedback";
import { DataTable, Table, TableBody, TableStateCell, TableViewport } from "../../components/table-view";
import { tx, useAppLocale } from "../../i18n/locale";
import { pageQueryString, type Page, type PageQuery } from "../../lib/page-query";
import { usePreviewCopy } from "./copy";
import icons from "../../styles/admin-icons.svg?no-inline";

type Example = { id: string; name: string; nameZh: string; status: "READY" | "PAUSED" };
type Status = "" | Example["status"];

const simpleExamples: Example[] = [
    { id: "DEMO-01", name: "Checkout 01", nameZh: "结账流程 01", status: "READY" },
    { id: "DEMO-02", name: "Synchronization 02", nameZh: "数据同步 02", status: "PAUSED" },
    { id: "DEMO-03", name: "Notification delivery 03", nameZh: "消息投递 03", status: "READY" },
];

async function readExamples(page: PageQuery, signal: AbortSignal, status?: Status): Promise<Page<Example>> {
    const response = await fetch("/component-preview/data" + pageQueryString({ ...page, status }), {
        signal,
        credentials: "omit",
    });
    if (!response.ok) throw new Error("Unable to load examples.");
    const { data } = (await response.json()) as { data: Page<Example> };
    return data;
}

function useExampleLabels() {
    const { language } = useAppLocale();
    const t = usePreviewCopy();
    return {
        name: (row: Example) => (language === "zh" ? row.nameZh : row.name),
        status: (row: Example) => t(row.status === "READY" ? "ready" : "paused"),
        environment: (row: Example) => t(row.status === "READY" ? "sampleProduction" : "sampleStaging"),
        artifact: (row: Example) => `reports/${row.id.toLowerCase()}/execution-evidence.zip`,
    };
}

function ExampleTable({
    label,
    rows,
    loading = false,
    empty,
    onOpen,
}: {
    label: string;
    rows: readonly Example[];
    loading?: boolean;
    empty: string;
    onOpen?: (row: Example) => void;
}) {
    const t = usePreviewCopy();
    const labels = useExampleLabels();
    const local = useLocalSort("preview", rows, { status: (row) => row.status });
    const columns = onOpen ? 6 : 3;
    return (
        <TableViewport as="section" aria-label={t("tableViewport")} tabIndex={0}>
            <Table
                appearance="standard"
                className={onOpen ? "vq-preview-wide-table" : "vq-preview-simple-table"}
                aria-label={label}
            >
                <thead>
                    <tr>
                        <th scope="col">ID</th>
                        <th scope="col">{tx("Name")}</th>
                        {onOpen ? (
                            <th scope="col" className="vq-table-center vq-table-compact">
                                {tx("Status")}
                            </th>
                        ) : (
                            local.header("status", tx("Status"))
                        )}
                        {onOpen && (
                            <>
                                <th scope="col">{t("sampleEnvironment")}</th>
                                <th scope="col">{t("sampleArtifact")}</th>
                                <TableActionHeader />
                            </>
                        )}
                    </tr>
                </thead>
                <TableBody columns={columns} loading={loading}>
                    {rows.length ? (
                        (onOpen ? rows : local.ordered).map((row) => (
                            <tr key={row.id}>
                                <td data-vq-identifier>{row.id}</td>
                                <td>{labels.name(row)}</td>
                                <td>
                                    <StatusTag tone={row.status === "READY" ? "success" : "neutral"}>
                                        {labels.status(row)}
                                    </StatusTag>
                                </td>
                                {onOpen && (
                                    <>
                                        <td>{labels.environment(row)}</td>
                                        <td>{labels.artifact(row)}</td>
                                        <TableActionCell>
                                            <RowActions>
                                                <Tooltip content={t("openExample")}>
                                                    <IconLink
                                                        to="#status-labels"
                                                        state={{ focusPreview: true }}
                                                        aria-label={`${t("openExample")} ${row.id}`}
                                                    >
                                                        <svg aria-hidden="true" width="16" height="16">
                                                            <use href={`${icons}#view`} />
                                                        </svg>
                                                    </IconLink>
                                                </Tooltip>
                                                <IconButton
                                                    aria-label={t("details")}
                                                    tooltip={t("details")}
                                                    onClick={() => onOpen(row)}
                                                >
                                                    <svg aria-hidden="true" width="16" height="16">
                                                        <use href={`${icons}#table`} />
                                                    </svg>
                                                </IconButton>
                                            </RowActions>
                                        </TableActionCell>
                                    </>
                                )}
                            </tr>
                        ))
                    ) : (
                        <tr>
                            <TableStateCell colSpan={columns} role="status">
                                {empty}
                            </TableStateCell>
                        </tr>
                    )}
                </TableBody>
            </Table>
        </TableViewport>
    );
}

export function SimpleTableExample() {
    const { state, reset } = useSampleState();
    const t = usePreviewCopy();
    if (state === "error") return <ErrorState error={new Error(t("queryError"))} retry={reset} />;
    return (
        <div className="vq-preview-stack">
            {(
                [
                    { label: "withRows", rows: simpleExamples },
                    { label: "emptyState", rows: [] },
                    { label: "loadingState", rows: [], loading: true },
                ] as const
            ).map(({ label, rows, ...state }) => (
                <div className="vq-preview-stack" key={label}>
                    <h3>{t(label)}</h3>
                    <DataTable label={t(label)}>
                        <ExampleTable label={t(label)} rows={rows} empty={t("empty")} {...state} />
                    </DataTable>
                </div>
            ))}
        </div>
    );
}

export function DetailsTableExample() {
    const { state, reset } = useSampleState();
    const t = usePreviewCopy();
    const labels = useExampleLabels();
    if (state === "loading") return <Spinner label={t("loadingState")} />;
    if (state === "empty") return <p role="status">{t("empty")}</p>;
    if (state === "error") return <ErrorState error={new Error(t("queryError"))} retry={reset} />;
    return (
        <DetailTable
            label={t("detailTable")}
            fields={[
                { label: "ID", value: simpleExamples[0].id },
                { label: tx("Name"), value: labels.name(simpleExamples[0]) },
                { label: tx("Status"), value: labels.status(simpleExamples[0]) },
            ]}
        />
    );
}

export function SearchableTableExample() {
    const { state, reset } = useSampleState();
    const t = usePreviewCopy();
    const labels = useExampleLabels();
    const feedback = useOperationFeedback();
    const [status, setStatus] = useState<Status>("");
    const query = useCollectionPage({
        sorting: { table: "preview", fields: { status: tx("Status") } },
        queryKey: ["component-preview", status, state],
        enabled: state === "normal",
        queryFn: ({ pageParam, signal }) => readExamples(pageParam, signal, status),
        refetchOnWindowFocus: false,
    });
    const loading = state === "loading" || (state === "normal" && query.isPending);
    const rows = query.data?.items ?? [];
    const view = { ...query.view, rows };
    const title = t("dataTable");
    return (
        <div className="vq-preview-stack">
            {(query.isError || state === "error") && (
                <ErrorState
                    error={new Error(t("queryError"))}
                    retry={state === "error" ? reset : () => void query.refetch()}
                />
            )}
            <DataTable
                label={title}
                view={view}
                searchLabel={t("search")}
                busy={loading}
                beforeDownload={
                    <TableFilters
                        filters={[
                            {
                                label: t("status"),
                                value: status,
                                choices: [
                                    ["", t("all")],
                                    ["READY", t("ready")],
                                    ["PAUSED", t("paused")],
                                ],
                                onChange: (value) => setStatus(value as Status),
                            },
                        ]}
                        onReset={() => {
                            setStatus("");
                            view.setSearch("");
                        }}
                    />
                }
                exportColumns={[
                    { label: "ID", value: (row) => row.id },
                    { label: tx("Name"), value: labels.name },
                    { label: tx("Status"), value: labels.status },
                    { label: t("sampleEnvironment"), value: labels.environment },
                    { label: t("sampleArtifact"), value: labels.artifact },
                ]}
            >
                <ExampleTable
                    label={title}
                    rows={rows}
                    loading={loading}
                    empty={state === "error" || query.isError ? "—" : t("noMatch")}
                    onOpen={(row) => feedback.showSuccess(labels.name(row))}
                />
            </DataTable>
        </div>
    );
}

export function ExampleCombobox() {
    const { state, reset } = useSampleState();
    const t = usePreviewCopy();
    const labels = useExampleLabels();
    const id = useId();
    const [selection, setSelection] = useState("");
    return (
        <div className="vq-preview-stack">
            <Field label={t("combo")} htmlFor={id}>
                <PagedSearchCombobox
                    id={id}
                    queryKey={["component-preview-options", state]}
                    enabled={state === "normal"}
                    disabled={state === "disabled"}
                    sourceLoading={state === "loading"}
                    sourceError={state === "error" ? new Error(t("queryError")) : null}
                    retrySource={reset}
                    pageSize={5}
                    read={readExamples}
                    readSelected={async (value, signal) => {
                        const result = await readExamples({ q: value, page: 1, size: 1 }, signal);
                        return result.items.find((row) => row.id === value);
                    }}
                    rowId={(row) => row.id}
                    rowLabel={labels.name}
                    value={selection}
                    fallbackLabel={selection}
                    onChange={setSelection}
                    emptyLabel={t("noMatch")}
                    placeholder={t("combo")}
                    toggleLabel={t("options")}
                    loadingLabel={tx("Loading VeriQ…")}
                />
            </Field>
        </div>
    );
}
