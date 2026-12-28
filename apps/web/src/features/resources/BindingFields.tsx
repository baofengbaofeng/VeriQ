import {
    createContext,
    useContext,
    useId,
    useLayoutEffect,
    useRef,
    useState,
    type ReactNode,
    type ComponentProps,
    type Ref,
} from "react";
import { type JsonValue, validateSchema } from "@veriq/contracts";
import { Radio } from "@veriq/ui";
import { AddIcon } from "../../components/Button";
import { Field as FormField, IconButton } from "../../components";
import { DataTable, Table, TableStateCell, TableViewport } from "../../components/table-view";
import { TableActionCell, TableActionHeader } from "../../components/TableActions";
import { Tooltip } from "../../components/Tooltip";
import { parseInputJson } from "../../components/inline-form-validation";
import { tx } from "../../i18n/locale";
import { formJson } from "./datasets/dataset-import";
import { usePrimitiveRows } from "./datasets/row-identity";
import { invalidInlineJson } from "./editor-support";
import { EditorBindingCombobox } from "./editor-choices";
import {
    DraftFieldTarget,
    JsonField,
    JsonTypeSelect,
    JsonValueControl,
    ResourceRowAction,
    useValue,
    useSet,
} from "./fields";

export const BoundedFields = createContext(false);
const BindingMode = createContext(true);

// Keep the recording and embedded editors on their own submission paths.
export function BindingField(props: ComponentProps<typeof JsonField>) {
    const bounded = useContext(BoundedFields);
    return bounded ? <TypedField {...props} /> : <JsonField {...props} />;
}

function TypedField({ name, label, allowBinding, hint }: ComponentProps<typeof JsonField>) {
    const current = useValue<JsonValue | undefined>(name);
    const value = current === undefined ? {} : current;
    const set = useSet();
    const change = (next: JsonValue) => set(name, next);
    return (
        <DraftFieldTarget name={name} group>
            <div
                className="vq-value vq-case-fixture-bindings vq-typed-field"
                data-scalar={typeof value !== "object" || undefined}
            >
                <JsonTypeSelect label={label} compactLabel={label} value={value} onChange={change} hint={hint} />
                <BindingMode.Provider value={!!allowBinding}>
                    <FixtureBindingValue label={label} value={value} onChange={change} />
                </BindingMode.Provider>
            </div>
        </DraftFieldTarget>
    );
}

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
            <AddIcon />
        </IconButton>
    );
}

// Adding disables the submit button and removing unmounts the focused control.
// The entry row stays mounted, including when the last member is removed.
function useEntryRow() {
    const ref = useRef<HTMLTableSectionElement>(null);
    const pending = useRef(false);
    const focus = () => {
        pending.current = true;
    };
    useLayoutEffect(() => {
        if (!pending.current) return;
        pending.current = false;
        const target = ref.current?.querySelector<HTMLElement>('input:not([disabled]), button[role="combobox"]');
        target?.focus({ preventScroll: true });
        target?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    return { ref, focus };
}

export function CaseDeclarationTable<Value>({
    title,
    nameLabel,
    valueLabel,
    removeLabel,
    emptyLabel,
    entries,
    rowKey,
    renderName,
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
    rowKey?: (name: string) => string;
    renderName?: (name: string) => ReactNode;
    renderValue: (name: string, value: Value) => ReactNode;
    onRemove: (name: string) => void;
    typeColumn?: { label: string; render: (name: string, value: Value) => ReactNode; input: ReactNode };
    add: { name: ReactNode; value: ReactNode; label: string; disabled: boolean; onClick: () => void };
}) {
    const rows = Object.entries(entries);
    const entry = useEntryRow();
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
                            <tr key={rowKey?.(name) ?? name}>
                                <td>
                                    {renderName ? (
                                        renderName(name)
                                    ) : (
                                        <Tooltip focusable content={name}>
                                            <span className="vq-case-declaration-name">{name}</span>
                                        </Tooltip>
                                    )}
                                </td>
                                {typeColumn && <td>{typeColumn.render(name, value)}</td>}
                                <td>{renderValue(name, value)}</td>
                                <TableActionCell>
                                    <ResourceRowAction
                                        label={`${removeLabel} · ${name}`}
                                        icon="remove"
                                        onClick={() => {
                                            onRemove(name);
                                            entry.focus();
                                        }}
                                    />
                                </TableActionCell>
                            </tr>
                        ))}
                    </tbody>
                    <tfoot ref={entry.ref}>
                        <tr>
                            <td className="vq-table-row-number" />
                            <td>{add.name}</td>
                            {typeColumn && <td>{typeColumn.input}</td>}
                            <td>{add.value}</td>
                            <TableActionCell>
                                <AddDeclarationButton
                                    label={add.label}
                                    disabled={add.disabled}
                                    onClick={() => {
                                        add.onClick();
                                        entry.focus();
                                    }}
                                />
                            </TableActionCell>
                        </tr>
                    </tfoot>
                </Table>
            </TableViewport>
        </DataTable>
    );
}

