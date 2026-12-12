/**
 * Graphical forms dispatched by ResourceKind plus the newDocument factory, writing to content.document for draft
 * saving.
 * CASE/FLOW delegate to CaseEditor; assertion templates and similar use dedicated fields, and no compilation runs
 * here.
 */

import { ResourceSelectItem, ResourceSelect } from "./ResourceSelect";
import { tx, useAppLocale } from "../../i18n/locale";
import { useMemo, useState, type ReactNode } from "react";
import { CollectionControls } from "../../components/collection-page";
import { useTemporaryTable, TemporaryTableStatus, type DatasetDraftSource } from "../temporary-tables/temporary-table";
import type { ResourceDocumentV1, ResourceKind, JsonValue, DatasetDocument, DatasetV2 } from "@veriq/contracts";
import { HttpDatasetFields, newHttpDataset, type HttpPreview } from "./datasets/HttpDatasetFields";
import { DatasetFields, newStaticDataset } from "./datasets/DatasetFields";
import { CatalogElements } from "./catalog/CatalogElements";
import { CaseEditor } from "./cases/CaseEditor";
import { AssertionEditor, newAssertion } from "./assertions/AssertionEditor";
import { EnvironmentFields } from "./environments/EnvironmentFields";
import { SuiteCases } from "./suites/SuiteCases";
import type { ResourceAdapter } from "./adapters";
import {
    Field,
    JsonField,
    JsonValueControl,
    List,
    StringList,
    TypeMap,
    VersionField,
    useValue,
    useSet,
    type VersionOption,
} from "./fields";
import { Checkbox, Button, Section } from "@veriq/ui";
/**
 * The kind enum order available in the create-resource dropdown, aligned with the contract ResourceKind and
 * containing no deprecated values. Order changes must be synced to create-form tests.
 * EnvironmentPage may filter to a subset; the order affects the default selection.
 */
export const resourceKinds: ResourceKind[] = [
    "CASE",
    "ELEMENT_CATALOG",
    "ASSERTION",
    "DATASET",
    "FLOW",
    "FIXTURE",
    "SUITE",
    "ENVIRONMENT",
];
const placeholder = "00000000-0000-4000-8000-000000000000";
/**
 * The four manual creation formats share one display-name, shape, and source mapping; after switching the option,
 * the corresponding constructor fills the draft's initial fields.
 */
export const datasetCreationFormats = {
    TABLE: { label: "Static table", shape: "TABLE", source: "STATIC" },
    TREE: { label: "Static tree", shape: "TREE", source: "STATIC" },
    HTTP_TABLE: { label: "HTTP table", shape: "TABLE", source: "HTTP" },
    HTTP_TREE: { label: "HTTP tree", shape: "TREE", source: "HTTP" },
} as const;

/**
 * The format type is derived from the create dropdown's values; forms and draft constructors share this union type,
 * and historical versions read only from stored documents.
 */
export type DatasetCreationFormat = keyof typeof datasetCreationFormats;

/**
 * New and reset forms uniformly return to the static table, while already stored drafts still render the matching
 * editor for their own version, preserving existing values.
 */
export const defaultDatasetCreationFormat = "TABLE" satisfies DatasetCreationFormat;

/**
 * Builds an empty ResourceDocumentV1 from kind/key/name for the create form to write as the draft's initial content.
 * Default field sets differ by kind. Makes no network requests; the caller subsequently invokes
 * CloudResourceAdapter.create.
 */
export function newDocument(
    kind: ResourceKind,
    key: string,
    name: string,
    datasetFormat: DatasetCreationFormat = defaultDatasetCreationFormat,
): ResourceDocumentV1 {
    const base = { schemaVersion: "1.0" as const };
    switch (kind) {
        case "CASE":
            return {
                kind,
                document: {
                    ...base,
                    caseKey: key,
                    title: name,
                    kind: "READ",
                    roleKey: "reader",
                    catalogVersionId: placeholder,
                    steps: [{ id: "open", action: "goto", path: "/" }],
                },
            };
        case "ELEMENT_CATALOG":
            return {
                kind,
                document: {
                    ...base,
                    elements: [{ key: "name", locator: { by: "veriqId", value: "name" } }],
                },
            };
        case "ASSERTION":
            return { kind, document: { ...base, assertions: [newAssertion()] } };
        case "DATASET": {
            const { shape, source } = datasetCreationFormats[datasetFormat];
            return { kind, document: source === "HTTP" ? newHttpDataset(shape) : newStaticDataset(shape) };
        }
        case "FLOW":
            return {
                kind,
                document: {
                    ...base,
                    steps: [{ id: "open", action: "goto", path: "/" }],
                },
            };
        case "FIXTURE":
            return {
                kind,
                document: {
                    ...base,
                    prepare: { method: "POST", path: "/prepare" },
                    query: { method: "GET", path: "/query" },
                    cleanup: { method: "POST", path: "/cleanup" },
                    inputSchema: { type: "object" },
                    outputSchema: { type: "object" },
                    ttlSeconds: 3600,
                },
            };
        case "SUITE":
            return {
                kind,
                document: {
                    ...base,
                    cases: [{ versionId: placeholder, browsers: ["chromium"] }],
                },
            };
        case "ENVIRONMENT":
            return {
                kind,
                document: {
                    ...base,
                    baseURL: "http://localhost:3000",
                    apiBaseURL: "http://localhost:3000",
                    allowedOrigins: ["http://localhost:3000"],
                    locale: "zh-CN",
                    timezone: "Asia/Shanghai",
                    roles: [
                        {
                            roleKey: "reader",
                            authAdapterVersionId: placeholder,
                            secretRef: "business",
                            secretVersionId: placeholder,
                        },
                    ],
                },
            };
    }
}
/**
 * Renders draft fields by resource kind and passes fixed version options. Environment fields may show the
 * management entry provided by the cloud editor; other hosts need not configure that entry.
 * Dataset import generations are provided only by the separate import tab, and the graphical form refreshes data
 * rows from it while omitting the embedded import entry.
 */
