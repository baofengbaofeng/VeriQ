import { EditorChoices, StepIndex, useNetworkDefault } from "../editor-choices";
import { VersionSelection, useVersionSource } from "../version-selection";
import { useOperationFeedback } from "../../../components/operation-feedback";
/**
 * Case/flow step editor: action parameters, observers, before/after assertions, and dataset/variable bindings. The
 * callFlow action may reference only published flow versions.
 * When flow=true, edit parameter declarations instead of caseKey; version references keep fixed UUIDs.
 */

import { ResourceSelectField, ResourceSelectItem } from "../ResourceSelect";
import { useEffect, useRef, useState } from "react";
import { FormProvider, useForm, useFormContext } from "react-hook-form";
import { tx, useAppLocale } from "../../../i18n/locale";
import type { CaseDslV1, StepV1, ObserverV1 } from "@veriq/contracts";
import { Button, Section } from "@veriq/ui";
import {
    Field,
    JsonField,
    List,
    TypeMap,
    StringList,
    VersionField,
    methods,
    types,
    useSet,
    useValue,
    type VersionOption,
} from "../fields";
import { AssertionEditor, type NetworkSourcePages } from "../assertions/AssertionEditor";
/**
 * Writes aliases back as whole own keys of an object, preventing dots from being interpreted by the form as nested
 * paths; users can choose only from published versions in the current space.
 */
function DatasetBindingsEditor() {
    const path = "content.document.datasetBindings";
    const bindings = useValue<Record<string, string> | undefined>(path) ?? {};
    const [alias, setAlias] = useState("");
    const [version, setVersion] = useState("");
    const set = useSet();
    const { getValues } = useFormContext<{ content: { document: CaseDslV1 } }>();
    const source = useVersionSource();
    const { showFailure } = useOperationFeedback();
    const pending = useRef(new Map<string, AbortController>());
    useEffect(() => {
        const requests = pending.current;
        return () => {
            for (const request of requests.values()) request.abort();
            requests.clear();
        };
    }, []);
    function cancel(name: string) {
        pending.current.get(name)?.abort();
        pending.current.delete(name);
    }
    async function bindVersion(name: string, id: string) {
        cancel(name);
        if (!id) {
            set(path, { ...getValues(path), [name]: id });
            return;
        }
        // Re-selecting or deleting the same dataset alias ends the old read; a late response must not overwrite the
        // new selection, restore a deleted alias, or clear another version's assertion parameters.
        const request = new AbortController();
        pending.current.set(name, request);
        const signal = AbortSignal.any([request.signal, source.signal]);
        let selected: Awaited<ReturnType<typeof source.adapter.versionOption>>["content"];
        try {
            selected = (await source.adapter.versionOption(id, signal)).content;
            signal.throwIfAborted();
        } catch (failure) {
            if (!signal.aborted) showFailure(failure instanceof Error ? failure.message : tx("Retry"));
            return;
        } finally {
            if (pending.current.get(name) === request) pending.current.delete(name);
        }
        if (
            selected?.kind === "DATASET" &&
            (selected.document.schemaVersion === "1.0" || selected.document.source.kind === "STATIC")
        ) {
            // Clear only assertions written directly in this case; flows and templates come from immutable versions,
            // and the control must not rewrite referenced resources or other parameters with the same name.
            const steps = getValues("content.document.steps") ?? [];
            steps.forEach((step, index) => {
                for (const phase of ["beforeAssertions", "afterAssertions"] as const) {
                    step[phase]?.forEach((assertion, position) => {
                        if (
                            !("datasetExpected" in assertion) ||
                            assertion.datasetExpected.alias !== name ||
                            assertion.datasetExpected.parameters === undefined
                        )
                            return;
                        const { parameters: _parameters, ...query } = assertion.datasetExpected;
                        set(`content.document.steps.${index}.${phase}.${position}.datasetExpected`, query);
                    });
                }
            });
        }
        set(path, { ...getValues("content.document.datasetBindings"), [name]: id });
    }
    return (
        <fieldset>
            <legend>{tx("命名数据集 / Named datasets")}</legend>
            {Object.entries(bindings).map(([name, id]) => (
                <div key={name}>
                    <VersionSelection
                        label={name}
                        kind="DATASET"
                        value={id}
                        onChange={(value) => void bindVersion(name, value)}
                    />
                    <Button
                        tone="danger"
                        onClick={() => {
                            cancel(name);
                            const { [name]: _removed, ...remaining } = getValues(path) ?? {};
                            set(path, remaining);
                        }}
                    >
                        {tx("删除别名 / Remove alias")}
                    </Button>
                </div>
            ))}
            <label>
                {tx("新数据集别名 / New dataset alias")}
                <input value={alias} onChange={(e) => setAlias(e.target.value)} />
            </label>
            <VersionSelection
                label={tx("命名数据集版本 / Named dataset version")}
                kind="DATASET"
                value={version}
                onChange={setVersion}
            />
            <Button
                disabled={!version || !/^[A-Za-z_][A-Za-z0-9_.-]{0,159}$/.test(alias) || Object.hasOwn(bindings, alias)}
                onClick={() => {
                    bindVersion(alias, version);
                    setAlias("");
                    setVersion("");
                }}
            >
                {tx("添加别名 / Add alias")}
            </Button>
        </fieldset>
    );
}

