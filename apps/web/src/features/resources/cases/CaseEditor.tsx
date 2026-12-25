import { datasetTypeLabel } from "../datasets/field-type";
import { requirePresent } from "@veriq/contracts/required";
import {
    CaseDeclarationTable,
    FixtureBindingValue,
    availableFixtureName,
    BindingField as JsonField,
} from "../BindingFields";
import { CaseStepFlow, type CaseFlowOptions } from "./CaseStepFlow";
import { StepElementKey, StepElementValue } from "./StepActionFields";
import { StepFieldFlow } from "./StepFieldFlow";
import { EditorChoices, StepIndex, useNetworkDefault } from "../editor-choices";
import { VersionSelection, useVersionSource } from "../version-selection";
import { useOperationFeedback } from "../../../components/operation-feedback";
/**
 * Case/flow step editor: action parameters, observers, before/after assertions, and dataset/variable bindings. The
 * callFlow action may reference only published flow versions.
 * When flow=true, edit parameter declarations instead of caseKey; version references keep fixed UUIDs.
 */

import { ResourceSelectField, ResourceSelectItem } from "../ResourceSelect";
import { useEffect, useId, useRef, useState } from "react";
import { FormProvider, useForm, useFormContext } from "react-hook-form";
import { tx, useAppLocale } from "../../../i18n/locale";
import {
    validateSchema,
    type AssertionV1,
    type CaseDslV1,
    type ExtractionV1,
    type JsonValue,
    type StepV1,
    type ObserverV1,
} from "@veriq/contracts";
import { Checkbox, Section } from "@veriq/ui";
import { Field as FormField } from "../../../components";
import { DetailTable } from "../../../components/DetailTable";