function isJsonObject(value: JsonValue) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function FixtureBooleanInput({
    label,
    value,
    onChange,
    hideHint,
}: {
    label: string;
    value: boolean;
    onChange: (value: boolean) => void;
    hideHint: boolean;
}) {
    const id = useId();
    const hintId = hideHint ? undefined : `${id}-hint`;
    return (
        <div className="vq-case-fixture-boolean" role="radiogroup" aria-label={label}>
            <label htmlFor={id + "-true"}>
                <Radio
                    aria-describedby={hintId}
                    id={id + "-true"}
                    name={id}
                    value="true"
                    checked={value}
                    onChange={() => onChange(true)}
                />
                True
            </label>
            <label htmlFor={id + "-false"}>
                <Radio
                    aria-describedby={hintId}
                    id={id + "-false"}
                    name={id}
                    value="false"
                    checked={!value}
                    onChange={() => onChange(false)}
                />
                False
            </label>
            {hintId && (
                <small id={hintId} className="vq-field-hint">
                    {tx("Case fixture value hint boolean")}
                </small>
            )}
        </div>
    );
}

export function FixtureBindingValue({
    label,
    value,
    onChange,
    hideHint = false,
}: {
    label: string;
    value: JsonValue;
    onChange: (value: JsonValue) => void;
    hideHint?: boolean;
}) {
    const bindings = useContext(BindingMode);
    return (
        <JsonValueControl
            label={label}
            value={value}
            onChange={onChange}
            hideLabel
            hideType
            hint={hideHint ? undefined : tx("Binding number hint")}
            declaredType={typeof value === "number" ? "number" : undefined}
            renderString={
                bindings
                    ? (label, value, change) => (
                          <EditorBindingCombobox label={label} value={value} onChange={change} hideHint={hideHint} />
                      )
                    : undefined
            }
            renderBoolean={(label, value, change) => (
                <FixtureBooleanInput label={label} value={value} onChange={change} hideHint={hideHint} />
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
        <InlineJsonInput label={label} value={value} onChange={onChange} />
    ) : (
        <FixtureBindingValue label={label} value={value} onChange={onChange} />
    );
}

export function InlineJsonInput({
    label,
    showLabel = false,
    value,
    onChange,
    schema,
}: {
    label: string;
    showLabel?: boolean;
    value: JsonValue;
    onChange: (value: JsonValue) => void;
    schema?: "JsonSchema" | "JsonValue";
}) {
    const binding = useContext(BindingMode);
    const id = useId();
    const [draft, setDraft] = useState<{ text: string; invalid: boolean }>();

    function update(text: string) {
        const parsed = parseInputJson(text);
        const compound = parsed !== null && typeof parsed === "object";
        try {
            if (compound && !validateSchema(schema ?? (binding ? "BindingJsonValue" : "JsonValue"), parsed).length) {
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
            hideLabel={!showLabel}
            invalid={draft?.invalid}
            hint={
                draft?.invalid
                    ? schema === "JsonSchema"
                        ? tx("Schema object required")
                        : tx("输入有效的 JSON 对象或数组 / Enter a valid JSON object or array")
                    : tx(schema === "JsonSchema" ? "Inline schema hint" : "Inline JSON hint")
            }
        >
            <input
                id={id}
                data-resource-inline-json
                data-vq-local-escape={draft?.invalid ? "" : undefined}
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
    entryRef,
}: {
    label: string;
    nameHeading: string;
    children: ReactNode;
    addRow: ReactNode;
    entryRef: Ref<HTMLTableSectionElement>;
}) {
    return (
        <TableViewport pinEdges={false}>
            <Table className="vq-fixture-member-table" aria-label={label} numberRows={false}>
                <colgroup>
                    <col className="vq-fixture-member-name" />
                    <col className="vq-fixture-member-type" />
                    <col />
                </colgroup>
                <thead className="vq-visually-hidden">
                    <tr>
                        <th scope="col">{nameHeading}</th>
                        <th scope="col">{tx("字段类型 / Field type")}</th>
                        <th scope="col">{tx("字段值 / Field value")}</th>
                    </tr>
                </thead>
                <tbody>{children}</tbody>
                <tfoot ref={entryRef}>{addRow}</tfoot>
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
                <JsonTypeSelect
                    label={label}
                    value={value}
                    onChange={onChange}
                    hideLabel
                    nestedJson
                    hint={tx("Binding type hint")}
                />
            </td>
            <td>
                <div className="vq-fixture-member-entry">
                    <FixtureMemberValue label={label} value={value} onChange={onChange} />
                    {action}
                </div>
            </td>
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
    const entry = useEntryRow();
    const [nextValue, setNextValue] = useState<JsonValue>("");
    const valueLabel = tx("字段值 / Field value");
    return (
        <FixtureMemberTable
            entryRef={entry.ref}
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
                                entry.focus();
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
                                    entry.focus();
                                }}
                            />
                        }
                    />
                );
            })}
        </FixtureMemberTable>
    );
}

export function availableFixtureName(entries: Record<string, JsonValue>, name: string) {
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
    const entry = useEntryRow();
    const nameLabel = tx("字段名 / Field name");
    const nextLabel = tx("{{value0}} 字段值 / Field value", { value0: label });
    return (
        <FixtureMemberTable
            entryRef={entry.ref}
            label={label}
            nameHeading={nameLabel}
            addRow={
                <FixtureMemberRow
                    name={
                        <FormField
                            htmlFor={id}
                            label={tx("{{value0}} 字段名 / Field name", { value0: label })}
                            invalid={!!name && !valid}
                            hint={tx("Binding name hint")}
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
                                entry.focus();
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
                            <Tooltip focusable content={key}>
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
                                    entry.focus();
                                }}
                            />
                        }
                    />
                );
            })}
        </FixtureMemberTable>
    );
}
