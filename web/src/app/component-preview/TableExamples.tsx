import { StatusTag } from "../../components/StatusTag";
import { IconLink, RowActions, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { useId, useState } from "react";
import { Button, Field, IconButton } from "../../components";
import { DetailTable } from "../../components/DetailTable";
import { ErrorState } from "../../components/ErrorState";
import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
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
    rows: Example[];
    loading?: boolean;
    empty: string;
    onOpen?: (row: Example) => void;
}) {
    const t = usePreviewCopy();
    const labels = useExampleLabels();
    const columns = onOpen ? 6 : 3;
    return (
        <TableViewport as="section" aria-label={t("tableViewport")} tabIndex={0}>
            <Table appearance="standard" className={onOpen ? "vq-preview-wide-table" : undefined} aria-label={label}>
                <thead>
                    <tr>
                        <th scope="col">ID</th>
                        <th scope="col">{tx("Name")}</th>
                        <th scope="col">{tx("Status")}</th>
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
                        rows.map((row) => (
                            <tr key={row.id}>
                                <td>{row.id}</td>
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
                                                <IconLink
                                                    to="#status-labels"
                                                    aria-label={`${t("openExample")} ${row.id}`}
                                                    title={t("openExample")}
                                                    onClick={() =>
                                                        document.getElementById("status-labels")?.scrollIntoView()
                                                    }
                                                >
                                                    <svg aria-hidden="true" width="16" height="16">
                                                        <use href={`${icons}#view`} />
                                                    </svg>
                                                </IconLink>
                                                <IconButton
                                                    aria-label={t("details")}
                                                    title={t("details")}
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

export function TableExamples() {
    const t = usePreviewCopy();
    const labels = useExampleLabels();
    const feedback = useOperationFeedback();
    const [mode, setMode] = useState<"showRows" | "showEmpty" | "showLoading">("showRows");
    const [status, setStatus] = useState<Status>("");
    const query = useCollectionPage({
        queryKey: ["component-preview", status],
        initial: { page: 1, pageSize: 5, search: "" },
        queryFn: ({ pageParam, signal }) => readExamples(pageParam, signal, status),
        refetchOnWindowFocus: false,
    });
    const rows = query.data?.items ?? [];
    const view = { ...query.view, rows };
    const title = t("dataTable");
    return (
        <div className="vq-preview-stack">
            <div className="vq-preview-example">
                <h3>{t("simpleTable")}</h3>
                <div className="vq-preview-controls">
                    {(["showRows", "showEmpty", "showLoading"] as const).map((item) => (
                        <Button
                            key={item}
                            tone={mode === item ? "primary" : "secondary"}
                            aria-pressed={mode === item}
                            onClick={() => setMode(item)}
                        >
                            {t(item)}
                        </Button>
                    ))}
                </div>
                <DataTable label={t("simpleTable")}>
                    <ExampleTable
                        label={t("simpleTable")}
                        rows={mode === "showRows" ? simpleExamples : []}
                        empty={t("empty")}
                        loading={mode === "showLoading"}
                    />
                </DataTable>
            </div>
            <div className="vq-preview-example">
                <h3>{t("detailTable")}</h3>
                <DetailTable
                    label={t("detailTable")}
                    fields={[
                        { label: "ID", value: simpleExamples[0].id },
                        { label: tx("Name"), value: labels.name(simpleExamples[0]) },
                        { label: tx("Status"), value: labels.status(simpleExamples[0]) },
                    ]}
                />
            </div>
            <section className="vq-preview-example" aria-label={title}>
                <h3>{title}</h3>
                <p>{t("tableScrollHint")}</p>
                {query.isError && <ErrorState error={new Error(t("queryError"))} retry={() => void query.refetch()} />}
                <DataTable
                    label={title}
                    view={view}
                    searchLabel={t("search")}
                    busy={query.isPending}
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
                        loading={query.isPending}
                        empty={t("noMatch")}
                        onOpen={(row) => feedback.showSuccess(labels.name(row))}
                    />
                </DataTable>
            </section>
        </div>
    );
}

export function ExampleCombobox() {
    const t = usePreviewCopy();
    const labels = useExampleLabels();
    const id = useId();
    const [selection, setSelection] = useState("");
    return (
        <div className="vq-preview-stack">
            <Field label={t("combo")} htmlFor={id}>
                <PagedSearchCombobox
                    id={id}
                    queryKey={["component-preview-options"]}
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
            {selection && (
                <p role="status">
                    {t("selected")}
                    {selection}
                </p>
            )}
        </div>
    );
}
