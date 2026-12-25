import { useId } from "react";
import { Field as FormField } from "../../../components";
import { BindingField as JsonField } from "../BindingFields";
import { useNetworkDefault } from "../editor-choices";
/**
 * Assertion list editor: switches operator/expected value by type and supports template version references and
 * network observation sources. Template-type assertions persist only the versionId reference.
 * Writes to resource draft RHF paths; the validation API is not called directly.
 */

import { ResourceSelectField, ResourceSelectItem } from "../ResourceSelect";
import { tx, useAppLocale } from "../../../i18n/locale";
import type { AssertionV1, DatasetQuery } from "@veriq/contracts";
import { Field, List, VersionField, useValue, useSet, type VersionOption, type PageReferenceScope } from "../fields";
import { assertionTypes, assertionSeverities } from "./choices";
const networkAssertionTypes = new Set([
    "request",
    "httpStatus",
    "requestField",
    "responseField",
    "responseSchema",
    "duration",
    "requestCount",
]);
export type NetworkSourcePages = { request: string[]; response: string[]; both: string[] };
type AssertionPhase = "BEFORE" | "AFTER" | "TEMPLATE";
const operators: Record<string, string[]> = {
    ui: [
        "visible",
        "enabled",
        "checked",
        "attached",
        "editable",
        "textEquals",
        "textContains",
        "valueEquals",
        "countEquals",
    ],
    url: ["equals", "contains"],
    request: ["methodEquals", "pathEquals"],
    httpStatus: ["equals"],
    requestField: ["equals", "notEquals", "in", "contains", "exists"],
    responseField: ["equals", "notEquals", "in", "contains", "exists"],
    responseSchema: ["matchesSchema"],
    eventually: ["equals"],
    duration: ["lessThanOrEqual"],
    requestCount: ["equals"],
};
/**
 * Factory: creates a default ui/visible/BLOCK assertion with a short UUID, with expectedSource marking manual review.
 * severity defaults to BLOCK. Used by List's add callback to avoid an empty object failing contract validation.
 */
export const newAssertion = (): AssertionV1 => ({
    id: "assertion_" + crypto.randomUUID().slice(0, 8),
    type: "ui",
    target: "name",
    operator: "visible",
    expected: true,
    severity: "BLOCK",
    expectedSource: "人工审核 / Human review",
});
function literalDefault(type: string, operator: string) {
    if (["visible", "enabled", "checked", "attached", "editable", "exists"].includes(operator)) return true;
    if (operator === "countEquals" || type === "duration" || type === "requestCount") return 1;
    if (type === "httpStatus") return 200;
    if (operator === "in") return [""];
    if (operator === "methodEquals") return "GET";
    if (operator === "pathEquals" || type === "url") return "/";
    return "";
}
function defaults(type: string, first?: string) {
    const source =
        (type === "request" || type === "requestField" || type === "requestCount" ? "request:" : "response:") +
        (first ?? "observer");
    if (type === "template") return { type, versionId: "" };
    const base = { type, operator: operators[type][0] };
    if (type === "ui") return { ...base, target: "name", expected: true };
    if (type === "url") return { ...base, source: "page", expected: "/" };
    if (type === "eventually")
        return {
            ...base,
            query: { method: "GET", path: "/status" },
            pointer: "/ok",
            expected: true,
        };
    return {
        ...base,
        source,
        expected:
            type === "httpStatus"
                ? 200
                : type === "request"
                  ? "GET"
                  : type === "responseSchema"
                    ? { type: "object" }
                    : type === "requestCount" || type === "duration"
                      ? 1
                      : "",
        ...(["requestField", "responseField"].includes(type) ? { pointer: "" } : {}),
    };
}
/**
 * Owns the assertion array UI: switching type resets defaults, and network-type assertions bind the observer name
 * list. pageKeys constrains UI target candidates. phase distinguishes BEFORE/AFTER/TEMPLATE; scope constrains which
 * page/template versions can be referenced.
 */
export function BeforeAssertionHint() {
    useAppLocale();
    return (
        <p>
            {tx(
                "前置断言先于本步骤监听器安装；网络响应、计数与耗时断言应放在后置阶段。模板同" +
                    "样受调用阶段约束。 / BEFORE runs before step observers are arm" +
                    "ed; network assertions belong AFTER. Templates inherit the calling phase.",
            )}
        </p>
    );
}

