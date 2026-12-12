import { Tooltip } from "../../../components/Tooltip";
/**
 * The HTTP dataset editor handles only declarations, credential references, and redacted preview results; the browser
 * takes no part in outbound signing, target resolution, or raw response reading.
 */
import { ResourceSelectField, ResourceSelectItem } from "../ResourceSelect";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CollectionControls, useCollectionPage } from "../../../components/collection-page";
import { EditorChoices } from "../editor-choices";
import {
    useTemporaryTable,
    TemporaryTableStatus,
    useTemporaryTableTransport,
    type TemporaryContext,
} from "../../temporary-tables/temporary-table";
import type { DatasetHttpSource, DatasetV2, PlatformComponents, JsonValue } from "@veriq/contracts";
import { Section } from "@veriq/ui";
import { Button as ActionButton } from "../../../components/Button";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../../components/table-view";
import { DatasetFields } from "./DatasetFields";
import { HttpRequestEntries } from "./HttpRequestEntries";
import { ApiError } from "../../../transport/api";
import { tx } from "../../../i18n/locale";
import { useOperationFeedback, type PendingOperation } from "../../../components/operation-feedback";
import { Field, JsonField, JsonValueControl, useSet } from "../fields";

type Api = PlatformComponents["schemas"];
const defaults: Record<string, JsonValue> = {
    string: "",
    number: 0,
    integer: 0,
    null: null,
    object: {},
    array: [],
    boolean: false,
};

/**
 * The preview callback is bound by the current resource page to the Workspace, resource, and cancellation signal;
 * the component submits only public declarations and this input.
 */
export type HttpPreview = (
    data: Api["HttpDatasetPreviewRequest"],
    signal?: AbortSignal,
) => Promise<Api["HttpDatasetPreviewResult"]>;

/**
 * A new HTTP draft keeps an explicit unbound state, letting the editor configure mappings and requests first, then
 * choose the target workspace's connection and identity.
 */
export function newHttpDataset(shape: DatasetV2["shape"]): DatasetV2 {
    return {
        schemaVersion: "2.0",
        shape,
        fields: { name: { type: "string", required: true, nullable: false } },
        source: {
            kind: "HTTP",
            connectionRef: null,
            environmentVersionId: null,
            method: "GET",
            path: "/items",
            query: [],
            headers: {},
            parameters: {},
            body: null,
            auth: { kind: "NONE" },
            mapping: {
                rows: "/items",
                key: "/id",
                values: { name: "/name" },
                ...(shape === "TREE" ? { parentKey: "/parent", order: "/order" } : {}),
            },
        },
    };
}

/**
 * Parameter rows independently store a value or reference, and duplicate names keep insertion order. Signature
 * verification and paged previews both call the server API belonging to the current resource.
 */
