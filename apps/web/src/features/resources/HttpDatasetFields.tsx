/**
 * HTTP 数据集编辑器只处理声明、凭证引用和脱敏的预览结果；浏览器不参与出站签名、目标解析或原始响应读取。
 */
import { ResourceSelectField, ResourceSelectItem } from "./ResourceSelect";
import { useEffect, useMemo, useRef, useState } from "react";
import { CollectionControls, useCollectionPage } from "../../collection-page";
import { EditorChoices } from "./editor-choices";
import {
    useTemporaryTable,
    TemporaryTableStatus,
    useTemporaryTableTransport,
    type TemporaryContext,
} from "../../temporary-table";
import type { DatasetHttpSource, DatasetV2, PlatformComponents, JsonValue } from "@veriq/contracts";
import { Button, Section } from "@veriq/ui";
import { ApiError } from "../../api";
import { tx } from "../../locale";
import { useOperationFeedback, type PendingOperation } from "../../operation-feedback";
import { Field, JsonField, JsonValueControl, List, TypeMap, useSet } from "./fields";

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
 * 预览回调由当前资源页绑定 Workspace、资源和取消信号，组件仅提交可公开的声明与本次输入。
 */
export type HttpPreview = (
    data: Api["HttpDatasetPreviewRequest"],
    signal?: AbortSignal,
) => Promise<Api["HttpDatasetPreviewResult"]>;

/**
 * 新建 HTTP 草稿时保留明确的未绑定状态，编辑者可以先配置映射与请求，再选目标工作区的连接及身份。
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
 * 参数行独立保存值或引用，重复名称保持插入顺序。签名验证和分页预览都调用当前资源所属的服务器接口。
 */