import {
    DraftFieldTarget,
    Field,
    JsonTypeSelect,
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
import {
    AssertionEditor,
    AssertionFields,
    BeforeAssertionHint,
    newAssertion,
    type NetworkSourcePages,
} from "../assertions/AssertionEditor";

/**
 * Writes aliases back as whole own keys of an object, preventing dots from being interpreted by the form as nested
 * paths; users can choose only from published versions in the current space.
 */
function DatasetBindingsEditor() {
    const aliasId = useId();
    const path = "content.document.datasetBindings";
    const bindings = useValue<Record<string, string> | undefined>(path) ?? {};
    const [alias, setAlias] = useState("");
    const [version, setVersion] = useState("");
    const [adding, setAdding] = useState(false);
    const aliasValid = !validateSchema("Key", alias).length;
    const duplicateAlias = Object.hasOwn(bindings, alias);
    const set = useSet();
    const { getValues } = useFormContext<{ content: { document: CaseDslV1 } }>();
    const source = useVersionSource();
    const { showFailure } = useOperationFeedback();
    const pending = useRef(new Map<string, AbortController>());
    const { onBindingPendingChange } = source;
    useEffect(() => {
        const requests = pending.current;
        return () => {
            for (const request of requests.values()) request.abort();
            if (requests.size) onBindingPendingChange?.(false);
            requests.clear();
        };
    }, [onBindingPendingChange]);
    function cancel(name: string) {
        pending.current.get(name)?.abort();
        if (pending.current.delete(name)) onBindingPendingChange?.(pending.current.size > 0);
    }
    async function bindVersion(name: string, id: string) {
        if (!id) return false;
        pending.current.get(name)?.abort();
        // Re-selecting or deleting the same dataset alias ends the old read; a late response must not overwrite the
        // new selection, restore a deleted alias, or clear another version's assertion parameters.
        const request = new AbortController();
        pending.current.set(name, request);
        // A new label can already be visible while the form still holds the old identifier and HTTP arguments.
        onBindingPendingChange?.(true);
        const signal = AbortSignal.any([request.signal, source.signal]);
        let selected: Awaited<ReturnType<typeof source.adapter.versionOption>>["content"];
        try {
            selected = (await source.adapter.versionOption(id, signal)).content;
            signal.throwIfAborted();
        } catch (failure) {
            if (!signal.aborted) showFailure(failure instanceof Error ? failure.message : tx("Retry"));
            return false;
        } finally {
            if (pending.current.get(name) === request) {
                pending.current.delete(name);
                onBindingPendingChange?.(pending.current.size > 0);
            }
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
        return true;
    }
    const aliasLabel = tx("新数据集别名 / New dataset alias");
    const versionLabel = tx("命名数据集版本 / Named dataset version");
    const title = tx("命名数据集 / Named datasets");
    return (
        <Section title={title}>
            <CaseDeclarationTable
                title={title}
                nameLabel={aliasLabel}
                valueLabel={versionLabel}
                removeLabel={tx("删除别名 / Remove alias")}
                emptyLabel={tx("No named datasets")}
                entries={bindings}
                renderValue={(name, id) => (
                    <VersionSelection
                        label={versionLabel + " · " + name}
                        kind="DATASET"
                        value={id}
                        required
                        hideLabel
                        onChange={(value) => void bindVersion(name, value)}
                    />
                )}
                onRemove={(name) => {
                    cancel(name);
                    const { [name]: _removed, ...remaining } = getValues(path) ?? {};
                    set(path, remaining);
                }}
                add={{
                    name: (
                        <FormField
                            htmlFor={aliasId}
                            label={aliasLabel}
                            hideLabel
                            hint={tx(duplicateAlias ? "Case dataset alias reserved" : "Case dataset alias format")}
                            invalid={!!alias && (!aliasValid || duplicateAlias)}
                        >
                            <input id={aliasId} value={alias} onChange={(e) => setAlias(e.target.value)} />
                        </FormField>
                    ),
                    value: (
                        <VersionSelection
                            label={versionLabel}
                            kind="DATASET"
                            value={version}
                            hideLabel
                            hint={tx("Case dataset version required to add alias")}
                            onChange={setVersion}
                        />
                    ),
                    label: tx("添加别名 / Add alias"),
                    disabled: adding || !version || !aliasValid || duplicateAlias,
                    onClick: async () => {
                        if (pending.current.has(alias)) return;
                        setAdding(true);
                        try {
                            if (await bindVersion(alias, version)) {
                                setAlias((latest) => (latest === alias ? "" : latest));
                                setVersion((latest) => (latest === version ? "" : latest));
                            }
                        } finally {
                            setAdding(false);
                        }
                    },
                }}
            />
        </Section>
    );
}

export function DeclarationEditor({ parameters }: { parameters?: string }) {
    const path = parameters ? "content.document.parameters" : "content.document.initialVariables";
    const variables = useValue<Record<string, string> | undefined>(path) ?? {};
    const set = useSet();
    const nameId = useId();
    const [name, setName] = useState("");
    const [type, setType] = useState("string");
    const valid =
        (parameters ? !validateSchema("Key", name).length : /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) &&
        !Object.hasOwn(variables, name);
    const title = parameters ?? tx("初始变量类型声明 / Initial variable declarations");
    const nameLabel = tx(parameters ? "Parameter name" : "变量名 / Variable name");
    const typeLabel = tx(parameters ? "Parameter type" : "变量类型 / Variable type");
    const typeHint = tx(parameters ? "Parameter type hint" : "Case initial variable type hint");
    const choices = types.map((option) => (
        <ResourceSelectItem key={option} value={option}>
            {datasetTypeLabel(option)}
        </ResourceSelectItem>
    ));

    return (
        <Section title={title}>
            <CaseDeclarationTable
                title={title}
                nameLabel={nameLabel}
                valueLabel={typeLabel}
                removeLabel={tx(parameters ? "Remove parameter" : "删除变量 / Remove variable")}
                emptyLabel={tx(parameters ? "No parameters" : "No initial variables")}
                entries={variables}
                renderValue={(key, value) => (
                    <ResourceSelectField
                        label={typeLabel + " · " + key}
                        hideLabel
                        value={value}
                        onValueChange={(selection) => set(path, { ...variables, [key]: selection })}
                    >
                        {choices}
                    </ResourceSelectField>
                )}
                onRemove={(key) => {
                    const { [key]: _removed, ...remaining } = variables;
                    set(path, remaining);
                }}
                add={{
                    name: (
                        <FormField
                            htmlFor={nameId}
                            label={nameLabel}
                            hideLabel
                            hint={tx(parameters ? "Catalog key hint" : "Case initial variable name hint")}
                            invalid={!!name && !valid}
                        >
                            <input id={nameId} value={name} onChange={(event) => setName(event.target.value)} />
                        </FormField>
                    ),
                    value: (
                        <ResourceSelectField
                            label={typeLabel}
                            hideLabel
                            hint={typeHint}
                            value={type}
                            onValueChange={setType}
                        >
                            {choices}
                        </ResourceSelectField>
                    ),
                    label: parameters ? tx("Add parameter") : tx("添加 / Add ") + title,
                    disabled: !valid,
                    onClick: () => {
                        set(path, { ...variables, [name]: type });
                        setName("");
                        setType("string");
                    },
                }}
            />
        </Section>
    );
}

function FixtureFieldValue(props: Parameters<typeof FixtureBindingValue>[0]) {
    const hintId = useId();
    const { value } = props;
    const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    return (
        <fieldset className="vq-field vq-case-fixture-field-value" aria-label={props.label} aria-describedby={hintId}>
            <FixtureBindingValue {...props} hideHint />
            <span className="vq-field-hint" id={hintId}>
                {tx(`Case fixture value hint ${kind}`)}
            </span>
        </fieldset>
    );
}

function FixtureBindingsEditor() {
    const path = "content.document.fixtureInput";
    const entries = useValue<Record<string, JsonValue> | undefined>(path) ?? {};
    const set = useSet();
    const fieldId = useId();
    const [name, setName] = useState("");
    const [value, setValue] = useState<JsonValue>("");
    const valid = availableFixtureName(entries, name);
    const title = tx("Fixture 输入绑定 / Fixture input bindings");
    const valueLabel = tx("字段值 / Field value");

    const setEntry = (key: string, next: JsonValue) => set(path, { ...entries, [key]: next });
    return (
        <Section title={title}>
            <p className="vq-case-section-hint">{tx("Case fixture input hint")}</p>
            <div className="vq-case-fixture-bindings">
                <DraftFieldTarget name={path} group>
                    <CaseDeclarationTable
                        title={title}
                        nameLabel={tx("字段名 / Field name")}
                        valueLabel={valueLabel}
                        removeLabel={tx("删除 / Remove")}
                        emptyLabel={tx("No fixture input bindings")}
                        entries={entries}
                        typeColumn={{
                            label: tx("字段类型 / Field type"),
                            render: (key, current) => (
                                <JsonTypeSelect
                                    label={`${title}.${key}`}
                                    value={current}
                                    onChange={(next) => setEntry(key, next)}
                                    hideLabel
                                />
                            ),
                            input: (
                                <JsonTypeSelect
                                    label={valueLabel}
                                    value={value}
                                    hint={tx("Case fixture field type hint")}
                                    onChange={setValue}
                                    hideLabel
                                />
                            ),
                        }}
                        renderValue={(key, current) => (
                            <FixtureBindingValue
                                label={`${title}.${key}`}
                                value={current}
                                onChange={(next) => setEntry(key, next)}
                                hideHint
                            />
                        )}
                        onRemove={(key) => {
                            const { [key]: _removed, ...remaining } = entries;
                            set(path, remaining);
                        }}
                        add={{
                            name: (
                                <FormField
                                    htmlFor={fieldId}
                                    hint={tx("Case fixture field name hint")}
                                    label={tx("{{value0}} 字段名 / Field name", { value0: title })}
                                    hideLabel
                                    invalid={!!name && !valid}
                                >
                                    <input
                                        id={fieldId}
                                        value={name}
                                        onChange={(event) => setName(event.target.value)}
                                    />
                                </FormField>
                            ),
                            value: <FixtureFieldValue label={valueLabel} value={value} onChange={setValue} />,
                            label: tx("添加字段 / Add field"),
                            disabled: !valid,
                            onClick: () => {
                                setEntry(name, value);
                                setName("");
                                setValue("");
                            },
                        }}
                    />
                </DraftFieldTarget>
            </div>
        </Section>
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
const actionDefaults = (action: string, target = "name", file = "files/example.txt") =>
    action === "goto"
        ? { path: "/" }
        : ["click", "check", "uncheck"].includes(action)
          ? { target }
          : ["fill", "press", "selectOption"].includes(action)
            ? { target, value: "" }
            : action === "upload"
              ? { target, value: [file] }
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

function PersistenceCheckpoint({ steps }: { steps: StepV1[] }) {
    const path = "content.document.persistenceCheckpointStepId";
    const kind = useValue<string>("content.document.kind");
    const selected = useValue<string | undefined>(path);
    const set = useSet();
    const ids = new Set(steps.map((step) => step.id).filter((id) => typeof id === "string" && id.length > 0));
    return (
        <DraftFieldTarget name={path} group>
            <ResourceSelectField
                label={tx("持久化检查点 / Persistence checkpoint")}
                hint={tx("Checkpoint guidance")}
                contentClassName="vq-case-checkpoint-menu"
                required={kind === "WRITE"}
                value={selected ?? ""}
                onValueChange={(value) => set(path, value || undefined)}
            >
                <ResourceSelectItem value="">{tx("No persistence checkpoint")}</ResourceSelectItem>
                {selected && !ids.has(selected) && (
                    <ResourceSelectItem value={selected} disabled>
                        {selected} {tx(" · 未在当前作用域声明 / Not declared in this scope")}
                    </ResourceSelectItem>
                )}
                {[...ids].map((id) => (
                    <ResourceSelectItem key={id} value={id}>
                        {id}
                    </ResourceSelectItem>
                ))}
            </ResourceSelectField>
        </DraftFieldTarget>
    );
}

/**
 * Maintains step and variable editing and hints fixture-available columns or fields from the fixed dataset version.
 * Hints show only declared names and never read data-row bodies into the form.
 */
export function CaseEditor({
    versions,
    flow = false,
    caseFlow,
}: {
    versions: VersionOption[];
    flow?: boolean;
    caseFlow?: CaseFlowOptions;
}) {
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
    const choiceSource = (currentSteps: StepV1[]) =>
        JSON.stringify({ fields, variables: initialVariables, steps: currentSteps });
    const source = choiceSource(steps);
    const checkpoint = !flow && <PersistenceCheckpoint steps={steps} />;
    return (
        <EditorChoices source={source}>
            {flow && caseFlow ? (
                <fieldset className="vq-case-settings-fields" disabled={caseFlow.readOnly || caseFlow.busy}>
                    <DeclarationEditor parameters={tx("流程参数声明 / Flow parameters")} />
                </fieldset>
            ) : flow ? (
                <TypeMap name="content.document.parameters" label={tx("流程参数声明 / Flow parameters")} />
            ) : (
                <fieldset className="vq-case-settings-fields" disabled={caseFlow?.readOnly || caseFlow?.busy}>
                    <Section title={tx("Case settings")}>
                        <div className={caseFlow ? "vq-case-basics" : "vq-fields"}>
                            <Field
                                name="content.document.caseKey"
                                uppercase
                                label={tx("用例 Key / Case key")}
                                hint={tx("Use a stable key such as CHECK_PROFILE.")}
                            />
                            <Field
                                name="content.document.title"
                                label={tx("标题 / Title")}
                                hint={tx("Case title hint")}
                            />
                            <Field
                                name="content.document.kind"
                                label={tx("读写类型 / Case kind")}
                                options={["READ", "WRITE"]}
                                hint={tx("Case kind help")}
                            />
                            <Field
                                name="content.document.roleKey"
                                label={tx("业务角色 / Business role")}
                                hint={tx("Use a stable key such as reader.")}
                            />
                        </div>
                    </Section>
                    <Section title={tx("Case pinned resources")}>
                        <div className="vq-case-resource-grid">
                            <VersionField
                                name="content.document.catalogVersionId"
                                label={tx("元素目录版本 / Catalog version")}
                                kind="ELEMENT_CATALOG"
                                versions={versions}
                                showVersionId
                            />
                            <VersionField
                                name="content.document.fixtureVersionId"
                                label={tx("Fixture 版本 / Fixture version")}
                                kind="FIXTURE"
                                versions={versions}
                                showVersionId
                                optional
                            />
                            <VersionField
                                name="content.document.datasetVersionId"
                                label={tx("数据集版本 / Dataset version")}
                                kind="DATASET"
                                versions={versions}
                                showVersionId
                                optional
                            />
                        </div>
                    </Section>
                    <DatasetBindingsEditor />
                    <DeclarationEditor />
                    <FixtureBindingsEditor />
                    {!caseFlow && checkpoint}
                </fieldset>
            )}
            {caseFlow && (
                <CaseStepFlow
                    options={caseFlow}
                    flow={flow}
                    checkpoint={checkpoint}
                    source={choiceSource}
                    createStep={newStep}
                    fields={(path, pageKeys) => (
                        <StepFields
                            path={path}
                            versions={versions}
                            scope={flow ? "FLOW" : "CASE"}
                            caseStepForm={caseFlow.readOnly ? "preview" : "drawer"}
                            drawerPageKeys={pageKeys}
                        />
                    )}
                />
            )}
            {!caseFlow && (
                <List name="content.document.steps" title={tx("步骤 / Steps")} initial={newStep}>
                    {(path, index) => (
                        <StepIndex.Provider value={index}>
                            <StepFields path={path} versions={versions} scope={flow ? "FLOW" : "CASE"} />
                        </StepIndex.Provider>
                    )}
                </List>
            )}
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

const newObserver = (): ObserverV1 => ({
    id: "observer_" + crypto.randomUUID().slice(0, 8),
    method: "GET",
    path: "/",
});

export function StepAssertionFlow({
    scope,
    standalone,
    name,
    phase,
    versions,
}: {
    name: string;
    scope: "CASE" | "FLOW" | "ASSERTION";
    standalone?: CaseFlowOptions;
    phase: "BEFORE" | "AFTER" | "TEMPLATE";
    versions: VersionOption[];
}) {
    return (
        <StepFieldFlow<AssertionV1>
            name={name}
            standalone={standalone}
            title={tx(
                phase === "TEMPLATE"
                    ? "断言 / Assertions"
                    : phase === "BEFORE"
                      ? "前置断言 / Before assertions"
                      : "后置断言 / After assertions",
            )}
            hint={phase === "BEFORE" && <BeforeAssertionHint />}
            schema="AssertionV1"
            create={newAssertion}
            fields={(path) => (
                <AssertionFields
                    path={path}
                    versions={versions}
                    pageKeys={[]}
                    phase={phase}
                    scope={scope}
                    editorChoices={phase !== "TEMPLATE"}
                />
            )}
            itemName={(item) => item.id}
            summary={(item) => (
                <DetailTable
                    label={item.id}
                    fields={[
                        { label: tx("断言 ID / Assertion ID"), identifier: true, value: item.id },
                        { label: tx("断言类型 / Assertion type"), value: item.type },
                        { label: tx("严重性 / Severity"), value: item.severity },
                    ]}
                />
            )}
        />
    );
}

function StepFields({
    path,
    versions,
    scope,
    recordingBindings,
    caseStepForm,
    drawerPageKeys,
    recordingPages,
}: {
    path: string;
    versions: VersionOption[];
    scope: "CASE" | "FLOW";
    caseStepForm?: "drawer" | "preview";
    drawerPageKeys?: string[];
    recordingBindings?: string[];
    recordingPages?: { before: string[]; after: string[]; network: string[]; sources: NetworkSourcePages };
}) {
    useAppLocale();
    const step = useValue<StepV1>(path),
        set = useSet();
    const defaults = useNetworkDefault(recordingPages?.network);
    const criticalHint = useId();
    if (!step) return null;
    const extraction = (first?: string): ExtractionV1 => ({
        source: `response:${first ?? "observer"}`,
        pointer: "",
        to: "variable",
        valueType: "string",
        required: true,
    });
    const drawer = caseStepForm === "drawer";
    const stepId = !recordingBindings && (
        <Field
            name={`${path}.id`}
            label={tx("步骤 ID / Step ID")}
            hint={caseStepForm ? tx(scope === "FLOW" ? "Flow step ID hint" : "Case step ID hint") : undefined}
        />
    );
    const action = (
        <ResourceSelectField
            label={tx("动作 / Action")}
            required
            hint={caseStepForm || recordingBindings ? tx("Case action hint") : undefined}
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
                    ...actionDefaults(
                        selection,
                        drawer ? ("target" in step ? step.target : "") : undefined,
                        drawer ? "" : undefined,
                    ),
                });
            }}
        >
            {actions.map((x) => (
                <ResourceSelectItem value={x} key={x}>
                    {caseStepForm || recordingBindings ? tx("Case action " + x) : x}
                </ResourceSelectItem>
            ))}
        </ResourceSelectField>
    );
    const executionSettings = (
        <>
            {!drawer && <Field name={`${path}.critical`} label={tx("关键步骤 / Critical")} check />}
            <Field
                name={`${path}.timeoutMs`}
                label={tx("超时 ms / Timeout")}
                optional
                number
                hint={drawer || recordingBindings ? tx("Case step timeout hint") : undefined}
            />
            {drawer ? (
                <ResourceSelectField
                    label={tx("失败策略 / Failure policy")}
                    hint={tx("Case step failure policy hint")}
                    value={step.failurePolicy ?? "STOP_CASE"}
                    onValueChange={(value) => set(`${path}.failurePolicy`, value)}
                >
                    <ResourceSelectItem value="STOP_CASE">{tx("Case step stop case")}</ResourceSelectItem>
                    <ResourceSelectItem value="CONTINUE">{tx("Case step continue")}</ResourceSelectItem>
                </ResourceSelectField>
            ) : (
                <Field
                    name={`${path}.failurePolicy`}
                    label={tx("失败策略 / Failure policy")}
                    options={["STOP_CASE", "CONTINUE"]}
                    optional
                />
            )}
        </>
    );
    const actionParameters = (
        <>
            <Field
                name={`${path}.pageKey`}
                label={tx("动作页面 / Action page")}
                choice={!drawer && !recordingPages && scope === "CASE" ? "pages" : undefined}
                options={scope === "CASE" ? (drawer ? (drawerPageKeys ?? []) : recordingPages?.before) : undefined}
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
                <Field
                    name={`${path}.path`}
                    label={tx("相对路径 / Origin-relative path")}
                    hint={
                        drawer
                            ? tx(step.action === "goto" ? "Case step page path hint" : "Case step API path hint")
                            : undefined
                    }
                />
            )}
            {!recordingBindings &&
                ["click", "check", "uncheck", "fill", "press", "selectOption", "upload"].includes(step.action) &&
                (drawer && scope === "CASE" ? (
                    <StepElementKey name={`${path}.target`} />
                ) : (
                    <Field name={`${path}.target`} label={tx("元素 Key / Target")} hint={tx("Step target hint")} />
                ))}
            {!drawer && ["fill", "press"].includes(step.action) && (
                <Field
                    name={`${path}.value`}
                    label={tx("值 / Value (bindings allowed)")}
                    hint={
                        recordingBindings ? tx(step.action === "press" ? "Step key hint" : "Step text hint") : undefined
                    }
                />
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
            {drawer &&
                (step.action === "fill" ||
                    step.action === "press" ||
                    step.action === "selectOption" ||
                    step.action === "upload") && (
                    <StepElementValue key={step.action} name={`${path}.value`} step={step} />
                )}
            {!drawer && step.action === "selectOption" && (
                <JsonField name={`${path}.value`} label={tx("选项 / String or string array")} allowBinding />
            )}
            {!drawer && step.action === "upload" && (
                <StringList name={`${path}.value`} label={tx("包内相对文件路径 / Bundle relative files")} />
            )}
            {step.action === "apiRequest" && (
                <>
                    <Field
                        name={`${path}.method`}
                        label={tx("HTTP 方法 / Method")}
                        hint={tx("Step HTTP method hint")}
                        options={methods}
                    />
                    <JsonField
                        name={`${path}.query`}
                        label={tx("请求查询 / Request query")}
                        hint={tx("Request query hint")}
                        allowBinding
                    />
                    <JsonField
                        name={`${path}.headers`}
                        label={tx("请求头 / Request headers")}
                        hint={tx("Request headers hint")}
                        allowBinding
                    />
                    <JsonField
                        name={`${path}.body`}
                        label={tx("请求体 / Request body")}
                        hint={tx("Request body hint")}
                        allowBinding
                    />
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
                    <JsonField
                        name={`${path}.parameters`}
                        label={tx("流程实参 / Flow bindings")}
                        hint={tx("Flow bindings hint")}
                        allowBinding
                    />
                </>
            )}
        </>
    );
    const beforeAssertions = (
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
    );
    const observers = (
        <List name={`${path}.observers`} title={tx("监听器 / Observers")} initial={newObserver}>
            {(observer) => <ObserverFields path={observer} />}
        </List>
    );
    const extractionFields = (extract: string) => (
        <>
            <Field
                name={`${extract}.source`}
                hint={tx("Network source hint")}
                label={tx("网络来源 / Network source")}
                showUnlistedValue={!!recordingPages}
                choice={recordingPages ? undefined : "sources"}
                options={recordingPages?.sources.both}
            />
            <Field name={`${extract}.pointer`} hint={tx("JSON pointer hint")} label="JSON Pointer" />
            <Field name={`${extract}.to`} hint={tx("Extract variable hint")} label={tx("变量名 / Variable name")} />
            <Field
                name={`${extract}.valueType`}
                hint={tx("Extract type hint")}
                label={tx("变量类型 / Variable type")}
                options={types}
                optionLabel={datasetTypeLabel}
            />
            <Field
                name={`${extract}.required`}
                hint={tx("Extract required hint")}
                label={tx("必需 / Required")}
                check
            />
        </>
    );
    const extractions = (
        <>
            <List
                name={`${path}.extract`}
                title={tx("变量提取 / Extractions")}
                disableAdd={!defaults.available || defaults.pending}
                prepareAdd={(append) => defaults.apply((first) => append(extraction(first)))}
            >
                {extractionFields}
            </List>
            {defaults.error && <p role="alert">{defaults.error}</p>}
        </>
    );
    const afterAssertions = (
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
    );
    if (drawer)
        return (
            <>
                <Section title={tx("Case step basics")}>
                    <div className="vq-fields">
                        <div className="vq-case-step-id-row">
                            {stepId}
                            <div className="vq-field">
                                <label className="vq-check">
                                    <Checkbox
                                        aria-describedby={criticalHint}
                                        checked={step.critical ?? false}
                                        onChange={(event) => set(`${path}.critical`, event.currentTarget.checked)}
                                    />
                                    {tx("关键步骤 / Critical")}
                                </label>
                                <span id={criticalHint} className="vq-field-hint">
                                    {tx("Step critical guidance")}
                                </span>
                            </div>
                        </div>
                        {executionSettings}
                    </div>
                </Section>
                <Section title={tx("Case step action parameters")}>
                    <div className="vq-fields">
                        {action}
                        {actionParameters}
                    </div>
                </Section>
                <Section title={tx("断言 / Assertions")}>
                    <StepAssertionFlow
                        scope={scope}
                        name={`${path}.beforeAssertions`}
                        phase="BEFORE"
                        versions={versions}
                    />
                    <StepAssertionFlow
                        scope={scope}
                        name={`${path}.afterAssertions`}
                        phase="AFTER"
                        versions={versions}
                    />
                </Section>
                <StepFieldFlow<ObserverV1>
                    name={`${path}.observers`}
                    title={tx("监听器 / Observers")}
                    schema="ObserverV1"
                    create={newObserver}
                    fields={(path) => <ObserverFields path={path} />}
                    itemName={(item) => item.id}
                    summary={(item) => (
                        <DetailTable
                            label={item.id}
                            fields={[
                                { label: tx("监听器 ID / Observer ID"), identifier: true, value: item.id },
                                {
                                    label: tx("监听类型 / Observer kind"),
                                    value: "kind" in item ? String(item.kind) : `${item.method} ${item.path}`,
                                },
                            ]}
                        />
                    )}
                />
                <StepFieldFlow<ExtractionV1>
                    name={`${path}.extract`}
                    title={tx("变量提取 / Extractions")}
                    schema="ExtractionV1"
                    create={() => extraction(step.observers?.find((item) => !("kind" in item))?.id)}
                    fields={extractionFields}
                    itemName={(item) => item.to}
                    summary={(item) => (
                        <DetailTable
                            label={item.to}
                            fields={[
                                { label: tx("变量名 / Variable name"), value: item.to },
                                { label: tx("网络来源 / Network source"), value: item.source },
                                { label: "JSON Pointer", value: item.pointer },
                            ]}
                        />
                    )}
                />
            </>
        );
    return (
        <>
            {stepId}
            {action}
            {executionSettings}
            {actionParameters}
            {beforeAssertions}
            {observers}
            {extractions}
            {afterAssertions}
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
            <Field name={`${path}.id`} label={tx("监听器 ID / Observer ID")} hint={tx("Observer identifier hint")} />
            <ResourceSelectField
                label={tx("监听类型 / Observer kind")}
                hint={tx("Observer kind hint")}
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
            <Field
                name={`${path}.timeoutMs`}
                label={tx("超时 ms / Timeout")}
                hint={tx("Observer timeout hint")}
                optional
                number
            />
            {kind === "network" && (
                <>
                    <Field
                        name={`${path}.method`}
                        label={tx("HTTP 方法 / Method")}
                        hint={tx("Step HTTP method hint")}
                        options={methods}
                    />
                    <div className="vq-observer-path">
                        <Field
                            name={`${path}.path`}
                            label={tx("精确相对路径 / Exact path")}
                            hint={tx("Observer path hint")}
                        />
                    </div>
                    <JsonField
                        name={`${path}.queryMatch`}
                        label={tx("查询匹配 / Query match")}
                        hint={tx("Observer query hint")}
                        compact
                        allowBinding
                    />
                    <JsonField
                        name={`${path}.bodyMatch`}
                        label={tx("请求体匹配 / Body match")}
                        hint={tx("Observer body hint")}
                        compact
                        allowBinding
                    />
                    <Field
                        name={`${path}.retryPolicy`}
                        label={tx("重试策略 / Retry policy")}
                        hint={tx("Observer retry hint")}
                        options={["FORBID", "ALLOW_MATCHING_RETRIES"]}
                        optional
                    />
                    <ResourceSelectField
                        label={tx("观测窗口 / Window")}
                        hint={tx("Observer window hint")}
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
                            <Field
                                name={`${path}.window.durationMs`}
                                label={tx("窗口时长 ms / Duration")}
                                hint={tx("Observer duration hint")}
                                number
                            />
                            <Field
                                name={`${path}.expectedCount`}
                                label={tx("精确次数 / Exact count")}
                                hint={tx("Observer count hint")}
                                optional
                                number
                            />
                        </>
                    ) : (
                        window?.mode === "UNTIL_ACTION_SETTLED" && (
                            <Field
                                name={`${path}.window.quietMs`}
                                label={tx("静默时长 ms / Quiet time")}
                                hint={tx("Observer quiet hint")}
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
                        hint={tx("Observer dialog hint")}
                        required
                        value={requirePresent(dialog).dialogType}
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
                    <Field
                        name={`${path}.message`}
                        label={tx("精确消息 / Exact message")}
                        hint={tx("Observer message hint")}
                    />
                    <ResourceSelectField
                        label={tx("处理方式 / Handling")}
                        hint={tx("Observer handling hint")}
                        required
                        value={requirePresent(dialog).handling}
                        onValueChange={(selection) => {
                            set(`${path}.handling`, selection);
                            if (selection !== "accept") set(`${path}.promptText`, undefined);
                        }}
                    >
                        <ResourceSelectItem value="accept">accept</ResourceSelectItem>
                        <ResourceSelectItem value="dismiss">dismiss</ResourceSelectItem>
                    </ResourceSelectField>
                    {requirePresent(dialog).dialogType === "prompt" && requirePresent(dialog).handling === "accept" && (
                        <Field
                            name={`${path}.promptText`}
                            label={tx("Prompt 输入 / Prompt text")}
                            hint={tx("Observer prompt hint")}
                            optional
                        />
                    )}
                </>
            )}
            {kind === "newPage" && (
                <>
                    <Field
                        name={`${path}.pageKey`}
                        label={tx("捕获页面 Key / Captured page key")}
                        hint={tx("Captured page hint")}
                    />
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
