import { CaseStepFlow, type CaseFlowOptions } from "./CaseStepFlow";
import { StepFieldFlow } from "./StepFieldFlow";
import { EditorBindingCombobox, EditorChoices, StepIndex, useNetworkDefault } from "../editor-choices";
import { VersionSelection, useVersionSource } from "../version-selection";
import { useOperationFeedback } from "../../../components/operation-feedback";
/**
 * Case/flow step editor: action parameters, observers, before/after assertions, and dataset/variable bindings. The
 * callFlow action may reference only published flow versions.
 * When flow=true, edit parameter declarations instead of caseKey; version references keep fixed UUIDs.
 */

import { ResourceSelectField, ResourceSelectItem } from "../ResourceSelect";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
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
import { Checkbox, Radio, Section } from "@veriq/ui";
import { Field as FormField, IconButton } from "../../../components";
import { DetailTable } from "../../../components/DetailTable";
import { DataTable, Table, TableStateCell, TableViewport } from "../../../components/table-view";
import { TableActionCell, TableActionHeader } from "../../../components/TableActions";
import { Tooltip } from "../../../components/Tooltip";
import { parseInputJson } from "../../../components/inline-form-validation";
import { formJson } from "../datasets/dataset-import";
import { invalidInlineJson } from "../editor-support";
import { usePrimitiveRows } from "../datasets/row-identity";
import {
    DraftFieldTarget,
    Field,
    JsonField,
    JsonTypeSelect,
    JsonValueControl,
    List,
    ResourceRowAction,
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

function AddDeclarationButton({
    label,
    disabled,
    onClick,
}: {
    label: string;
    disabled?: boolean;
    onClick: () => void;
}) {
    return (
        <IconButton
            tone="ghost"
            aria-label={label}
            tooltip={label}
            disabled={disabled}
            onClick={(event) => {
                const invalid = invalidInlineJson(event.currentTarget.closest("tr"));
                if (invalid) {
                    invalid.focus();
                    return;
                }
                onClick();
            }}
        >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
        </IconButton>
    );
}

function CaseDeclarationTable<Value>({
    title,
    nameLabel,
    valueLabel,
    removeLabel,
    emptyLabel,
    entries,
    renderValue,
    onRemove,
    typeColumn,
    add,
}: {
    title: string;
    nameLabel: string;
    valueLabel: string;
    removeLabel: string;
    emptyLabel: string;
    entries: Record<string, Value>;
    renderValue: (name: string, value: Value) => ReactNode;
    onRemove: (name: string) => void;
    typeColumn?: { label: string; render: (name: string, value: Value) => ReactNode; input: ReactNode };
    add: { name: ReactNode; value: ReactNode; label: string; disabled: boolean; onClick: () => void };
}) {
    const rows = Object.entries(entries);
    return (
        <DataTable label={title}>
            <TableViewport>
                <Table className="vq-case-declaration-table" aria-label={title} appearance="standard">
                    <colgroup>
                        <col />
                        {typeColumn && <col className="vq-case-declaration-type-column" />}
                        <col />
                        <col className="vq-case-declaration-action-column" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th scope="col">{nameLabel}</th>
                            {typeColumn && <th scope="col">{typeColumn.label}</th>}
                            <th scope="col">{valueLabel}</th>
                            <TableActionHeader />
                        </tr>
                    </thead>
                    <tbody>
                        {rows.length === 0 && (
                            <tr>
                                <TableStateCell colSpan={typeColumn ? 4 : 3}>{emptyLabel}</TableStateCell>
                            </tr>
                        )}
                        {rows.map(([name, value]) => (
                            <tr key={name}>
                                <td>
                                    <Tooltip content={name}>
                                        <span className="vq-case-declaration-name">{name}</span>
                                    </Tooltip>
                                </td>
                                {typeColumn && <td>{typeColumn.render(name, value)}</td>}
                                <td>{renderValue(name, value)}</td>
                                <TableActionCell>
                                    <ResourceRowAction
                                        label={`${removeLabel} · ${name}`}
                                        icon="remove"
                                        onClick={() => onRemove(name)}
                                    />
                                </TableActionCell>
                            </tr>
                        ))}
                    </tbody>
                    <tfoot>
                        <tr>
                            <td className="vq-table-row-number" />
                            <td>{add.name}</td>
                            {typeColumn && <td>{typeColumn.input}</td>}
                            <td>{add.value}</td>
                            <TableActionCell>
                                <AddDeclarationButton label={add.label} disabled={add.disabled} onClick={add.onClick} />
                            </TableActionCell>
                        </tr>
                    </tfoot>
                </Table>
            </TableViewport>
        </DataTable>
    );
}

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
        if (!id) return false;
        cancel(name);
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
            return false;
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

function InitialVariablesEditor() {
    const path = "content.document.initialVariables";
    const variables = useValue<Record<string, string> | undefined>(path) ?? {};
    const set = useSet();
    const nameId = useId();
    const [name, setName] = useState("");
    const [type, setType] = useState("string");
    const valid = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !Object.hasOwn(variables, name);
    const title = tx("初始变量类型声明 / Initial variable declarations");
    const typeLabel = tx("变量类型 / Variable type");
    const typeHint = tx("Case initial variable type hint");
    const choices = types.map((option) => (
        <ResourceSelectItem key={option} value={option}>
            {option}
        </ResourceSelectItem>
    ));

    return (
        <Section title={title}>
            <CaseDeclarationTable
                title={title}
                nameLabel={tx("变量名 / Variable name")}
                valueLabel={typeLabel}
                removeLabel={tx("删除变量 / Remove variable")}
                emptyLabel={tx("No initial variables")}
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
                            label={tx("变量名 / Variable name")}
                            hideLabel
                            hint={tx("Case initial variable name hint")}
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
                    label: tx("添加 / Add ") + title,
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

function isJsonObject(value: JsonValue) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function FixtureBooleanInput({
    label,
    value,
    onChange,
}: {
    label: string;
    value: boolean;
    onChange: (value: boolean) => void;
}) {
    const id = useId();
    return (
        <div className="vq-case-fixture-boolean" role="radiogroup" aria-label={label}>
            <label>
                <Radio name={id} value="true" checked={value} onChange={() => onChange(true)} />
                True
            </label>
            <label>
                <Radio name={id} value="false" checked={!value} onChange={() => onChange(false)} />
                False
            </label>
        </div>
    );
}

function FixtureBindingValue({
    label,
    value,
    onChange,
}: {
    label: string;
    value: JsonValue;
    onChange: (value: JsonValue) => void;
}) {
    return (
        <JsonValueControl
            label={label}
            value={value}
            onChange={onChange}
            hideLabel
            hideType
            renderString={(label, value, change) => (
                <EditorBindingCombobox label={label} value={value} onChange={change} />
            )}
            renderBoolean={(label, value, change) => (
                <FixtureBooleanInput label={label} value={value} onChange={change} />
            )}
            renderArray={(label, value, change) => <FixtureArrayEditor label={label} value={value} onChange={change} />}
            renderObject={(label, value, change) => (
                <FixtureObjectEditor label={label} value={value} onChange={change} />
            )}
        />
    );
}

function FixtureMemberValue({
    label,
    value,
    onChange,
}: {
    label: string;
    value: JsonValue;
    onChange: (value: JsonValue) => void;
}) {
    return isJsonObject(value) || Array.isArray(value) ? (
        <FixtureJsonInput label={label} value={value} onChange={onChange} />
    ) : (
        <FixtureBindingValue label={label} value={value} onChange={onChange} />
    );
}

function FixtureJsonInput({
    label,
    value,
    onChange,
}: {
    label: string;
    value: JsonValue;
    onChange: (value: JsonValue) => void;
}) {
    const id = useId();
    const [draft, setDraft] = useState<{ text: string; invalid: boolean }>();

    function update(text: string) {
        const parsed = parseInputJson(text);
        const compound = parsed !== null && typeof parsed === "object";
        try {
            if (compound && !validateSchema("BindingJsonValue", parsed).length) {
                setDraft({ text, invalid: false });
                onChange(formJson(parsed as JsonValue));
                return;
            }
        } catch (error) {
            if (!(error instanceof RangeError)) throw error;
        }
        setDraft({ text, invalid: true });
    }

    return (
        <FormField
            htmlFor={id}
            label={label}
            hideLabel
            invalid={draft?.invalid}
            hint={draft?.invalid ? tx("输入有效的 JSON 对象或数组 / Enter a valid JSON object or array") : undefined}
        >
            <input
                id={id}
                data-resource-inline-json
                value={draft?.text ?? JSON.stringify(value)}
                onChange={(event) => update(event.target.value)}
                onBlur={() => {
                    if (!draft?.invalid) setDraft(undefined);
                }}
                onKeyDown={(event) => {
                    if (event.key !== "Escape" || !draft?.invalid) return;
                    event.stopPropagation();
                    setDraft(undefined);
                }}
            />
        </FormField>
    );
}

function FixtureMemberTable({
    label,
    nameHeading,
    children,
    addRow,
}: {
    label: string;
    nameHeading: string;
    children: ReactNode;
    addRow: ReactNode;
}) {
    return (
        <TableViewport pinEdges={false}>
            <Table className="vq-fixture-member-table" aria-label={label} numberRows={false}>
                <colgroup>
                    <col className="vq-fixture-member-name" />
                    <col className="vq-fixture-member-type" />
                    <col />
                    <col className="vq-fixture-member-action" />
                </colgroup>
                <thead className="vq-visually-hidden">
                    <tr>
                        <th scope="col">{nameHeading}</th>
                        <th scope="col">{tx("字段类型 / Field type")}</th>
                        <th scope="col">{tx("字段值 / Field value")}</th>
                        <TableActionHeader />
                    </tr>
                </thead>
                <tbody>{children}</tbody>
                <tfoot>{addRow}</tfoot>
            </Table>
        </TableViewport>
    );
}

function FixtureMemberRow({
    name,
    label,
    value,
    onChange,
    action,
}: {
    name: ReactNode;
    label: string;
    value: JsonValue;
    onChange: (value: JsonValue) => void;
    action: ReactNode;
}) {
    return (
        <tr>
            <th scope="row">{name}</th>
            <td>
                <JsonTypeSelect label={label} value={value} onChange={onChange} hideLabel nestedJson />
            </td>
            <td>
                <FixtureMemberValue label={label} value={value} onChange={onChange} />
            </td>
            <TableActionCell>{action}</TableActionCell>
        </tr>
    );
}

function FixtureArrayEditor({
    label,
    value,
    onChange,
}: {
    label: string;
    value: JsonValue[];
    onChange: (value: JsonValue[]) => void;
}) {
    const rows = usePrimitiveRows(value.length);
    const [nextValue, setNextValue] = useState<JsonValue>("");
    const valueLabel = tx("字段值 / Field value");
    return (
        <FixtureMemberTable
            label={label}
            nameHeading={tx("Line number")}
            addRow={
                <FixtureMemberRow
                    name={valueLabel + "[" + value.length + "]"}
                    label={label + "[" + value.length + "]"}
                    value={nextValue}
                    onChange={setNextValue}
                    action={
                        <AddDeclarationButton
                            label={tx("添加值 / Add value")}
                            onClick={() => {
                                rows.append();
                                onChange([...value, nextValue]);
                                setNextValue("");
                            }}
                        />
                    }
                />
            }
        >
            {value.map((item, index) => {
                const itemLabel = label + "[" + index + "]";
                return (
                    <FixtureMemberRow
                        key={rows.keys[index]}
                        name={valueLabel + "[" + index + "]"}
                        label={itemLabel}
                        value={item}
                        onChange={(next) =>
                            onChange(value.map((entry, position) => (position === index ? next : entry)))
                        }
                        action={
                            <ResourceRowAction
                                label={tx("删除 / Remove") + " · " + itemLabel}
                                icon="remove"
                                onClick={() => {
                                    rows.remove(index);
                                    onChange(value.filter((_, position) => position !== index));
                                }}
                            />
                        }
                    />
                );
            })}
        </FixtureMemberTable>
    );
}

function availableFixtureName(entries: Record<string, JsonValue>, name: string) {
    return Boolean(name) && !Object.hasOwn(entries, name) && !["__proto__", "constructor", "prototype"].includes(name);
}

function FixtureObjectEditor({
    label,
    value,
    onChange,
}: {
    label: string;
    value: Record<string, JsonValue>;
    onChange: (value: Record<string, JsonValue>) => void;
}) {
    const id = useId();
    const [name, setName] = useState("");
    const [nextValue, setNextValue] = useState<JsonValue>("");
    const valid = availableFixtureName(value, name);
    const nameLabel = tx("字段名 / Field name");
    const nextLabel = tx("{{value0}} 字段值 / Field value", { value0: label });
    return (
        <FixtureMemberTable
            label={label}
            nameHeading={nameLabel}
            addRow={
                <FixtureMemberRow
                    name={
                        <FormField
                            htmlFor={id}
                            label={tx("{{value0}} 字段名 / Field name", { value0: label })}
                            invalid={!!name && !valid}
                            hideLabel
                        >
                            <input
                                id={id}
                                placeholder={nameLabel}
                                value={name}
                                onChange={(event) => setName(event.target.value)}
                            />
                        </FormField>
                    }
                    label={nextLabel}
                    value={nextValue}
                    onChange={setNextValue}
                    action={
                        <AddDeclarationButton
                            label={tx("添加属性 / Add property")}
                            disabled={!valid}
                            onClick={() => {
                                onChange({ ...value, [name]: nextValue });
                                setName("");
                                setNextValue("");
                            }}
                        />
                    }
                />
            }
        >
            {Object.entries(value).map(([key, item]) => {
                const propertyLabel = label + "." + key;
                return (
                    <FixtureMemberRow
                        key={key}
                        name={
                            <Tooltip content={key}>
                                <span className="vq-case-declaration-name">{key}</span>
                            </Tooltip>
                        }
                        label={propertyLabel}
                        value={item}
                        onChange={(next) => onChange({ ...value, [key]: next })}
                        action={
                            <ResourceRowAction
                                label={tx("删除 / Remove") + " · " + propertyLabel}
                                icon="remove"
                                onClick={() => {
                                    const { [key]: _removed, ...remaining } = value;
                                    onChange(remaining);
                                }}
                            />
                        }
                    />
                );
            })}
        </FixtureMemberTable>
    );
}

function FixtureFieldValue(props: Parameters<typeof FixtureBindingValue>[0]) {
    const hintId = useId();
    const { value } = props;
    const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    return (
        <div
            className="vq-field vq-case-fixture-field-value"
            role="group"
            aria-label={props.label}
            aria-describedby={hintId}
        >
            <FixtureBindingValue {...props} />
            <span className="vq-field-hint" id={hintId}>
                {tx(`Case fixture value hint ${kind}`)}
            </span>
        </div>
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
    const checkpoint = !flow && (
        <Field
            name="content.document.persistenceCheckpointStepId"
            label={tx("持久化检查点 / Persistence checkpoint")}
            options={[...new Set(steps.map((step) => step.id).filter((id) => typeof id === "string" && id.length > 0))]}
            selectContentClassName="vq-case-checkpoint-menu"
            showUnlistedValue
            optional
        />
    );
    return (
        <EditorChoices source={source}>
            {flow ? (
                <TypeMap name="content.document.parameters" label={tx("流程参数声明 / Flow parameters")} />
            ) : (
                <fieldset className="vq-case-settings-fields" disabled={caseFlow?.readOnly || caseFlow?.busy}>
                    <Section title={tx("Case settings")}>
                        <div className={caseFlow ? "vq-case-basics" : "vq-fields"}>
                            <Field
                                name="content.document.caseKey"
                                label={tx("用例 Key / Case key")}
                                hint={tx("Use a stable key such as check_profile.")}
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
                    <InitialVariablesEditor />
                    <FixtureBindingsEditor />
                    {!caseFlow && checkpoint}
                </fieldset>
            )}
            {caseFlow && (
                <CaseStepFlow
                    options={caseFlow}
                    checkpoint={checkpoint}
                    source={choiceSource}
                    createStep={newStep}
                    fields={(path, pageKeys) => (
                        <StepFields
                            path={path}
                            versions={versions}
                            scope="CASE"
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

function StepAssertionFlow({
    name,
    phase,
    versions,
}: {
    name: string;
    phase: "BEFORE" | "AFTER";
    versions: VersionOption[];
}) {
    return (
        <StepFieldFlow<AssertionV1>
            name={name}
            title={tx(phase === "BEFORE" ? "前置断言 / Before assertions" : "后置断言 / After assertions")}
            hint={phase === "BEFORE" && <BeforeAssertionHint />}
            schema="AssertionV1"
            create={newAssertion}
            fields={(path) => (
                <AssertionFields
                    path={path}
                    versions={versions}
                    pageKeys={[]}
                    phase={phase}
                    scope="CASE"
                    editorChoices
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
            hint={caseStepForm ? tx("Case step ID hint") : undefined}
        />
    );
    const action = (
        <ResourceSelectField
            label={tx("动作 / Action")}
            required
            hint={caseStepForm ? tx("Case action hint") : undefined}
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
                    {caseStepForm ? tx("Case action " + x) : x}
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
                hint={drawer ? tx("Case step timeout hint") : undefined}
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
                options={drawer ? (drawerPageKeys ?? []) : scope === "CASE" ? recordingPages?.before : undefined}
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
                            <Tooltip content={tx("关键步骤 / Critical")}>
                                <Checkbox
                                    aria-label={tx("关键步骤 / Critical")}
                                    checked={step.critical ?? false}
                                    onChange={(event) => set(`${path}.critical`, event.currentTarget.checked)}
                                />
                            </Tooltip>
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
                    <StepAssertionFlow name={`${path}.beforeAssertions`} phase="BEFORE" versions={versions} />
                    <StepAssertionFlow name={`${path}.afterAssertions`} phase="AFTER" versions={versions} />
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