const actions = [
    "goto",
    "click",
    "fill",
    "check",
    "uncheck",
    "press",
    "selectOption",
    "upload",
    "reload",
    "apiRequest",
    "callFlow",
];
const actionDefaults = (action: string) =>
    action === "goto"
        ? { path: "/" }
        : ["click", "check", "uncheck"].includes(action)
          ? { target: "name" }
          : ["fill", "press"].includes(action)
            ? { target: "name", value: "" }
            : action === "selectOption"
              ? { target: "name", value: "" }
              : action === "upload"
                ? { target: "name", value: ["files/example.txt"] }
                : action === "apiRequest"
                  ? { method: "GET", path: "/" }
                  : action === "callFlow"
                    ? { versionId: "" }
                    : {};
/**
 * Factory: a default goto-/ step whose ID contains a short UUID, used when the step List adds a row. Subsequent
 * action switches fill default parameters. actionDefaults fill on type switch, avoiding save failures from missing
 * fields.
 */
export const newStep = (): StepV1 => ({
    id: "step_" + crypto.randomUUID().slice(0, 8),
    action: "goto",
    path: "/",
});
/**
 * Maintains step and variable editing and hints fixture-available columns or fields from the fixed dataset version.
 * Hints show only declared names and never read data-row bodies into the form.
 */