export function HttpDatasetFields({
    dataset,
    source,
    preview,
    readOnly = false,
    allowTableExport = true,
    actions,
}: {
    dataset: DatasetV2;
    source: DatasetHttpSource;
    preview?: HttpPreview;
    readOnly?: boolean;
    allowTableExport?: boolean;
    actions?: ReactNode;
}) {
    const set = useSet();
    const base = "content.document.source";
    const [args, setArgs] = useState<Record<string, JsonValue>>({});
    const [at, setAt] = useState("2024-01-01T00:00:00Z");
    const [expected, setExpected] = useState("");
    const [busy, setBusy] = useState(false);
    const { showPending } = useOperationFeedback();
    const active = useRef<{ baseline: string; pending: PendingOperation } | null>(null);
    const arguments_ = useMemo(
        () =>
            Object.fromEntries(
                Object.entries(source.parameters).map(([k, type]) => [
                    k,
                    Object.hasOwn(args, k) ? args[k] : defaults[type],
                ]),
            ) as Record<string, JsonValue>,
        [source.parameters, args],
    );
    const declarations = useMemo(() => JSON.stringify({ parameters: source.parameters }), [source.parameters]);
    const parameterRows = useMemo(
        () => Object.keys(source.parameters).map((id) => ({ id, terms: [id] })),
        [source.parameters],
    );
    const parameterPage = useTemporaryTable(parameterRows, {
        kind: "FORM_ROWS",
        rowId: parameterId,
        enabled: !!preview && parameterRows.length > 0,
    });
    const transport = useTemporaryTableTransport();
    const [receipt, setReceipt] = useState<{ context: TemporaryContext; rowCount: number; baseline: string }>();

    const [invalidSample, setInvalidSample] = useState<{ baseline: string; message: string }>();
    const baseline = useMemo(
        () => JSON.stringify([dataset, arguments_, at, expected]),
        [dataset, arguments_, at, expected],
    );
    const owner = useMemo(
        () => ({
            active: true,
            baseline,
            transport,
            context: undefined as TemporaryContext | undefined,
            feedback: undefined as PendingOperation | undefined,
        }),
        [baseline, transport],
    );
    useEffect(() => {
        owner.active = true;
        return () => {
            owner.active = false;
            owner.feedback?.withdraw();
            if (owner.context) void owner.transport?.close(owner.context.id).catch(() => {});
        };
    }, [owner]);
    // Only the current declaration and preview parameters may update feedback; switching drafts, removing the form,
    // or changing the request invalidates the previously opened waiting state.
    useEffect(() => {
        if (active.current && active.current.baseline !== baseline) active.current.pending.dismiss();
    }, [baseline]);
    useEffect(() => () => active.current?.pending.dismiss(), []);
    const auth = source.auth;
    const nullableRef = (path: string, label: string, value: string | null) => (
        <label>
            {tx(label)}
            <input value={value ?? ""} onChange={(e) => set(base + path, e.target.value || null)} />
        </label>
    );
    const body = source.body;
    const bodyKind = !body
        ? "NONE"
        : "form" in body
          ? "FORM"
          : "raw" in body
            ? "RAW"
            : "parameter" in body
              ? "JSON_PARAMETER"
              : "JSON";
    async function run(verify: boolean, trigger: HTMLButtonElement) {
        if (!preview || readOnly || active.current) return;
        if (!verify) setInvalidSample(undefined);
        let dismissed = false;
        const pending = showPending(tx(verify ? "Verify signature" : "Preview mapped rows"), {
            trigger,
            onClose() {
                dismissed = true;
            },
        });
        active.current = { pending, baseline };
        setBusy(true);
        try {
            const result = await preview({
                document: dataset,
                arguments: arguments_,
                ...(verify ? { verifySignature: { at, expected } } : { samplePage: {} }),
            });
            if ("context" in result) {
                if (!owner.active || dismissed) {
                    await transport?.close(result.context.id);
                    return;
                }
                const previous = owner.context;
                owner.feedback?.withdraw();
                owner.feedback = pending;
                owner.context = result.context;
                setReceipt({ ...result, baseline });
                if (previous) void transport?.close(previous.id).catch(() => {});
            }
            const text =
                "signatureMatches" in result
                    ? tx(result.signatureMatches ? "Signature matches" : "Signature differs")
                    : tx("Mapped rows") + " · " + ("rowCount" in result ? result.rowCount : 0);
            const invalid = "signatureMatches" in result && !result.signatureMatches;
            pending.complete(invalid ? "failure" : "success", text);
        } catch (error) {
            pending.complete("failure", error instanceof ApiError ? error.code : "DATASET_PREVIEW_FAILED");
        } finally {
            active.current = null;
            setBusy(false);
        }
    }
    return (
        <EditorChoices source={declarations}>
            <DatasetFields dataset={dataset} readOnly={readOnly} allowTableExport={allowTableExport} />
            <fieldset className="vq-http-dataset-configuration" disabled={readOnly}>
                <Section title={tx("HTTP request")}>
                    <div className="vq-http-dataset-grid">
                        {nullableRef(".connectionRef", "Connection version", source.connectionRef)}
                        {nullableRef(".environmentVersionId", "Environment version", source.environmentVersionId)}
                        <ResourceSelectField
                            label={tx("HTTP method")}
                            required
                            value={source.method}
                            onValueChange={(selection) => {
                                set(base, {
                                    ...source,
                                    method: selection,
                                    ...(selection === "GET" ? { body: null } : {}),
                                });
                            }}
                        >
                            <ResourceSelectItem value="GET">GET</ResourceSelectItem>
                            <ResourceSelectItem value="POST">POST</ResourceSelectItem>
                        </ResourceSelectField>
                        <Field name={base + ".path"} label={tx("HTTP path")} />
                        <HttpRequestEntries name={base + ".parameters"} mode="parameters" readOnly={readOnly} />
                        <HttpRequestEntries name={base + ".query"} mode="query" readOnly={readOnly} />
                        <HttpRequestEntries name={base + ".headers"} mode="headers" readOnly={readOnly} />
                        {source.method === "POST" && (
                            <>
                                <ResourceSelectField
                                    label={tx("Body format")}
                                    value={bodyKind}
                                    onValueChange={(selection) => {
                                        const kind = selection;
                                        set(
                                            base + ".body",
                                            kind === "FORM"
                                                ? { form: [] }
                                                : kind === "RAW"
                                                  ? { raw: "" }
                                                  : kind === "JSON_PARAMETER"
                                                    ? { parameter: "" }
                                                    : kind === "JSON"
                                                      ? { json: {} }
                                                      : null,
                                        );
                                    }}
                                >
                                    {["NONE", "JSON", "JSON_PARAMETER", "FORM", "RAW"].map((k) => (
                                        <ResourceSelectItem value={k} key={k}>
                                            {k}
                                        </ResourceSelectItem>
                                    ))}
                                </ResourceSelectField>
                                {body && "json" in body && (
                                    <JsonField name={base + ".body.json"} label={tx("JSON body")} />
                                )}
                                {body && "parameter" in body && (
                                    <Field
                                        name={base + ".body.parameter"}
                                        label={tx("Body parameter")}
                                        choice="parameters"
                                    />
                                )}
                                {body && "form" in body && (
                                    <HttpRequestEntries name={base + ".body.form"} mode="form" readOnly={readOnly} />
                                )}
                                {body && "raw" in body && (
                                    <>
                                        <ResourceSelectField
                                            label={tx("Raw input")}
                                            value={typeof body.raw === "string" ? "literal" : "parameter"}
                                            onValueChange={(selection) =>
                                                set(
                                                    base + ".body.raw",
                                                    selection === "literal" ? "" : { parameter: "" },
                                                )
                                            }
                                        >
                                            <ResourceSelectItem value="literal">{tx("Literal")}</ResourceSelectItem>
                                            <ResourceSelectItem value="parameter">{tx("Parameter")}</ResourceSelectItem>
                                        </ResourceSelectField>
                                        {typeof body.raw === "string" ? (
                                            <label>
                                                {tx("Raw UTF-8 body")}
                                                <textarea
                                                    value={body.raw}
                                                    onChange={(e) => set(base + ".body.raw", e.target.value)}
                                                />
                                            </label>
                                        ) : (
                                            <Field
                                                name={base + ".body.raw.parameter"}
                                                label={tx("Body parameter")}
                                                choice="parameters"
                                            />
                                        )}
                                    </>
                                )}
                            </>
                        )}
                    </div>
                </Section>
                <Section title={tx("Authentication")}>
                    <div className="vq-http-dataset-grid">
                        <ResourceSelectField
                            label={tx("Authentication mode")}
                            required
                            value={auth.kind}
                            onValueChange={(selection) => {
                                const kind = selection;
                                set(
                                    base + ".auth",
                                    kind === "NONE"
                                        ? { kind }
                                        : {
                                              kind,
                                              secretRef: null,
                                              secretVersionId: null,
                                              ...(kind === "API_KEY" ? { header: "X-Api-Key" } : {}),
                                              ...(kind === "SIGNED"
                                                  ? {
                                                        algorithm: "HMAC_SHA256",
                                                        header: "X-Signature",
                                                        input: { op: "QUERY" },
                                                    }
                                                  : {}),
                                          },
                                );
                            }}
                        >
                            {["NONE", "BASIC", "BEARER", "API_KEY", "SIGNED"].map((kind) => (
                                <ResourceSelectItem value={kind} key={kind}>
                                    {kind}
                                </ResourceSelectItem>
                            ))}
                        </ResourceSelectField>
                        {auth.kind !== "NONE" && (
                            <>
                                {nullableRef(".auth.secretRef", "Credential reference", auth.secretRef)}
                                {nullableRef(".auth.secretVersionId", "Credential version", auth.secretVersionId)}
                            </>
                        )}
                        {auth.kind === "API_KEY" && <Field name={base + ".auth.header"} label={tx("API key header")} />}
                        {auth.kind === "SIGNED" && (
                            <>
                                <Field
                                    name={base + ".auth.algorithm"}
                                    label={tx("Algorithm")}
                                    options={["HMAC_SHA256", "AES256_GCM"]}
                                />
                                <Field name={base + ".auth.header"} label={tx("Signature header")} />
                                <JsonField name={base + ".auth.input"} label={tx("Signature input expression")} />
                            </>
                        )}
                    </div>
                </Section>
                <Section title={tx("Response mapping")}>
                    <div className="vq-http-dataset-grid">
                        <Field name={base + ".mapping.rows"} label={tx("Rows pointer")} />
                        <Field name={base + ".mapping.key"} label={tx("Row key pointer")} />
                        {dataset.shape === "TREE" && (
                            <>
                                <Field name={base + ".mapping.parentKey"} label={tx("Parent key pointer")} />
                                <Field name={base + ".mapping.order"} label={tx("Sibling order pointer")} />
                            </>
                        )}
                        <ResourceSelectField
                            label={tx("Pagination")}
                            value={source.pagination?.kind ?? "NONE"}
                            onValueChange={(selection) =>
                                set(
                                    base + ".pagination",
                                    selection === "NONE"
                                        ? undefined
                                        : {
                                              kind: selection,
                                              parameter: selection === "PAGE" ? "page" : "cursor",
                                              next: "/next",
                                              maxPages: 8,
                                          },
                                )
                            }
                        >
                            {["NONE", "PAGE", "CURSOR"].map((v) => (
                                <ResourceSelectItem value={v} key={v}>
                                    {v}
                                </ResourceSelectItem>
                            ))}
                        </ResourceSelectField>
                        {source.pagination && (
                            <>
                                <Field name={base + ".pagination.parameter"} label={tx("Pagination query parameter")} />
                                <Field name={base + ".pagination.next"} label={tx("Continuation pointer")} />
                                <Field name={base + ".pagination.maxPages"} label={tx("Maximum pages")} number />
                            </>
                        )}
                    </div>
                </Section>
            </fieldset>
            <section className="vq-section vq-dataset-row-section vq-http-dataset-preview">
                <div className="vq-dataset-row-header">
                    <h3>{tx("数据行 / Dataset rows")}</h3>
                    <div className="vq-dataset-row-actions">
                        {preview && (
                            <ActionButton
                                disabled={busy || readOnly}
                                onClick={(event) => void run(false, event.currentTarget)}
                            >
                                {tx("Preview mapped rows")}
                            </ActionButton>
                        )}
                        {actions}
                        {receipt?.baseline === owner.baseline && receipt.context === owner.context && (
                            <ActionButton
                                tone="secondary"
                                onClick={() => {
                                    const context = owner.context;
                                    owner.context = undefined;
                                    owner.feedback?.withdraw();
                                    owner.feedback = undefined;
                                    setReceipt(undefined);
                                    if (context) void transport?.close(context.id).catch(() => {});
                                }}
                            >
                                {tx("Close preview")}
                            </ActionButton>
                        )}
                    </div>
                </div>
                <p className="vq-http-dataset-preview-hint">{tx("HTTP dataset preview privacy hint")}</p>
                {preview && (
                    <>
                        {parameterRows.length > 0 && (
                            <fieldset className="vq-http-preview-parameters" disabled={readOnly}>
                                <legend>{tx("Declared parameters")}</legend>
                                <CollectionControls
                                    label={tx("Declared parameters")}
                                    view={parameterPage.view}
                                    busy={parameterPage.busy}
                                />
                                <TemporaryTableStatus state={parameterPage} />
                                {parameterPage.view.rows.map(({ id: name }) => (
                                    <JsonValueControl
                                        key={name}
                                        label={name}
                                        value={arguments_[name]!}
                                        onChange={(value) => setArgs({ ...args, [name]: value })}
                                    />
                                ))}
                            </fieldset>
                        )}
                        {invalidSample?.baseline === owner.baseline && <p role="alert">{invalidSample.message}</p>}
                        {receipt?.baseline === owner.baseline && receipt.context === owner.context && (
                            <>
                                <MaskedSample
                                    key={receipt.context.id}
                                    context={receipt.context}
                                    rowCount={receipt.rowCount}
                                    allowTableExport={allowTableExport}
                                    invalidate={(error) => {
                                        if (!owner.active || owner.context !== receipt.context) return;
                                        owner.context = undefined;
                                        owner.feedback?.withdraw();
                                        owner.feedback = undefined;
                                        setReceipt(undefined);
                                        setInvalidSample({ baseline: owner.baseline, message: error.message });
                                        void transport?.close(receipt.context.id).catch(() => {});
                                    }}
                                    read={(samplePage, signal) =>
                                        preview({ document: dataset, arguments: arguments_, samplePage }, signal)
                                    }
                                />
                            </>
                        )}
                        {(!receipt || receipt.baseline !== owner.baseline || receipt.context !== owner.context) && (
                            <p className="vq-table-empty vq-http-preview-empty">{tx("HTTP dataset preview empty")}</p>
                        )}
                        {auth.kind === "SIGNED" && auth.algorithm === "HMAC_SHA256" && (
                            <fieldset className="vq-http-dataset-signature vq-http-dataset-grid" disabled={readOnly}>
                                <label>
                                    {tx("Fixed request time")}
                                    <input value={at} onChange={(e) => setAt(e.target.value)} />
                                </label>
                                <label>
                                    {tx("Expected HMAC (hex)")}
                                    <input value={expected} onChange={(e) => setExpected(e.target.value)} />
                                </label>
                                <ActionButton
                                    disabled={busy || readOnly || !/^[a-f0-9]{64}$/.test(expected)}
                                    onClick={(event) => void run(true, event.currentTarget)}
                                >
                                    {tx("Verify signature")}
                                </ActionButton>
                            </fieldset>
                        )}
                    </>
                )}
            </section>
        </EditorChoices>
    );
}