export function HttpDatasetFields({
    dataset,
    source,
    preview,
}: {
    dataset: DatasetV2;
    source: DatasetHttpSource;
    preview?: HttpPreview;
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
        enabled: !!preview,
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
    // 只有当前声明及预览参数可以更新反馈，切换草稿、移除表单或修改请求都使原来打开的等待状态失效。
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
        if (!preview || active.current) return;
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
            <Section title={tx("HTTP request")}>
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
                <TypeMap name={base + ".parameters"} label={tx("Declared parameters")} />
                <OrderedEntries name={base + ".query"} pairs={source.query} form={false} />
                <JsonField name={base + ".headers"} label={tx("Request headers")} />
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
                        {body && "json" in body && <JsonField name={base + ".body.json"} label={tx("JSON body")} />}
                        {body && "parameter" in body && (
                            <Field name={base + ".body.parameter"} label={tx("Body parameter")} choice="parameters" />
                        )}
                        {body && "form" in body && <OrderedEntries name={base + ".body.form"} pairs={body.form} form />}
                        {body && "raw" in body && (
                            <>
                                <ResourceSelectField
                                    label={tx("Raw input")}
                                    value={typeof body.raw === "string" ? "literal" : "parameter"}
                                    onValueChange={(selection) =>
                                        set(base + ".body.raw", selection === "literal" ? "" : { parameter: "" })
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
            </Section>
            <Section title={tx("Authentication")}>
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
            </Section>
            <Section title={tx("Response mapping")}>
                <JsonField name="content.document.fields" label={tx("Field declarations")} />
                <Field name={base + ".mapping.rows"} label={tx("Rows pointer")} />
                <Field name={base + ".mapping.key"} label={tx("Row key pointer")} />
                <JsonField name={base + ".mapping.values"} label={tx("Field pointers")} />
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
            </Section>
            {preview && (
                <Section title={tx("Masked preview")}>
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
                    {invalidSample?.baseline === owner.baseline && <p role="alert">{invalidSample.message}</p>}
                    {receipt?.baseline === owner.baseline && receipt.context === owner.context && (
                        <>
                            <MaskedSample
                                key={receipt.context.id}
                                context={receipt.context}
                                rowCount={receipt.rowCount}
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
                            <Button
                                onClick={() => {
                                    const context = owner.context;
                                    owner.context = undefined;
                                    owner.feedback?.withdraw();
                                    owner.feedback = undefined;
                                    setReceipt(undefined);
                                    if (context) void transport?.close(context.id).catch(() => {});
                                }}
                            >
                                {tx("Close")}
                            </Button>
                        </>
                    )}
                    <Button disabled={busy} onClick={(event) => void run(false, event.currentTarget)}>
                        {tx("Preview mapped rows")}
                    </Button>
                    {auth.kind === "SIGNED" && auth.algorithm === "HMAC_SHA256" && (
                        <>
                            <label>
                                {tx("Fixed request time")}
                                <input value={at} onChange={(e) => setAt(e.target.value)} />
                            </label>
                            <label>
                                {tx("Expected HMAC (hex)")}
                                <input value={expected} onChange={(e) => setExpected(e.target.value)} />
                            </label>
                            <Button
                                disabled={busy || !/^[a-f0-9]{64}$/.test(expected)}
                                onClick={(event) => void run(true, event.currentTarget)}
                            >
                                {tx("Verify signature")}
                            </Button>
                        </>
                    )}
                </Section>
            )}
        </EditorChoices>
    );
}

const parameterId = (row: { id: string }) => row.id;

function MaskedSample({
    context,
    rowCount,
    invalidate,
    read,
}: {
    context: TemporaryContext;
    rowCount: number;
    invalidate: (error: Error) => void;
    read: (
        query: NonNullable<Api["HttpDatasetPreviewRequest"]["samplePage"]>,
        signal: AbortSignal,
    ) => Promise<Api["HttpDatasetPreviewResult"]>;
}) {
    const results = useCollectionPage({
        queryKey: ["workspace", "http-sample", context.id, context.revision],
        queryFn: async ({ pageParam, signal }) => {
            const data = await read(
                {
                    ...pageParam,
                    page: pageParam.page ?? 1,
                    size: pageParam.size ?? 25,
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
    if (results.error) return <p role="alert">{results.error.message}</p>;
    return (
        <section>
            <p>
                {tx("Mapped rows")} · {rowCount}
            </p>
            <CollectionControls label={tx("Masked preview")} view={results.view} busy={results.isFetching} />
            <ul>
                {results.data?.items.map((row) => (
                    <li key={row.id}>{row.value.fields.join(", ")}</li>
                ))}
            </ul>
        </section>
    );
}

function OrderedEntries({ name, pairs, form }: { name: string; pairs: DatasetHttpSource["query"]; form: boolean }) {
    const set = useSet();
    return (
        <List
            name={name}
            title={tx(form ? "Form parameters" : "Query parameters")}
            addLabel={tx(form ? "Add form parameter" : "Add query parameter")}
            initial={() => ({ name: "", value: "" })}
        >
            {(path, index) => {
                const pair = pairs[index];
                if (!pair) return null;
                return (
                    <fieldset>
                        <Field name={path + ".name"} label={tx(form ? "Form name" : "Query name")} />
                        <ResourceSelectField
                            label={tx("Query input")}
                            value={typeof pair.value === "string" ? "literal" : "parameter"}
                            onValueChange={(selection) =>
                                set(path + ".value", selection === "literal" ? "" : { parameter: "" })
                            }
                        >
                            <ResourceSelectItem value="literal">{tx("Literal")}</ResourceSelectItem>
                            <ResourceSelectItem value="parameter">{tx("Parameter")}</ResourceSelectItem>
                        </ResourceSelectField>
                        {typeof pair.value === "string" ? (
                            <Field name={path + ".value"} label={tx(form ? "Form value" : "Query value")} />
                        ) : (
                            <Field name={path + ".value.parameter"} label={tx("Parameter name")} choice="parameters" />
                        )}
                    </fieldset>
                );
            }}
        </List>
    );
}
