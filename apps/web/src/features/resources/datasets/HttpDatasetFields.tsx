import { Tooltip } from "../../../components/Tooltip";
/**
 * The HTTP dataset editor handles only declarations, credential references, and redacted preview results; the browser
 * takes no part in outbound signing, target resolution, or raw response reading.
 */
import { ResourceSelectField, ResourceSelectItem } from "../ResourceSelect";
import { Field as FormField } from "../../../components/Field";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CollectionControls, useCollectionPage } from "../../../components/collection-page";
import { PagedSearchCombobox } from "../../../components/PagedSearchCombobox";
import { useVersionSource, VersionSelection } from "../version-selection";
import { EditorChoices } from "../editor-choices";
import {
    useTemporaryTable,
    TemporaryTableStatus,
    useTemporaryTableTransport,
    type TemporaryContext,
} from "../../temporary-tables/temporary-table";
import type { DatasetHttpSource, DatasetV2, PlatformComponents, JsonValue } from "@veriq/contracts";
import { Section } from "@veriq/ui";
import { CloudIdentityAdapter } from "../../workspaces/identities/identity-adapter";
import { Button as ActionButton } from "../../../components/Button";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../../components/table-view";
import { DatasetFields } from "./DatasetFields";
import { SignatureInput } from "./SignatureInput";
import { HttpRequestEntries, useHttpRequestTables } from "./HttpRequestEntries";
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

type CredentialAuth = Exclude<DatasetHttpSource["auth"], { kind: "NONE" }>;