export function CaseEditor({ versions, flow = false }: { versions: VersionOption[]; flow?: boolean }) {
    useAppLocale();
    const steps = useValue<StepV1[]>("content.document.steps") ?? [];
    const initialVariables = useValue<Record<string, string> | undefined>("content.document.initialVariables") ?? {};
    const datasetVersionId = useValue<string | undefined>("content.document.datasetVersionId");
    const dataset = versions.find((v) => v.id === datasetVersionId)?.content;
    const fields =
        dataset?.kind === "DATASET"
            ? dataset.document.schemaVersion === "1.0"
                ? dataset.document.columns
                : dataset.document.fields
            : {};
    const source = JSON.stringify({ fields, variables: initialVariables, steps });
    return (
        <EditorChoices source={source}>
            {flow ? (
                <TypeMap name="content.document.parameters" label={tx("流程参数声明 / Flow parameters")} />
            ) : (
                <>
                    <Section title={tx("Case settings")}>
                        <div className="vq-fields">
                            <Field
                                name="content.document.caseKey"
                                label={tx("用例 Key / Case key")}
                                hint={tx("Use a stable key such as check_profile.")}
                            />
                            <Field name="content.document.title" label={tx("标题 / Title")} />
                            <Field
                                name="content.document.kind"
                                label={tx("读写类型 / Case kind")}
                                options={["READ", "WRITE"]}
                            />
                            <Field
                                name="content.document.roleKey"
                                label={tx("业务角色 / Business role")}
                                hint={tx("Use a stable key such as reader.")}
                            />
                        </div>
                    </Section>
                    <VersionField
                        name="content.document.catalogVersionId"
                        label={tx("元素目录版本 / Catalog version")}
                        kind="ELEMENT_CATALOG"
                        versions={versions}
                    />
                    <VersionField
                        name="content.document.fixtureVersionId"
                        label={tx("Fixture 版本 / Fixture version")}
                        kind="FIXTURE"
                        versions={versions}
                        optional
                    />
                    <VersionField
                        name="content.document.datasetVersionId"
                        label={tx("数据集版本 / Dataset version")}
                        kind="DATASET"
                        versions={versions}
                        optional
                    />
                    <DatasetBindingsEditor />
                    <Field
                        name="content.document.persistenceCheckpointStepId"
                        label={tx("持久化检查点 / Persistence checkpoint")}
                        choice="checkpoints"
                        optional
                    />
                    <TypeMap
                        name="content.document.initialVariables"
                        label={tx("初始变量类型声明 / Initial variable declarations")}
                    />
                    <small>
                        {tx(
                            "这里只声明类型；实际值在执行时冻结，不写入生成源码 / Types only; values belo" +
                                "ng to execution snapshots.",
                        )}
                    </small>
                    <small>
                        {tx(
                            "准备前只能引用所选数据集和已声明初始变量，不包含未来 Fixture 输出或提取值 / " +
                                "Before prepare: selected data columns and d" +
                                "eclared initial variables only.",
                        )}
                    </small>
                    <JsonField
                        name="content.document.fixtureInput"
                        label={tx("Fixture 输入绑定 / Fixture input bindings")}
                        bindings
                        allowBinding
                    />
                </>
            )}
            <List name="content.document.steps" title={tx("步骤 / Steps")} initial={newStep}>
                {(path, index) => (
                    <StepIndex.Provider value={index}>
                        <StepFields path={path} versions={versions} scope={flow ? "FLOW" : "CASE"} />
                    </StepIndex.Provider>
                )}
            </List>
        </EditorChoices>
    );
}
export function RecordingStepConfiguration({
    step,
    versions,
    onChange,
    bindings,
    recordingPages,
}: {
    step: StepV1;
    versions: VersionOption[];
    preceding: StepV1[];
    onChange: (step: StepV1) => void;
    bindings: string[];
    recordingPages: { before: string[]; after: string[]; network: string[]; sources: NetworkSourcePages };
}) {
    const form = useForm<{ step: object }>({ defaultValues: { step } });
    const { getValues, watch } = form;
    useEffect(() => {
        const subscription = watch(() => onChange(getValues("step") as StepV1));
        return () => subscription.unsubscribe();
    }, [getValues, onChange, watch]);
    return (
        <FormProvider {...form}>
            <StepFields
                path="step"
                versions={versions}
                scope="CASE"
                recordingBindings={bindings}
                recordingPages={recordingPages}
            />
        </FormProvider>
    );
}