const parameterId = (row: { id: string }) => row.id;

function MaskedSample({
    context,
    rowCount,
    allowTableExport,
    invalidate,
    read,
}: {
    context: TemporaryContext;
    rowCount: number;
    allowTableExport: boolean;
    invalidate: (error: Error) => void;
    read: (
        query: NonNullable<Api["HttpDatasetPreviewRequest"]["samplePage"]>,
        signal: AbortSignal,
    ) => Promise<Api["HttpDatasetPreviewResult"]>;
}) {
    const results = useCollectionPage({
        sorting: { table: "httpRows", fields: { position: tx("Sample row") } },
        queryKey: ["workspace", "http-sample", context.id, context.revision],
        queryFn: async ({ pageParam, signal }) => {
            const data = await read(
                {
                    ...pageParam,
                    sort:
                        pageParam.sort === "position:asc" || pageParam.sort === "position:desc"
                            ? pageParam.sort
                            : undefined,
                    page: pageParam.page ?? 1,
                    size: pageParam.size ?? 10,
                    id: context.id,
                    revision: context.revision,
                },
                signal,
            ).catch((error: unknown) => {
                if (
                    !signal.aborted &&
                    error instanceof ApiError &&
                    ([401, 403, 404, 410, 422].includes(error.status) || error.code === "STALE_TABLE_QUERY")
                )
                    invalidate(error);
                throw error;
            });
            if (!("items" in data)) throw Error("INVALID_PREVIEW_RESPONSE");
            return data;
        },
        gcTime: 0,
    });
    const view = { ...results.view, rows: results.data?.items ?? [] };
    return (
        <>
            <p>
                {tx("Mapped rows")} · {rowCount}
            </p>
            {results.error && <p role="alert">{results.error.message}</p>}
            <DataTable<(typeof view.rows)[number]>
                label={tx("Masked preview")}
                view={view}
                busy={results.isFetching}
                searchLabel={tx("Masked preview")}
                pageSizeLabel={tx("Dataset rows per page")}
                paginationLabel={tx("Dataset row pagination")}
                exportAllowed={allowTableExport}
                exportColumns={[{ label: tx("Mapped fields"), value: (row) => row.value.fields.join(", ") }]}
            >
                <TableViewport className="vq-dataset-table-scroll">
                    <Table
                        className="vq-dataset-table vq-dataset-record-table"
                        aria-label={tx("Masked preview")}
                        aria-busy={results.isFetching}
                    >
                        <colgroup>
                            <col className="vq-dataset-key-column" />
                            <col className="vq-dataset-field-column" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th scope="col">{tx("Sample row")}</th>
                                <th scope="col">{tx("Mapped fields")}</th>
                            </tr>
                        </thead>
                        <TableBody columns={2} loading={results.isFetching && !view.rows.length}>
                            {view.rows.length === 0 && (
                                <tr>
                                    <TableStateCell colSpan={2}>
                                        {tx(results.error ? "Preview unavailable" : "No matching rows.")}
                                    </TableStateCell>
                                </tr>
                            )}
                            {view.rows.map((row, index) => (
                                <tr key={row.id}>
                                    <td>
                                        {view.sort?.value === "position:desc"
                                            ? (view.filteredCount ?? 0) - (view.page - 1) * view.pageSize - index
                                            : (view.page - 1) * view.pageSize + index + 1}
                                    </td>
                                    <Tooltip content={row.value.fields.join(", ")}>
                                        <td>{row.value.fields.join(", ")}</td>
                                    </Tooltip>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </>
    );
}