function HttpCredentials({
    auth,
    connection,
    readOnly,
    onChange,
}: {
    auth: CredentialAuth;
    connection: DatasetHttpSource["connectionRef"];
    readOnly: boolean;
    onChange: (auth: CredentialAuth) => void;
}) {
    const { workspaceId, signal } = useVersionSource();
    const identity = useMemo(() => new CloudIdentityAdapter(workspaceId), [workspaceId]);
    const id = useId();
    const ref = auth.secretRef ?? "";
    const version = auth.secretVersionId ?? "";
    const versionEnabled = !readOnly && !!ref;
    const scope = { revoked: false, identityId: connection ? "dataset:" + connection : undefined };
    const queryKey = ["workspace", workspaceId, "http-credentials", connection];
    const clear = { label: tx("Clear"), when: "always" } as const;
    const referenceLabel = tx("Credential reference");
    const versionLabel = tx("Credential version");
    return (
        <>
            <FormField htmlFor={id + "-ref"} label={referenceLabel} hint={tx("Credential reference hint")}>
                <PagedSearchCombobox
                    id={id + "-ref"}
                    portal
                    singleLineOptions
                    signal={signal}
                    enabled={!readOnly}
                    disabled={readOnly}
                    value={ref}
                    fallbackLabel={ref}
                    placeholder={tx("Search credential references")}
                    toggleLabel={referenceLabel}
                    loadingLabel={tx("Loading credential references…")}
                    emptyLabel={tx("No matching credential references.")}
                    emptyOption={ref ? clear : undefined}
                    queryKey={[...queryKey, "references"]}
                    read={(params, request) =>
                        identity.credentials({ ...params, ...scope, distinctRef: true }, request)
                    }
                    readSelected={
                        readOnly
                            ? undefined
                            : async (secretRef, request) =>
                                  (
                                      await identity.credentials(
                                          { ...scope, secretRef, distinctRef: true, size: 1 },
                                          request,
                                      )
                                  ).items[0]
                    }
                    rowId={(row) => row.secretRef}
                    rowLabel={(row) => row.secretRef}
                    onChange={(value) => {
                        if (value !== ref) onChange({ ...auth, secretRef: value || null, secretVersionId: null });
                    }}
                />
            </FormField>
            <FormField htmlFor={id + "-version"} label={versionLabel} hint={tx("Credential version hint")}>
                <PagedSearchCombobox
                    key={ref}
                    id={id + "-version"}
                    portal
                    singleLineOptions
                    signal={signal}
                    enabled={versionEnabled}
                    disabled={!versionEnabled}
                    value={version}
                    fallbackLabel={version}
                    placeholder={tx(ref ? "Search credential versions" : "Choose credential first")}
                    toggleLabel={versionLabel}
                    loadingLabel={tx("Loading versions…")}
                    emptyLabel={tx("No matching versions")}
                    emptyOption={version ? clear : undefined}
                    queryKey={[...queryKey, "versions", ref]}
                    read={(params, request) => identity.credentials({ ...params, ...scope, secretRef: ref }, request)}
                    readSelected={
                        !versionEnabled
                            ? undefined
                            : async (versionId, request) =>
                                  (
                                      await identity.credentials(
                                          { ...scope, secretRef: ref, versionId, size: 1 },
                                          request,
                                      )
                                  ).items[0]
                    }
                    rowId={(row) => row.versionId}
                    rowLabel={(row) => row.versionId}
                    rowTooltip={(row) => row.secretRef + " · " + row.versionId}
                    onChange={(value) => onChange({ ...auth, secretVersionId: value || null })}
                />
            </FormField>
        </>
    );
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
}: {
    dataset: DatasetV2;
    source: DatasetHttpSource;
    preview?: HttpPreview;
    readOnly?: boolean;
    allowTableExport?: boolean;
}) {
    const set = useSet();
    const { workspaceId, adapter, signal } = useVersionSource();
    const base = "content.document.source";
    const [args, setArgs] = useState<Record<string, JsonValue>>({});
    const [at, setAt] = useState("2024-01-01T00:00:00Z");
    const [expected, setExpected] = useState("");
    const [busy, setBusy] = useState(false);
    const { showPending } = useOperationFeedback();
    const active = useRef<{ baseline: string; pending: PendingOperation } | null>(null);
    const previewButton = useRef<HTMLButtonElement>(null);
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
    const requestTables = useHttpRequestTables(source);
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
    const id = useId();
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
            if (!result || typeof result !== "object") throw new Error("Missing preview response");
            if (verify) {
                if (!("signatureMatches" in result) || typeof result.signatureMatches !== "boolean")
                    throw new Error("Missing verification result");
                pending.complete(
                    result.signatureMatches ? "success" : "failure",
                    tx(result.signatureMatches ? "Signature matches" : "Signature differs"),
                );
                return;
            }
            if (!("rowCount" in result) || !Number.isSafeInteger(result.rowCount) || result.rowCount < 0)
                throw new Error("Missing preview count");
            if ("context" in result) {
                if (
                    !result.context?.id ||
                    !Number.isSafeInteger(result.context.revision) ||
                    result.context.revision < 1
                )
                    throw new Error("Invalid preview context");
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
            } else if (!Array.isArray(result.sample)) throw new Error("Missing preview sample");
            pending.complete("success", tx("Mapped rows") + " · " + result.rowCount);
        } catch (error) {
            pending.complete("failure", error instanceof ApiError ? error.code : tx("Dataset preview unavailable"));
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
                    <div className="vq-http-dataset-grid vq-http-versions">
                        <FormField
                            htmlFor={id + "-connection"}
                            label={tx("Connection version")}
                            hint={tx("Connection version hint")}
                        >
                            <PagedSearchCombobox<Api["HttpDatasetConnection"]>
                                loadingLabel={tx("Loading versions…")}
                                id={id + "-connection"}
                                value={source.connectionRef ?? ""}
                                disabled={readOnly}
                                signal={signal}
                                queryKey={["workspace", workspaceId, "http-connections"]}
                                read={(params, request) => adapter.httpConnections(params, request)}
                                readSelected={
                                    readOnly
                                        ? undefined
                                        : async (value, request) => {
                                              const page = await adapter.httpConnections(
                                                  { q: value, page: 1, size: 1 },
                                                  request,
                                              );
                                              return page.items[0]?.id === value ? page.items[0] : undefined;
                                          }
                                }
                                columnHeaders={[tx("Connection version"), tx("Environment version")]}
                                rowColumns={(row) => [row.id, row.environmentVersionId ?? ""]}
                                rowLabel={(row) => row.id}
                                rowTooltip={(row) => [row.id, row.environmentVersionId].filter(Boolean).join(" · ")}
                                rowId={(row) => row.id}
                                fallbackLabel={source.connectionRef ?? ""}
                                placeholder={tx("Search HTTP connections")}
                                emptyLabel={tx("No HTTP connections")}
                                emptyOption={source.connectionRef ? { label: tx("Clear"), when: "always" } : undefined}
                                toggleLabel={tx("Connection version")}
                                singleLineOptions
                                portal
                                onChange={(value, row) => {
                                    if (!value) set(base + ".connectionRef", null);
                                    else if (row)
                                        set(base, {
                                            ...source,
                                            connectionRef: row.id,
                                            environmentVersionId: row.environmentVersionId,
                                        });
                                }}
                            />
                        </FormField>
                        <VersionSelection
                            label={tx("Environment version")}
                            hint={tx("Environment version hint")}
                            kind="ENVIRONMENT"
                            showVersionId
                            value={source.environmentVersionId ?? ""}
                            onChange={(value) => {
                                if (value !== source.environmentVersionId)
                                    set(base, { ...source, environmentVersionId: value || null, connectionRef: null });
                            }}
                        />
                    </div>
                    <div className="vq-http-dataset-grid vq-http-endpoint">
                        <ResourceSelectField
                            label={tx("HTTP method")}
                            hint={tx("HTTP method hint")}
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
                        <Field name={base + ".path"} label={tx("HTTP path")} hint={tx("HTTP path hint")} />
                        <ResourceSelectField
                            label={tx("Authentication mode")}
                            hint={tx("Authentication mode hint")}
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
                            <ResourceSelectItem value="NONE">{tx("HTTP None")}</ResourceSelectItem>
                            <ResourceSelectItem value="BASIC">Basic</ResourceSelectItem>
                            <ResourceSelectItem value="BEARER">Bearer</ResourceSelectItem>
                            <ResourceSelectItem value="API_KEY">API Key</ResourceSelectItem>
                            <ResourceSelectItem value="SIGNED">{tx("HTTP Signed")}</ResourceSelectItem>
                        </ResourceSelectField>
                        <ResourceSelectField
                            label={tx("Pagination")}
                            hint={tx("Pagination hint")}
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
                                          },
                                )
                            }
                        >
                            <ResourceSelectItem value="NONE">{tx("HTTP No pagination")}</ResourceSelectItem>
                            <ResourceSelectItem value="PAGE">{tx("HTTP Page number")}</ResourceSelectItem>
                            <ResourceSelectItem value="CURSOR">{tx("HTTP Cursor")}</ResourceSelectItem>
                        </ResourceSelectField>
                    </div>
                    {auth.kind !== "NONE" && (
                        <div className="vq-http-dataset-grid vq-http-credentials" data-auth={auth.kind}>
                            <HttpCredentials
                                key={source.connectionRef ?? source.environmentVersionId}
                                auth={auth}
                                connection={source.connectionRef ?? source.environmentVersionId}
                                readOnly={readOnly}
                                onChange={(next) => set(base + ".auth", next)}
                            />
                            {auth.kind === "API_KEY" && (
                                <Field
                                    name={base + ".auth.header"}
                                    label={tx("API key header")}
                                    hint={tx("API key header hint")}
                                />
                            )}
                            {auth.kind === "SIGNED" && (
                                <>
                                    <Field
                                        name={base + ".auth.algorithm"}
                                        label={tx("Algorithm")}
                                        hint={tx("Algorithm hint")}
                                        options={["HMAC_SHA256", "AES256_GCM"]}
                                    />
                                    <Field
                                        name={base + ".auth.header"}
                                        label={tx("Signature header")}
                                        hint={tx("Signature header hint")}
                                    />
                                    <SignatureInput
                                        value={auth.input}
                                        readOnly={readOnly}
                                        onApply={(input) => set(base + ".auth.input", input)}
                                    />
                                </>
                            )}
                        </div>
                    )}
                    {source.pagination && (
                        <div className="vq-http-dataset-grid vq-http-pagination">
                            <Field
                                name={base + ".pagination.parameter"}
                                label={tx("Pagination query parameter")}
                                hint={tx("Pagination query parameter hint")}
                            />
                            <Field
                                name={base + ".pagination.next"}
                                label={tx("Continuation pointer")}
                                hint={tx("Continuation pointer hint")}
                            />
                            <Field
                                name={base + ".pagination.maxPages"}
                                label={tx("Maximum pages")}
                                optional
                                limits={{ min: 1 }}
                                hint={tx("Maximum pages hint")}
                                number
                            />
                        </div>
                    )}
                    <div className="vq-http-request-lists">
                        <HttpRequestEntries
                            tables={requestTables}
                            name={base + ".parameters"}
                            mode="parameters"
                            readOnly={readOnly}
                        />
                        <HttpRequestEntries
                            tables={requestTables}
                            name={base + ".query"}
                            mode="query"
                            readOnly={readOnly}
                        />
                        <HttpRequestEntries
                            tables={requestTables}
                            name={base + ".headers"}
                            mode="headers"
                            readOnly={readOnly}
                        />
                    </div>
                    {source.method === "POST" && (
                        <div className="vq-http-dataset-grid vq-http-body" data-body={bodyKind}>
                            <ResourceSelectField
                                label={tx("Body format")}
                                hint={tx("Body format hint")}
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
                                <ResourceSelectItem value="NONE">{tx("HTTP No body")}</ResourceSelectItem>
                                <ResourceSelectItem value="JSON">JSON</ResourceSelectItem>
                                <ResourceSelectItem value="JSON_PARAMETER">
                                    {tx("HTTP JSON parameter")}
                                </ResourceSelectItem>
                                <ResourceSelectItem value="FORM">{tx("HTTP Form")}</ResourceSelectItem>
                                <ResourceSelectItem value="RAW">{tx("HTTP Raw text")}</ResourceSelectItem>
                            </ResourceSelectField>
                            {body && "json" in body && (
                                <JsonField
                                    compact
                                    name={base + ".body.json"}
                                    label={tx("JSON body")}
                                    hint={tx("JSON body hint")}
                                />
                            )}
                            {body && "parameter" in body && (
                                <Field
                                    name={base + ".body.parameter"}
                                    label={tx("Body parameter")}
                                    hint={tx("Body parameter hint")}
                                    choice="parameters"
                                />
                            )}
                            {body && "form" in body && (
                                <HttpRequestEntries
                                    tables={requestTables}
                                    name={base + ".body.form"}
                                    mode="form"
                                    readOnly={readOnly}
                                />
                            )}
                            {body && "raw" in body && (
                                <>
                                    <ResourceSelectField
                                        label={tx("Raw input")}
                                        hint={tx("Raw input hint")}
                                        value={typeof body.raw === "string" ? "literal" : "parameter"}
                                        onValueChange={(selection) =>
                                            set(base + ".body.raw", selection === "literal" ? "" : { parameter: "" })
                                        }
                                    >
                                        <ResourceSelectItem value="literal">{tx("Literal")}</ResourceSelectItem>
                                        <ResourceSelectItem value="parameter">{tx("Parameter")}</ResourceSelectItem>
                                    </ResourceSelectField>
                                    {typeof body.raw === "string" ? (
                                        <FormField
                                            label={tx("Raw UTF-8 body")}
                                            hint={tx("Raw UTF-8 body hint")}
                                            htmlFor={id + "-raw"}
                                        >
                                            <textarea
                                                id={id + "-raw"}
                                                value={body.raw}
                                                onChange={(e) => set(base + ".body.raw", e.target.value)}
                                            />
                                        </FormField>
                                    ) : (
                                        <Field
                                            name={base + ".body.raw.parameter"}
                                            label={tx("Body parameter")}
                                            hint={tx("Body parameter hint")}
                                            choice="parameters"
                                        />
                                    )}
                                </>
                            )}
                        </div>
                    )}
                </Section>
                <Section title={tx("Response mapping")}>
                    <div className="vq-http-dataset-grid" data-shape={dataset.shape}>
                        <Field
                            name={base + ".mapping.rows"}
                            label={tx("Rows pointer")}
                            hint={tx("Rows pointer hint")}
                        />
                        <Field
                            name={base + ".mapping.key"}
                            label={tx("Row key pointer")}
                            hint={tx("Row key pointer hint")}
                        />
                        {dataset.shape === "TREE" && (
                            <>
                                <Field
                                    name={base + ".mapping.parentKey"}
                                    label={tx("Parent key pointer")}
                                    hint={tx("Parent key pointer hint")}
                                />
                                <Field
                                    name={base + ".mapping.order"}
                                    label={tx("Sibling order pointer")}
                                    hint={tx("Sibling order pointer hint")}
                                />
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
                                ref={previewButton}
                                disabled={busy || readOnly}
                                onClick={(event) => void run(false, event.currentTarget)}
                            >
                                {tx("Preview mapped rows")}
                            </ActionButton>
                        )}
                        {receipt?.baseline === owner.baseline && receipt.context === owner.context && (
                            <ActionButton
                                tone="secondary"
                                onClick={() => {
                                    const context = owner.context;
                                    owner.context = undefined;
                                    owner.feedback?.withdraw();
                                    owner.feedback = undefined;
                                    setReceipt(undefined);
                                    previewButton.current?.focus({ preventScroll: true });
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
                                        compact
                                        key={name}
                                        label={name}
                                        value={arguments_[name]}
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
                                        const preview = previewButton.current;
                                        const sample = preview
                                            ?.closest("section")
                                            ?.querySelector(":scope > .vq-data-table");
                                        if (sample?.contains(document.activeElement)) preview?.focus();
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
                        {invalidSample?.baseline !== owner.baseline &&
                            (!receipt || receipt.baseline !== owner.baseline || receipt.context !== owner.context) && (
                                <p className="vq-table-empty vq-http-preview-empty">
                                    {tx(readOnly ? "No data" : "HTTP dataset preview empty")}
                                </p>
                            )}
                        {auth.kind === "SIGNED" && auth.algorithm === "HMAC_SHA256" && (
                            <fieldset className="vq-http-dataset-signature vq-http-dataset-grid" disabled={readOnly}>
                                <FormField
                                    label={tx("Fixed request time")}
                                    hint={tx("Fixed request time hint")}
                                    htmlFor={id + "-at"}
                                >
                                    <input id={id + "-at"} value={at} onChange={(e) => setAt(e.target.value)} />
                                </FormField>
                                <FormField
                                    label={tx("Expected HMAC (hex)")}
                                    hint={tx("Expected HMAC (hex) hint")}
                                    htmlFor={id + "-expected"}
                                >
                                    <input
                                        id={id + "-expected"}
                                        value={expected}
                                        onChange={(e) => setExpected(e.target.value)}
                                    />
                                </FormField>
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
            {results.error && view.rows.length > 0 && <p role="alert">{results.error.message}</p>}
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
                                        {results.error && (
                                            <span role="alert">
                                                {results.error.message || tx("Preview unavailable")}
                                            </span>
                                        )}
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
                                    <Tooltip focusable content={row.value.fields.join(", ")}>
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