export function AssertionEditor({
    name,
    title,
    network,
    sourcePages,
    editorChoices = false,
    versions,
    pageKeys = [],
    phase = "TEMPLATE",
    scope,
}: {
    name: string;
    title: string;
    network?: string[];
    sourcePages?: NetworkSourcePages | undefined;
    editorChoices?: boolean;
    versions: VersionOption[];
    pageKeys?: string[];
    phase?: AssertionPhase;
    scope: PageReferenceScope;
}) {
    useAppLocale();
    return (
        <>
            {phase === "BEFORE" && <BeforeAssertionHint />}
            <List name={name} title={title} initial={newAssertion}>
                {(path) => (
                    <AssertionFields
                        path={path}
                        network={network}
                        sourcePages={sourcePages}
                        editorChoices={editorChoices}
                        versions={versions}
                        pageKeys={pageKeys}
                        phase={phase}
                        scope={scope}
                    />
                )}
            </List>
        </>
    );
}
/**
 * The five restricted queries use separate fields and typed JSON parameter controls; switching operation rebuilds
 * nodes, preventing leftover parameters from leaking into another branch.
 */
function DatasetQueryEditor({
    path,
    query,
    versions,
    scope,
}: {
    path: string;
    query: DatasetQuery;
    versions: VersionOption[];
    scope: PageReferenceScope;
}) {
    const set = useSet();
    const bindings = useValue<Record<string, string> | undefined>("content.document.datasetBindings");
    const aliasId = useId();
    const sourceKind = (alias: string) => {
        const source = versions.find((v) => v.id === bindings?.[alias])?.content;
        if (source?.kind !== "DATASET") return undefined;
        return source.document.schemaVersion === "1.0" ? "STATIC" : source.document.source.kind;
    };
    const kind = sourceKind(query.alias);
    const remote = kind === "HTTP" || (kind === undefined && (scope !== "CASE" || query.parameters !== undefined));
    return (
        <>
            <FormField htmlFor={aliasId} required label={tx("查询别名 / Query alias")} hint={tx("Query alias hint")}>
                <input
                    id={aliasId}
                    aria-required="true"
                    value={query.alias}
                    onChange={(e) => {
                        const alias = e.target.value;
                        const { parameters, ...rest } = query;
                        set(path, {
                            ...rest,
                            alias,
                            ...(sourceKind(alias) !== "STATIC" && parameters ? { parameters } : {}),
                        });
                    }}
                />
            </FormField>
            <ResourceSelectField
                label={tx("查询操作 / Query operation")}
                hint={tx("Query operation hint")}
                required
                value={query.op}
                onValueChange={(selection) => {
                    const op = selection;
                    const args =
                        op === "children"
                            ? { parentKey: null }
                            : op === "filter"
                              ? { field: "value", equals: null, select: "value" }
                              : op === "field"
                                ? { key: "row", field: "value" }
                                : { key: "row" };
                    set(path, {
                        alias: query.alias,
                        op,
                        ...args,
                        ...(kind !== "STATIC" && query.parameters && { parameters: query.parameters }),
                    });
                }}
            >
                {["field", "contains", "filter", "path", "children"].map((op) => (
                    <ResourceSelectItem value={op} key={op}>
                        {op}
                    </ResourceSelectItem>
                ))}
            </ResourceSelectField>
            {remote && (
                <JsonField
                    name={path + ".parameters"}
                    label={tx("HTTP 数据源实参 / HTTP source arguments")}
                    hint={tx("Query arguments hint")}
                    allowBinding
                />
            )}
            {"field" in query && (
                <Field name={path + ".field"} label={tx("查询字段 / Query field")} hint={tx("Query field hint")} />
            )}
            {query.op === "filter" && (
                <Field
                    name={path + ".select"}
                    label={tx("返回字段 / Selected field")}
                    hint={tx("Query selected field hint")}
                />
            )}
            <JsonField
                key={query.op}
                name={path + (query.op === "filter" ? ".equals" : query.op === "children" ? ".parentKey" : ".key")}
                label={tx("查询参数 / Query argument")}
                hint={tx(
                    query.op === "children"
                        ? "Query parent hint"
                        : query.op === "filter"
                          ? "Query equals hint"
                          : "Query key hint",
                )}
                allowBinding
            />
        </>
    );
}