export function ResourceForms({
    kind,
    versions,
    preview,
    authenticationSettings,
    lockDatasetEdits = false,
    lockCatalogEdits = false,
    catalogActions,
    datasetActions,
    datasetDraftSource,
    allowDatasetExport = false,
    datasetImportGeneration,
    caseFlow,
    suiteFlow,
}: {
    kind: ResourceKind;
    versions: VersionOption[];
    preview?: HttpPreview;
    authenticationSettings?: ReactNode;
    lockDatasetEdits?: boolean;
    lockCatalogEdits?: boolean;
    catalogActions?: ReactNode;
    datasetActions?: ReactNode;
    datasetDraftSource?: DatasetDraftSource;
    allowDatasetExport?: boolean;
    datasetImportGeneration?: number;
    caseFlow?: import("./cases/CaseStepFlow").CaseFlowOptions;
    suiteFlow?: { adapter: ResourceAdapter; readOnly: boolean; busy: boolean };
}) {
    useAppLocale();
    if (kind === "CASE" || kind === "FLOW")
        return <CaseEditor versions={versions} flow={kind === "FLOW"} caseFlow={caseFlow} />;
    if (kind === "ENVIRONMENT") return <EnvironmentFields authenticationSettings={authenticationSettings} />;
    if (kind === "ASSERTION")
        return (
            <>
                <TypeMap name="content.document.parameters" label={tx("模板参数类型 / Template parameter types")} />
                <AssertionEditor
                    name="content.document.assertions"
                    title={tx("断言 / Assertions")}
                    scope="ASSERTION"
                    phase="TEMPLATE"
                    versions={versions}
                />
            </>
        );
    if (kind === "ELEMENT_CATALOG")
        return (
            <CatalogElements
                readOnly={lockCatalogEdits}
                allowTableExport={allowDatasetExport}
                actions={catalogActions}
            />
        );
    if (kind === "DATASET")
        return (
            <DatasetForm
                preview={preview}
                readOnly={lockDatasetEdits}
                allowTableExport={allowDatasetExport}
                importGeneration={datasetImportGeneration}
                actions={datasetActions}
                draftSource={datasetDraftSource}
            />
        );
    if (kind === "SUITE")
        return suiteFlow ? (
            <SuiteCases {...suiteFlow} />
        ) : (
            <List
                name="content.document.cases"
                title={tx("套件用例 / Suite cases")}
                initial={() => ({ versionId: "", browsers: ["chromium"] })}
            >
                {(path) => (
                    <>
                        <VersionField
                            name={`${path}.versionId`}
                            label={tx("用例固定版本 / Case version")}
                            kind="CASE"
                            versions={versions}
                        />
                        <VersionField
                            name={`${path}.datasetVersionId`}
                            label={tx("数据集固定版本 / Dataset version")}
                            kind="DATASET"
                            versions={versions}
                            optional
                        />
                        <StringList name={`${path}.roleKeys`} label={tx("角色 / Roles")} />
                        <StringList
                            name={`${path}.browsers`}
                            label={tx("浏览器 / Browsers")}
                            choices={["chromium", "firefox", "webkit"]}
                        />
                    </>
                )}
            </List>
        );
    return (
        <>
            <Section title={tx("Fixture service endpoints")}>
                <div className="vq-fields">
                    <Field
                        name="content.document.prepare.path"
                        label={tx("准备 POST 路径 / Prepare path")}
                        hint={tx("Use a path starting with /.")}
                    />
                    <Field
                        name="content.document.query.path"
                        label={tx("只读查询 GET 路径 / Query path")}
                        hint={tx("Use a path starting with /.")}
                    />
                    <Field
                        name="content.document.cleanup.method"
                        label={tx("清理方法 / Cleanup method")}
                        options={["POST", "DELETE"]}
                        hint={tx("Choose the request method for cleanup.")}
                    />
                    <Field
                        name="content.document.cleanup.path"
                        label={tx("清理路径 / Cleanup path")}
                        hint={tx("Use a path starting with /.")}
                    />
                    <Field
                        name="content.document.ttlSeconds"
                        label={tx("TTL 秒 / TTL seconds")}
                        hint={tx("Enter the fixture lifetime in seconds.")}
                        number
                    />
                </div>
            </Section>
            <SchemaFields path="content.document.inputSchema" label={tx("输入 Schema / Input schema")} />
            <SchemaFields path="content.document.outputSchema" label={tx("输出 Schema / Output schema")} />
        </>
    );
}
function DatasetForm({
    preview,
    readOnly,
    allowTableExport,
    importGeneration,
    actions,
    draftSource,
}: {
    preview?: HttpPreview;
    readOnly: boolean;
    allowTableExport: boolean;
    importGeneration?: number;
    actions?: ReactNode;
    draftSource?: DatasetDraftSource;
}) {
    const dataset = useValue<DatasetDocument>("content.document");
    if (dataset?.schemaVersion === "2.0") {
        if (dataset.source.kind === "HTTP")
            return (
                <HttpDatasetFields
                    dataset={dataset}
                    source={dataset.source}
                    preview={preview}
                    readOnly={readOnly}
                    allowTableExport={allowTableExport}
                    actions={actions}
                />
            );
        return (
            <DatasetFields
                dataset={dataset as Extract<DatasetV2, { source: { kind: "STATIC" } }>}
                readOnly={readOnly}
                allowTableExport={allowTableExport}
                externalImportGeneration={importGeneration}
                actions={actions}
                draftSource={draftSource}
            />
        );
    }
    return <LegacyDatasetRows />;
}
function LegacyDatasetRows() {
    const [repairId, setRepairId] = useState("");
    return (
        <TypeMap name="content.document.columns" label={tx("数据列类型 / Column types")}>
            {(fields) => (
                <List
                    name="content.document.rows"
                    title={tx("数据行 / Dataset rows")}
                    initial={() => ({
                        key: "row_" + crypto.randomUUID().slice(0, 8),
                        values: {},
                    })}
                >
                    {(path, _index, id) => (
                        <>
                            <Field name={`${path}.key`} label={tx("数据行 Key / Row key")} />
                            <DatasetValues fields={fields} path={`${path}.values`} />
                            <Button
                                aria-expanded={repairId === id}
                                tone="secondary"
                                onClick={() => setRepairId(repairId === id ? "" : id)}
                            >
                                {tx("未声明字段 / Undeclared fields")}
                            </Button>
                            {repairId === id && <UndeclaredValues path={`${path}.values`} />}
                        </>
                    )}
                </List>
            )}
        </TypeMap>
    );
}
function DatasetValues({ path, fields }: { path: string; fields: readonly { id: string; type: string }[] }) {
    useAppLocale();
    const value = useValue<Record<string, JsonValue>>(path) ?? {},
        set = useSet();
    const initial = (type: string): JsonValue =>
        type === "boolean"
            ? false
            : ["number", "integer"].includes(type)
              ? 0
              : type === "null"
                ? null
                : type === "object"
                  ? {}
                  : type === "array"
                    ? []
                    : "";
    return (
        <>
            {fields.map(({ id: key, type }) => (
                <Section key={key} title={`${key} (${type})`}>
                    {Object.hasOwn(value, key) ? (
                        <>
                            <JsonValueControl
                                label={key}
                                value={value[key]!}
                                onChange={(v) => set(path, { ...value, [key]: v })}
                            />
                            <Button
                                tone="danger"
                                onClick={() => {
                                    const next = { ...value };
                                    delete next[key];
                                    set(path, next);
                                }}
                            >
                                {tx("设为缺失 / Mark missing")}
                            </Button>
                        </>
                    ) : (
                        <Button tone="secondary" onClick={() => set(path, { ...value, [key]: initial(type) })}>
                            {tx("设置值 / Set ")}
                            {key}
                        </Button>
                    )}
                </Section>
            ))}
        </>
    );
}
const sourceId = () => "source";
type RepairProjection = { declared: string[]; keys: string[] } | { name: string };
function UndeclaredValues({ path }: { path: string }) {
    const columns = useValue<Record<string, string>>("content.document.columns");
    const value = useValue<Record<string, JsonValue>>(path) ?? {};
    const set = useSet();
    const declared = useMemo(() => Object.keys(columns ?? {}), [columns]);
    const keys = useMemo(() => Object.keys(value), [value]);
    const rows = useMemo<RepairProjection[]>(() => [{ declared, keys }], [declared, keys]);
    const table = useTemporaryTable(rows, { kind: "V1_UNDECLARED_FIELDS", rowId: sourceId });
    return (
        <section>
            <CollectionControls label={tx("未声明字段 / Undeclared fields")} view={table.view} busy={table.busy} />
            <TemporaryTableStatus state={table} />
            {table.view.rows.map((field) => {
                if (!("name" in field) || !Object.hasOwn(value, field.name)) return null;
                const k = field.name;
                return (
                    <Section key={k} title={tx("未声明列 / Undeclared: {{value0}}", { value0: k })}>
                        <JsonValueControl
                            value={value[k]!}
                            label={k}
                            onChange={(v) => set(path, { ...value, [k]: v })}
                        />
                        <Button
                            tone="danger"
                            onClick={() => {
                                const next = { ...value };
                                delete next[k];
                                set(path, next);
                            }}
                        >
                            {tx("删除 / Remove")}
                        </Button>
                    </Section>
                );
            })}
        </section>
    );
}
function SchemaFields({ path, label }: { path: string; label: string }) {
    useAppLocale();
    const schema = useValue<Record<string, JsonValue>>(path) ?? {},
        set = useSet();
    const properties =
        schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
            ? schema.properties
            : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const add = () => {
        let index = 1;
        while (Object.hasOwn(properties, "field_" + index)) index++;
        const name = "field_" + index;
        set(path, {
            ...schema,
            type: "object",
            properties: { ...properties, [name]: { type: "string" } },
        });
    };
    return (
        <Section title={label}>
            <Field
                name={`${path}.type`}
                label={tx("根类型 / Root type")}
                options={["object", "array", "string", "number", "integer", "boolean", "null"]}
                optional
            />
            <Field name={`${path}.additionalProperties`} label={tx("允许附加字段 / Allow extra properties")} check />
            {Object.entries(properties).map(([key, def]) => (
                <div className="vq-item" key={key}>
                    <label>
                        {tx("字段名 / Property")}
                        <input
                            aria-label={tx("{{value0}} property {{value1}}", {
                                value0: label,
                                value1: key,
                            })}
                            defaultValue={key}
                            onBlur={(e) => {
                                const next = e.target.value;
                                if (
                                    next &&
                                    next !== key &&
                                    !Object.hasOwn(properties, next) &&
                                    !["__proto__", "constructor", "prototype"].includes(next)
                                )
                                    set(path, {
                                        ...schema,
                                        properties: Object.fromEntries(
                                            Object.entries(properties).map(([k, v]) => [k === key ? next : k, v]),
                                        ),
                                        required: required.map((k) => (k === key ? next : k)),
                                    });
                            }}
                        />
                    </label>
                    <ResourceSelect
                        aria-label={tx("{{value0}}.{{value1}} type", {
                            value0: label,
                            value1: key,
                        })}
                        value={
                            def !== null &&
                            typeof def === "object" &&
                            !Array.isArray(def) &&
                            typeof def.type === "string"
                                ? def.type
                                : "string"
                        }
                        onValueChange={(selection) =>
                            set(path, {
                                ...schema,
                                properties: {
                                    ...properties,
                                    [key]: {
                                        ...(def !== null && typeof def === "object" && !Array.isArray(def) ? def : {}),
                                        type: selection,
                                    },
                                },
                            })
                        }
                    >
                        {["object", "array", "string", "number", "integer", "boolean", "null"].map((t) => (
                            <ResourceSelectItem value={t} key={t}>
                                {t}
                            </ResourceSelectItem>
                        ))}
                    </ResourceSelect>
                    <label className="vq-check">
                        {tx("必需 / Required")}
                        <Checkbox
                            checked={required.includes(key)}
                            onChange={(e) =>
                                set(path, {
                                    ...schema,
                                    required: e.target.checked ? [...required, key] : required.filter((k) => k !== key),
                                })
                            }
                        />
                    </label>
                    <Button
                        tone="danger"
                        onClick={() =>
                            set(path, {
                                ...schema,
                                properties: Object.fromEntries(Object.entries(properties).filter(([k]) => k !== key)),
                                required: required.filter((k) => k !== key),
                            })
                        }
                    >
                        {tx("删除 / Remove")}
                    </Button>
                </div>
            ))}
            <Button tone="secondary" onClick={add}>
                {tx("添加 Schema 字段 / Add schema property")}
            </Button>
            <details>
                <summary>{tx("完整 Schema 高级字段 / Complete schema fields")}</summary>
                <JsonField name={path} label={label} />
            </details>
        </Section>
    );
}