function StepFields({
    path,
    versions,
    scope,
    recordingBindings,
    recordingPages,
}: {
    path: string;
    versions: VersionOption[];
    scope: "CASE" | "FLOW";
    recordingBindings?: string[];
    recordingPages?: { before: string[]; after: string[]; network: string[]; sources: NetworkSourcePages };
}) {
    useAppLocale();
    const step = useValue<StepV1>(path),
        set = useSet();
    const defaults = useNetworkDefault(recordingPages?.network);
    if (!step) return null;
    const extraction = (first?: string) => ({
        source: `response:${first ?? "observer"}`,
        pointer: "",
        to: "variable",
        valueType: "string",
        required: true,
    });
    return (
        <>
            {!recordingBindings && <Field name={`${path}.id`} label={tx("步骤 ID / Step ID")} />}
            <ResourceSelectField
                label={tx("动作 / Action")}
                required
                value={step.action}
                onValueChange={(selection) => {
                    const { action: _action, ...rest } = step;
                    const shared = Object.fromEntries(
                        Object.entries(rest).filter(([k]) =>
                            [
                                "id",
                                "critical",
                                "beforeAssertions",
                                "observers",
                                "afterAssertions",
                                "extract",
                                "timeoutMs",
                                "failurePolicy",
                                "pageKey",
                            ].includes(k),
                        ),
                    );
                    set(path, {
                        ...shared,
                        action: selection,
                        ...actionDefaults(selection),
                    });
                }}
            >
                {actions.map((x) => (
                    <ResourceSelectItem value={x} key={x}>
                        {x}
                    </ResourceSelectItem>
                ))}
            </ResourceSelectField>
            <Field name={`${path}.critical`} label={tx("关键步骤 / Critical")} check />
            <Field name={`${path}.timeoutMs`} label={tx("超时 ms / Timeout")} optional number />
            <Field
                name={`${path}.failurePolicy`}
                label={tx("失败策略 / Failure policy")}
                options={["STOP_CASE", "CONTINUE"]}
                optional
            />
            <Field
                name={`${path}.pageKey`}
                label={tx("动作页面 / Action page")}
                choice={!recordingPages && scope === "CASE" ? "pages" : undefined}
                options={scope === "CASE" ? recordingPages?.before : undefined}
                showUnlistedValue={scope === "CASE"}
                optional
                hint={
                    scope === "FLOW"
                        ? tx(
                              "可填写调用方或流程内先前捕获的页面 Key；实际调用时检查词法作用域。流程内部页" +
                                  "面不会泄漏给调用方。 / Caller or preceding flow page ke" +
                                  "y; resolved in the calling case. Flow-local pages do not escape.",
                          )
                        : tx(
                              "省略=原始页面；本步骤捕获的新页面只供之后的断言和步骤使用 / Omitted means or" +
                                  "iginal page; new pages become availab" +
                                  "le after capture.",
                          )
                }
            />
            {["goto", "apiRequest"].includes(step.action) && (
                <Field name={`${path}.path`} label={tx("相对路径 / Origin-relative path")} />
            )}
            {!recordingBindings &&
                ["click", "check", "uncheck", "fill", "press", "selectOption", "upload"].includes(step.action) && (
                    <Field name={`${path}.target`} label={tx("元素 Key / Target")} />
                )}
            {["fill", "press"].includes(step.action) && (
                <Field name={`${path}.value`} label={tx("值 / Value (bindings allowed)")} />
            )}
            {recordingBindings && ["fill", "press", "selectOption"].includes(step.action) && (
                <ResourceSelectField
                    label={tx("从冻结字段绑定 / Bind frozen data field")}
                    value=""
                    onValueChange={(binding) => {
                        if (binding) set(`${path}.value`, binding);
                    }}
                >
                    <ResourceSelectItem value="">{tx("选择字段 / Choose field")}</ResourceSelectItem>
                    {recordingBindings.map((binding) => (
                        <ResourceSelectItem key={binding} value={binding}>
                            {binding}
                        </ResourceSelectItem>
                    ))}
                </ResourceSelectField>
            )}
            {step.action === "selectOption" && (
                <JsonField name={`${path}.value`} label={tx("选项 / String or string array")} allowBinding />
            )}
            {step.action === "upload" && (
                <StringList name={`${path}.value`} label={tx("包内相对文件路径 / Bundle relative files")} />
            )}
            {step.action === "apiRequest" && (
                <>
                    <Field name={`${path}.method`} label={tx("HTTP 方法 / Method")} options={methods} />
                    <JsonField name={`${path}.query`} label={tx("请求查询 / Request query")} allowBinding />
                    <JsonField name={`${path}.headers`} label={tx("请求头 / Request headers")} allowBinding />
                    <JsonField name={`${path}.body`} label={tx("请求体 / Request body")} allowBinding />
                </>
            )}
            {step.action === "callFlow" && (
                <>
                    <VersionField
                        name={`${path}.versionId`}
                        label={tx("固定流程版本 / Pinned flow")}
                        kind="FLOW"
                        versions={versions}
                    />
                    <JsonField name={`${path}.parameters`} label={tx("流程实参 / Flow bindings")} allowBinding />
                </>
            )}
            <AssertionEditor
                name={`${path}.beforeAssertions`}
                title={tx("前置断言 / Before assertions")}
                phase="BEFORE"
                scope={scope}
                network={[]}
                versions={versions}
                editorChoices={!recordingPages}
                pageKeys={recordingPages?.before}
            />
            <List
                name={`${path}.observers`}
                title={tx("监听器 / Observers")}
                initial={() => ({
                    id: "observer_" + crypto.randomUUID().slice(0, 8),
                    method: "GET",
                    path: "/",
                })}
            >
                {(observer) => <ObserverFields path={observer} />}
            </List>
            <List
                name={`${path}.extract`}
                title={tx("变量提取 / Extractions")}
                disableAdd={!defaults.available || defaults.pending}
                prepareAdd={(append) => defaults.apply((first) => append(extraction(first)))}
            >
                {(extract) => (
                    <>
                        <Field
                            name={`${extract}.source`}
                            label={tx("网络来源 / Network source")}
                            showUnlistedValue={!!recordingPages}
                            choice={recordingPages ? undefined : "sources"}
                            options={recordingPages?.sources.both}
                        />
                        <Field name={`${extract}.pointer`} label="JSON Pointer" />
                        <Field name={`${extract}.to`} label={tx("变量名 / Variable name")} />
                        <Field name={`${extract}.valueType`} label={tx("变量类型 / Variable type")} options={types} />
                        <Field name={`${extract}.required`} label={tx("必需 / Required")} check />
                    </>
                )}
            </List>
            {defaults.error && <p role="alert">{defaults.error}</p>}
            <AssertionEditor
                name={`${path}.afterAssertions`}
                title={tx("后置断言 / After assertions")}
                phase="AFTER"
                scope={scope}
                network={recordingPages?.network}
                sourcePages={recordingPages?.sources}
                versions={versions}
                editorChoices={!recordingPages}
                pageKeys={recordingPages?.after}
            />
        </>
    );
}
function ObserverFields({ path }: { path: string }) {
    useAppLocale();
    const o = useValue<ObserverV1>(path),
        set = useSet();
    const window = useValue<{ mode: string } | undefined>(`${path}.window`);
    if (!o) return null;
    const kind = "kind" in o ? String(o.kind) : "network";
    const dialog = kind === "dialog" ? (o as { dialogType: string; handling: string }) : undefined;
    return (
        <>
            <Field name={`${path}.id`} label={tx("监听器 ID / Observer ID")} />
            <ResourceSelectField
                label={tx("监听类型 / Observer kind")}
                required
                value={kind}
                onValueChange={(selection) =>
                    set(path, {
                        id: o.id,
                        ...(selection === "network"
                            ? { method: "GET", path: "/" }
                            : selection === "dialog"
                              ? {
                                    kind: "dialog",
                                    dialogType: "confirm",
                                    message: "",
                                    handling: "dismiss",
                                }
                              : selection === "newPage"
                                ? { kind: "newPage", pageKey: "detail" }
                                : { kind: "download" }),
                    })
                }
            >
                {["network", "dialog", "newPage", "download"].map((k) => (
                    <ResourceSelectItem value={k} key={k}>
                        {k}
                    </ResourceSelectItem>
                ))}
            </ResourceSelectField>
            <Field name={`${path}.timeoutMs`} label={tx("超时 ms / Timeout")} optional number />
            {kind === "network" && (
                <>
                    <Field name={`${path}.method`} label={tx("HTTP 方法 / Method")} options={methods} />
                    <Field name={`${path}.path`} label={tx("精确相对路径 / Exact path")} />
                    <JsonField name={`${path}.queryMatch`} label={tx("查询匹配 / Query match")} allowBinding />
                    <JsonField name={`${path}.bodyMatch`} label={tx("请求体匹配 / Body match")} allowBinding />
                    <Field
                        name={`${path}.retryPolicy`}
                        label={tx("重试策略 / Retry policy")}
                        options={["FORBID", "ALLOW_MATCHING_RETRIES"]}
                        optional
                    />
                    <ResourceSelectField
                        label={tx("观测窗口 / Window")}
                        value={window?.mode ?? ""}
                        onValueChange={(selection) => {
                            set(
                                `${path}.window`,
                                selection === ""
                                    ? undefined
                                    : selection === "FIXED"
                                      ? { mode: "FIXED", durationMs: 1000 }
                                      : { mode: "UNTIL_ACTION_SETTLED", quietMs: 500 },
                            );
                            if (selection !== "FIXED") set(`${path}.expectedCount`, undefined);
                        }}
                    >
                        <ResourceSelectItem value="">{tx("默认 / Default")}</ResourceSelectItem>
                        <ResourceSelectItem value="UNTIL_ACTION_SETTLED">UNTIL_ACTION_SETTLED</ResourceSelectItem>
                        <ResourceSelectItem value="FIXED">FIXED</ResourceSelectItem>
                    </ResourceSelectField>
                    {window?.mode === "FIXED" ? (
                        <>
                            <Field name={`${path}.window.durationMs`} label={tx("窗口时长 ms / Duration")} number />
                            <Field
                                name={`${path}.expectedCount`}
                                label={tx("精确次数 / Exact count")}
                                optional
                                number
                            />
                        </>
                    ) : (
                        window?.mode === "UNTIL_ACTION_SETTLED" && (
                            <Field
                                name={`${path}.window.quietMs`}
                                label={tx("静默时长 ms / Quiet time")}
                                number
                                optional
                            />
                        )
                    )}
                </>
            )}
            {kind === "dialog" && (
                <>
                    <ResourceSelectField
                        label={tx("对话框类型 / Dialog type")}
                        required
                        value={dialog!.dialogType}
                        onValueChange={(selection) => {
                            set(`${path}.dialogType`, selection);
                            if (selection !== "prompt") set(`${path}.promptText`, undefined);
                        }}
                    >
                        {["alert", "beforeunload", "confirm", "prompt"].map((x) => (
                            <ResourceSelectItem value={x} key={x}>
                                {x}
                            </ResourceSelectItem>
                        ))}
                    </ResourceSelectField>
                    <Field name={`${path}.message`} label={tx("精确消息 / Exact message")} />
                    <ResourceSelectField
                        label={tx("处理方式 / Handling")}
                        required
                        value={dialog!.handling}
                        onValueChange={(selection) => {
                            set(`${path}.handling`, selection);
                            if (selection !== "accept") set(`${path}.promptText`, undefined);
                        }}
                    >
                        <ResourceSelectItem value="accept">accept</ResourceSelectItem>
                        <ResourceSelectItem value="dismiss">dismiss</ResourceSelectItem>
                    </ResourceSelectField>
                    {dialog!.dialogType === "prompt" && dialog!.handling === "accept" && (
                        <Field name={`${path}.promptText`} label={tx("Prompt 输入 / Prompt text")} optional />
                    )}
                    <small>
                        {tx("仅接受的 prompt 可填写 promptText / Prompt input only when accepting a prompt.")}
                    </small>
                </>
            )}
            {kind === "newPage" && (
                <>
                    <Field name={`${path}.pageKey`} label={tx("捕获页面 Key / Captured page key")} />
                    <small>
                        {tx("显式词法作用域，无全局活动页切换 / Explicit lexical scope, no implicit active page.")}
                    </small>
                </>
            )}
            {kind === "download" && (
                <small>
                    {tx("下载路径由 Runtime 安全分配，此处不能指定路径 / Runtime owns safe download destinations.")}
                </small>
            )}
        </>
    );
}