export function AssertionFields({
    path,
    network,
    sourcePages,
    editorChoices = false,
    versions,
    pageKeys,
    phase,
    scope,
}: {
    path: string;
    network?: string[];
    sourcePages?: NetworkSourcePages | undefined;
    editorChoices?: boolean;
    versions: VersionOption[];
    pageKeys: string[];
    phase: AssertionPhase;
    scope: PageReferenceScope;
}) {
    useAppLocale();
    const a = useValue<AssertionV1>(path),
        set = useSet();
    const source = useNetworkDefault(editorChoices && phase === "AFTER" ? undefined : (network ?? []));
    if (!a) return null;
    const type = a.type,
        operator = "operator" in a ? a.operator : "";
    const offeredTypes = assertionTypes.filter((type) => phase !== "BEFORE" || !networkAssertionTypes.has(type));
    const setType = (type: string, first?: string) =>
        set(path, {
            id: a.id,
            severity: a.severity,
            expectedSource: a.expectedSource,
            ...(a.timeoutMs === undefined ? {} : { timeoutMs: a.timeoutMs }),
            ...defaults(type, first),
        });
    const number = ["httpStatus", "requestCount", "duration"].includes(type) || operator === "countEquals";
    const boolean = ["visible", "enabled", "checked", "attached", "editable", "exists"].includes(operator);
    return (
        <>
            <Field name={`${path}.id`} label={tx("断言 ID / Assertion ID")} hint={tx("Assertion identifier hint")} />
            <ResourceSelectField
                label={tx("断言类型 / Assertion type")}
                hint={tx("Assertion type hint")}
                required
                value={type}
                onValueChange={(selection) => {
                    if (networkAssertionTypes.has(selection)) source.apply((first) => setType(selection, first));
                    else {
                        source.cancel();
                        setType(selection);
                    }
                }}
            >
                {!offeredTypes.includes(type) && (
                    <ResourceSelectItem value={type} disabled>
                        {type} {tx(" · 不适用于前置阶段 / Not available BEFORE")}
                    </ResourceSelectItem>
                )}
                {offeredTypes.map((t) => (
                    <ResourceSelectItem value={t} key={t} disabled={networkAssertionTypes.has(t) && !source.available}>
                        {t}
                    </ResourceSelectItem>
                ))}
            </ResourceSelectField>
            {source.error && <p role="alert">{source.error}</p>}
            <Field
                name={`${path}.severity`}
                label={tx("严重性 / Severity")}
                hint={tx("Assertion severity hint")}
                options={assertionSeverities}
            />
            <Field
                name={`${path}.expectedSource`}
                label={tx("预期依据 / Expected source")}
                hint={tx("Describe where the expected result comes from.")}
            />
            <Field
                name={`${path}.timeoutMs`}
                label={tx("超时 ms / Timeout")}
                hint={tx("Assertion timeout hint")}
                number
                optional
            />
            {type === "template" ? (
                <>
                    <VersionField
                        name={`${path}.versionId`}
                        label={tx("断言版本 / Assertion version")}
                        kind="ASSERTION"
                        versions={versions}
                    />
                    <JsonField
                        name={`${path}.parameters`}
                        label={tx("模板实参 / Template bindings")}
                        hint={tx("Template bindings hint")}
                        allowBinding
                    />
                </>
            ) : (
                <>
                    <ResourceSelectField
                        label={tx("运算符 / Operator")}
                        hint={tx("Assertion operator hint")}
                        required={"operator" in a}
                        value={operator}
                        onValueChange={(selection) => {
                            const next = selection;
                            set(`${path}.operator`, next);
                            if ("datasetExpected" in a) return;
                            set(`${path}.expected`, literalDefault(type, next));
                        }}
                    >
                        {operators[type].map((op) => (
                            <ResourceSelectItem value={op} key={op}>
                                {op}
                            </ResourceSelectItem>
                        ))}
                    </ResourceSelectField>
                    {type === "ui" && (
                        <Field
                            name={`${path}.target`}
                            label={tx("元素 Key / Target")}
                            hint={tx("Enter the element key to check.")}
                        />
                    )}
                    {["ui", "url"].includes(type) && (
                        <Field
                            name={`${path}.pageKey`}
                            label={tx("页面 / Page (省略=原始页面 / original)")}
                            choice={
                                scope === "CASE" && editorChoices
                                    ? phase === "BEFORE"
                                        ? "pages"
                                        : "afterPages"
                                    : undefined
                            }
                            options={scope === "CASE" ? pageKeys : undefined}
                            showUnlistedValue={scope === "CASE"}
                            optional
                            hint={
                                scope === "CASE"
                                    ? tx("仅显式选择；公共流程内部新页面不泄漏到调用方 / Explicit lexical page scope")
                                    : tx(
                                          "可填写调用方页面 Key；实际调用时验证作用域，省略仍为原始页面。 /" +
                                              " Symbolic caller page key; checked at " +
                                              "the calling case. Omission means original page.",
                                      )
                            }
                        />
                    )}
                    {!["ui", "url", "eventually"].includes(type) && (
                        <Field
                            name={`${path}.source`}
                            label={tx("网络来源 / Network source")}
                            hint={
                                !editorChoices && network === undefined
                                    ? tx(
                                          "模板在调用方网络监听器作用域内解析，例如 response:save / Symboli" +
                                              "c observer reference resolved" +
                                              " in caller scope.",
                                      )
                                    : tx("Network source hint")
                            }
                            showUnlistedValue={!!sourcePages}
                            choice={
                                editorChoices && phase === "AFTER"
                                    ? type.startsWith("request")
                                        ? "requests"
                                        : type === "duration"
                                          ? "sources"
                                          : "responses"
                                    : undefined
                            }
                            options={
                                sourcePages?.[
                                    type.startsWith("request") ? "request" : type === "duration" ? "both" : "response"
                                ] ?? (phase === "BEFORE" ? [] : undefined)
                            }
                        />
                    )}
                    {["requestField", "responseField", "eventually"].includes(type) && (
                        <Field name={`${path}.pointer`} label="JSON Pointer (RFC6901)" hint={tx("JSON pointer hint")} />
                    )}
                    {type === "eventually" && (
                        <>
                            <Field
                                name={`${path}.query.path`}
                                label={tx("只读 GET 路径 / Read-only query path")}
                                hint={tx("Polling path hint")}
                            />
                            <JsonField
                                name={`${path}.query.query`}
                                hint={tx("Request query hint")}
                                label={tx("查询参数 / Query parameters")}
                                allowBinding
                            />
                            <Field
                                name={`${path}.intervalMs`}
                                label={tx("轮询间隔 ms / Interval")}
                                hint={tx("Polling interval hint")}
                                number
                                optional
                            />
                        </>
                    )}
                    {type !== "responseSchema" && (
                        <ResourceSelectField
                            label={tx("预期值方式 / Expected value mode")}
                            hint={tx("Assertion expected mode hint")}
                            required
                            value={"datasetExpected" in a ? "dataset" : "literal"}
                            onValueChange={(selection) => {
                                if ("expected" in a && selection === "dataset") {
                                    const { expected: _expected, ...rest } = a;
                                    set(path, {
                                        ...rest,
                                        datasetExpected: {
                                            alias: "dataset",
                                            op: "field",
                                            key: "row",
                                            field: "value",
                                        },
                                    });
                                } else if ("datasetExpected" in a && selection === "literal") {
                                    const { datasetExpected: _query, ...rest } = a;
                                    set(path, { ...rest, expected: literalDefault(type, operator) });
                                }
                            }}
                        >
                            <ResourceSelectItem value="literal">{tx("字面预期值 / Literal value")}</ResourceSelectItem>
                            <ResourceSelectItem value="dataset">{tx("数据集查询 / Dataset query")}</ResourceSelectItem>
                        </ResourceSelectField>
                    )}
                    {"datasetExpected" in a ? (
                        <DatasetQueryEditor
                            path={path + ".datasetExpected"}
                            query={a.datasetExpected}
                            versions={versions}
                            scope={scope}
                        />
                    ) : boolean ? (
                        <Field
                            name={`${path}.expected`}
                            label={tx("预期 / Expected")}
                            hint={tx("Expected flag hint")}
                            check
                        />
                    ) : number ? (
                        <Field
                            name={`${path}.expected`}
                            label={tx("预期 / Expected")}
                            hint={tx("Assertion expected hint")}
                            number
                        />
                    ) : ["ui", "url", "request"].includes(type) ? (
                        <Field
                            name={`${path}.expected`}
                            label={tx("预期 / Expected")}
                            hint={tx("Assertion expected hint")}
                        />
                    ) : (
                        <JsonField
                            name={`${path}.expected`}
                            label={
                                type === "responseSchema"
                                    ? tx("预期 JSON Schema / Expected schema")
                                    : tx("预期值 / Expected value")
                            }
                            hint={
                                type === "responseSchema" ? tx("Response schema hint") : tx("Assertion expected hint")
                            }
                            allowBinding={type !== "responseSchema"}
                        />
                    )}
                </>
            )}
        </>
    );
}
