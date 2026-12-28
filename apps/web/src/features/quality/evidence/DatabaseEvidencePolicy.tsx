import type { PlatformComponents } from "@veriq/contracts";
import { useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button, IconButton } from "../../../components/Button";
import { FormDialog } from "../../../components/FormDialog";
import { Input, Select, SelectItem } from "../../../components";
import { TableActionCell, TableActionHeader } from "../../../components/TableActions";
import { DataTable, Table, TableStateCell, TableViewport } from "../../../components/table-view";
import { Tooltip } from "../../../components/Tooltip";
import { tx } from "../../../i18n/locale";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { ConnectionInput } from "./ConnectionFields";

export type DatabasePolicy = Pick<
    PlatformComponents["schemas"]["EvidenceConnectionDatabaseSettings"],
    "objects" | "rules"
>;
type EvidenceObject = DatabasePolicy["objects"][number];
type Rule = DatabasePolicy["rules"][number];
type Panel =
    | { kind: "object" }
    | { kind: "remove"; object: EvidenceObject }
    | { kind: "rules"; object: EvidenceObject };

const identifier = "[A-Za-z_][A-Za-z0-9_]{0,62}";
const fieldList = `${identifier}( *, *${identifier})*`;
const objectFields = [
    {
        name: "name",
        label: "Table or collection",
        hint: "Enter one exact table or collection name.",
        required: true,
        pattern: identifier,
    },
    {
        name: "key",
        label: "Correlation field",
        hint: "Enter the field used to match the execution identifier.",
        required: true,
        pattern: identifier,
    },
    {
        name: "fields",
        label: "Returned fields",
        hint: "Separate approved field names with commas.",
        required: true,
        pattern: fieldList,
    },
    {
        name: "maskedFields",
        label: "Masked fields",
        hint: "List returned fields whose values must be hidden.",
        pattern: fieldList,
    },
    {
        name: "tenantField",
        label: "Tenant field",
        hint: "Set both tenant fields to restrict every read to one tenant.",
        pattern: identifier,
    },
    {
        name: "tenantValue",
        label: "Tenant value",
        hint: "Enter the exact tenant value for this object.",
        pattern: String.raw`.*\S.*`,
        maxLength: 128,
    },
] as const;
const objectColumns = [...objectFields.map((field) => field.label), "Verification rules"];
const ruleFields = ["name", "object", "field", "expected"] as const;
const ruleColumns = ["Rule name", "Rule object", "Rule field", "Expected value"];

// Saving can change a row's key, so return to the newly mounted cell by its new name.
function useCellReturn() {
    const pending = useRef<{ name: string; column: string }>();
    return {
        remember(name: string, column: string) {
            pending.current = { name, column };
        },
        ref(name: string, column: string) {
            return (cell: HTMLTableCellElement | null) => {
                if (cell && pending.current?.name === name && pending.current.column === column) {
                    pending.current = undefined;
                    cell.focus();
                }
            };
        },
    };
}

function EditableCell({
    children,
    edit,
    cellRef,
    pinned,
}: {
    children: ReactNode;
    edit: () => void;
    cellRef: (cell: HTMLTableCellElement | null) => void;
    pinned?: boolean;
}) {
    const label = useRef<HTMLSpanElement>(null);
    const [showName, setShowName] = useState(false);
    const cell = (
        <td
            // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users can edit the cell with Enter or F2.
            tabIndex={0}
            ref={cellRef}
            onDoubleClick={edit}
            onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === "F2") {
                    event.preventDefault();
                    edit();
                }
            }}
        >
            {pinned ? (
                <span className="vq-evidence-policy-name" ref={label}>
                    {children}
                </span>
            ) : (
                children
            )}
        </td>
    );
    if (!pinned) return cell;
    return (
        <Tooltip
            focusable
            disableHoverableContent
            content={children}
            open={showName}
            onOpenChange={(open) => {
                const text = label.current;
                setShowName(open && !!text && text.scrollWidth > text.clientWidth);
            }}
        >
            {cell}
        </Tooltip>
    );
}

function useCellFocus(id: string, column?: string) {
    useLayoutEffect(() => {
        if (!column) return;
        const control = document.getElementById(`${id}-${column}`);
        control?.focus();
        if (control instanceof HTMLInputElement) control.select();
    }, [id, column]);
}

function PolicyTable({
    title,
    columns,
    empty,
    entryRow,
    children,
}: {
    title: string;
    columns: string[];
    empty?: string;
    entryRow?: ReactNode;
    children: ReactNode[];
}) {
    return (
        <DataTable label={title}>
            <TableViewport as="section" className="vq-evidence-policy-scroll" tabIndex={0} aria-label={title}>
                <Table aria-label={title} appearance="standard">
                    <thead>
                        <tr>
                            {columns.map((column) => (
                                <th
                                    key={column}
                                    scope="col"
                                    className={
                                        column === "Verification rules" ? "vq-table-center vq-table-compact" : undefined
                                    }
                                >
                                    {tx(column)}
                                </th>
                            ))}
                            <TableActionHeader />
                        </tr>
                    </thead>
                    <tbody>
                        {children.length || entryRow ? (
                            children
                        ) : (
                            <tr>
                                <TableStateCell colSpan={columns.length + 1}>{empty && tx(empty)}</TableStateCell>
                            </tr>
                        )}
                        {entryRow}
                    </tbody>
                </Table>
            </TableViewport>
        </DataTable>
    );
}

function DeleteAction({ label, onClick }: { label: string; onClick: () => void }) {
    return (
        <TableActionCell>
            <IconButton tone="danger" aria-label={label} tooltip={label} onClick={onClick}>
                <svg
                    aria-hidden="true"
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                >
                    <path d="M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13M10 11v5m4-5v5" />
                </svg>
            </IconButton>
        </TableActionCell>
    );
}

function AddIcon() {
    return (
        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none">
            <path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
    );
}

function FormActions({ cancel }: { cancel: () => void }) {
    return (
        <div className="vq-workspace-form-actions">
            <Button tone="secondary" onClick={cancel}>
                {tx("Cancel")}
            </Button>
            <Button type="submit">{tx("Save")}</Button>
        </div>
    );
}

function invalidate(form: HTMLFormElement, name: string, message: string) {
    const field = form.elements.namedItem(name);
    if (field instanceof HTMLInputElement) {
        // Move focus before inline validation marks the field. Focusing it afterwards clears the mark.
        field.focus();
        field.setCustomValidity(tx(message));
        field.reportValidity();
    }
}

function clearErrors(form: HTMLFormElement | null) {
    if (!form) return;
    for (const control of form.elements) {
        if (control instanceof HTMLInputElement && control.validity.customError) control.setCustomValidity("");
    }
}

function ObjectEditor({
    initial,
    column,
    policy,
    save,
    cancel,
    count,
}: {
    initial?: EvidenceObject;
    column?: string;
    policy: DatabasePolicy;
    save: (object: EvidenceObject) => void;
    cancel: () => void;
    count?: number;
}) {
    const id = useId();
    useCellFocus(id, column);
    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        event.stopPropagation();
        const form = event.currentTarget;
        const data = new FormData(form);
        const text = (name: string) => String(data.get(name) ?? "").trim();
        const names = (name: string) =>
            text(name)
                .split(",")
                .map((field) => field.trim())
                .filter(Boolean);
        const name = text("name"),
            fields = names("fields"),
            maskedFields = names("maskedFields"),
            tenantField = text("tenantField"),
            tenantValue = text("tenantValue");
        if (policy.objects.some((obj) => obj !== initial && obj.name === name))
            return invalidate(form, "name", "This object already exists.");
        if (fields.length > 32 || new Set(fields.map((v) => v.toLowerCase())).size !== fields.length)
            return invalidate(form, "fields", "Enter up to 32 distinct returned fields.");
        if (maskedFields.some((v) => !fields.includes(v)) || new Set(maskedFields).size !== maskedFields.length)
            return invalidate(form, "maskedFields", "Choose distinct masked fields from the returned fields.");
        if (!!tenantField !== !!tenantValue)
            return invalidate(
                form,
                tenantField ? "tenantValue" : "tenantField",
                "Set both tenant fields to restrict every read to one tenant.",
            );
        if (
            initial &&
            policy.rules.some(
                (r) => r.object === initial.name && (!fields.includes(r.field) || maskedFields.includes(r.field)),
            )
        )
            return invalidate(form, "fields", "Keep fields used by verification rules available and unmasked.");
        save({
            name,
            key: text("key"),
            fields,
            ...(maskedFields.length ? { maskedFields } : {}),
            ...(tenantField ? { tenantField, tenantValue } : {}),
        });
    }
    if (initial) {
        return (
            <>
                {objectFields.map(({ name, label, hint: _hint, ...constraints }) => {
                    const value = initial[name];
                    return (
                        <td key={name}>
                            <Input
                                {...constraints}
                                id={`${id}-${name}`}
                                form={id}
                                name={name}
                                aria-label={tx(label)}
                                defaultValue={Array.isArray(value) ? value.join(", ") : value}
                                onChange={(event) => clearErrors(event.currentTarget.form)}
                            />
                        </td>
                    );
                })}
                <td>{count}</td>
                <TableActionCell>
                    <IconButton
                        type="submit"
                        form={id}
                        tone="primary"
                        aria-label={tx("Save evidence object")}
                        tooltip={tx("Save evidence object")}
                    >
                        <svg aria-hidden="true" width="16" height="16">
                            <use href={`${icons}#check`} />
                        </svg>
                    </IconButton>
                    <IconButton onClick={cancel} aria-label={tx("Cancel")} tooltip={tx("Cancel")}>
                        <svg aria-hidden="true" width="16" height="16">
                            <use href={`${icons}#close`} />
                        </svg>
                    </IconButton>
                    {createPortal(<form id={id} onSubmit={submit} />, document.body)}
                </TableActionCell>
            </>
        );
    }
    return (
        <form
            className="vq-database-policy-form"
            onSubmit={submit}
            onInput={(event) => clearErrors(event.currentTarget)}
        >
            {objectFields.map(({ name, ...props }) => (
                <ConnectionInput key={name} name={name} {...props} />
            ))}
            <FormActions cancel={cancel} />
        </form>
    );
}

/**
 * Inputs in separate cells belong to this row's form, including when Enter submits it.
 */
function RuleEditorCells({
    object,
    objects,
    column,
    initial,
    rules,
    nameRef,
    save,
    cancel,
}: {
    object: EvidenceObject;
    objects: EvidenceObject[];
    column?: string;
    initial?: Rule;
    rules: Rule[];
    nameRef?: (input: HTMLInputElement | null) => void;
    save: (rule: Rule) => void;
    cancel?: () => void;
}) {
    const id = useId();
    useCellFocus(id, column);
    const [target, setTarget] = useState(object);
    const fields = target.fields.filter((field) => !target.maskedFields?.includes(field));
    const [field, setField] = useState(initial?.field ?? fields[0] ?? "");
    const blocked = !fields.length || (!initial && rules.length >= 32);
    const submitLabel = tx(initial ? "Save verification rule" : "Add verification rule");

    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        event.stopPropagation();
        if (blocked || !fields.includes(field)) return;
        const form = event.currentTarget;
        const data = new FormData(form);
        const name = String(data.get("name") ?? "").trim();
        if (rules.some((rule) => rule !== initial && rule.name === name)) {
            invalidate(form, "name", "This rule name already exists.");
            return;
        }
        save({ name, object: target.name, field, expected: String(data.get("expected") ?? "").trim() });
        if (!initial) {
            form.reset();
            setField(fields[0]);
        }
    }

    return (
        <>
            <td>
                <Input
                    ref={nameRef}
                    form={id}
                    name="name"
                    aria-label={tx("Rule name")}
                    required
                    maxLength={100}
                    pattern={String.raw`.*\S.*`}
                    defaultValue={initial?.name}
                    disabled={blocked}
                    id={`${id}-name`}
                    onChange={(event) => event.currentTarget.setCustomValidity("")}
                />
            </td>
            <td>
                {initial ? (
                    <Select
                        id={`${id}-object`}
                        aria-label={tx("Rule object")}
                        value={target.name}
                        onValueChange={(name) => {
                            const next = objects.find((entry) => entry.name === name);
                            if (!next) return;
                            setTarget(next);
                            if (!next.fields.includes(field) || next.maskedFields?.includes(field)) setField("");
                        }}
                        escapeClosesSelectOnly
                    >
                        {objects.map((entry) => (
                            <SelectItem
                                key={entry.name}
                                value={entry.name}
                                disabled={entry.fields.every((f) => entry.maskedFields?.includes(f))}
                            >
                                {entry.name}
                            </SelectItem>
                        ))}
                    </Select>
                ) : (
                    object.name
                )}
            </td>
            <td>
                <Select
                    id={`${id}-field`}
                    placeholder={tx("Rule field")}
                    aria-label={tx("Rule field")}
                    value={field}
                    onValueChange={setField}
                    disabled={blocked}
                    escapeClosesSelectOnly
                >
                    {fields.map((option) => (
                        <SelectItem key={option} value={option}>
                            {option}
                        </SelectItem>
                    ))}
                </Select>
            </td>
            <td>
                <Input
                    form={id}
                    id={`${id}-expected`}
                    name="expected"
                    aria-label={tx("Expected value")}
                    required
                    maxLength={256}
                    pattern={String.raw`.*\S.*`}
                    defaultValue={initial?.expected}
                    disabled={blocked}
                />
            </td>
            <TableActionCell>
                <form id={id} onSubmit={submit}>
                    <IconButton
                        type="submit"
                        tone="primary"
                        disabled={blocked || !fields.includes(field)}
                        tooltip={submitLabel}
                        aria-label={submitLabel}
                    >
                        <svg aria-hidden="true" width="16" height="16">
                            <use href={`${icons}#check`} />
                        </svg>
                    </IconButton>
                    {cancel && (
                        <IconButton onClick={cancel} aria-label={tx("Cancel")} tooltip={tx("Cancel")}>
                            <svg aria-hidden="true" width="16" height="16">
                                <use href={`${icons}#close`} />
                            </svg>
                        </IconButton>
                    )}
                </form>
            </TableActionCell>
        </>
    );
}

function RuleTable({
    objects,
    object,
    rules,
    onChange,
}: {
    object: EvidenceObject;
    rules: Rule[];
    objects: EvidenceObject[];
    onChange: (rules: Rule[]) => void;
}) {
    const [editing, setEditing] = useState<{ rule: Rule; column: string }>();
    const focus = useCellReturn();
    const returnToEntry = useRef(false);
    function focusEntry(input: HTMLInputElement | null) {
        if (!input || !returnToEntry.current) return;
        returnToEntry.current = false;
        // Deleting can re-enable the entry row. Moving a rule at capacity leaves only the viewport available.
        const target = input.disabled ? input.closest("section") : input;
        target?.focus();
    }
    return (
        <PolicyTable
            title={tx("Verification rules")}
            columns={ruleColumns}
            entryRow={
                <tr>
                    <RuleEditorCells
                        objects={objects}
                        object={object}
                        rules={rules}
                        nameRef={focusEntry}
                        save={(rule) => onChange([...rules, rule])}
                    />
                </tr>
            }
        >
            {rules
                .filter((rule) => rule.object === object.name)
                .map((rule) => (
                    <tr key={rule.name}>
                        {rule === editing?.rule ? (
                            <RuleEditorCells
                                object={object}
                                objects={objects}
                                column={editing.column}
                                initial={rule}
                                rules={rules}
                                cancel={() => {
                                    focus.remember(rule.name, editing.column);
                                    setEditing(undefined);
                                }}
                                save={(updated) => {
                                    if (updated.object === object.name) focus.remember(updated.name, editing.column);
                                    else returnToEntry.current = true;
                                    onChange(rules.map((entry) => (entry === rule ? updated : entry)));
                                    setEditing(undefined);
                                }}
                            />
                        ) : (
                            <>
                                {ruleFields.map((column) => (
                                    <EditableCell
                                        key={column}
                                        pinned={column === "name"}
                                        cellRef={focus.ref(rule.name, column)}
                                        edit={() => !editing && setEditing({ rule, column })}
                                    >
                                        {rule[column]}
                                    </EditableCell>
                                ))}
                                <DeleteAction
                                    label={`${tx("Remove rule")} · ${rule.name}`}
                                    onClick={() => {
                                        returnToEntry.current = true;
                                        onChange(rules.filter((entry) => entry !== rule));
                                    }}
                                />
                            </>
                        )}
                    </tr>
                ))}
        </PolicyTable>
    );
}

export function DatabaseEvidencePolicy({
    value,
    onChange,
    missingObject,
    onEditingChange,
}: {
    value: DatabasePolicy;
    onChange: (value: DatabasePolicy) => void;
    missingObject: boolean;
    onEditingChange: (editing: boolean) => void;
}) {
    const [panel, setPanel] = useState<Panel>();
    const { objects, rules } = value;
    const addObject = useRef<HTMLButtonElement>(null);
    const lastRules = useRef<HTMLButtonElement>(null);
    const [editing, setEditing] = useState<{ object: EvidenceObject; column: string }>();
    const focus = useCellReturn();
    function finishEditing(name: string) {
        if (editing) focus.remember(name, editing.column);
        setEditing(undefined);
        onEditingChange(false);
    }
    const close = () => setPanel(undefined);
    const rulesFor = (name: string) => rules.filter((rule) => rule.object === name);
    const title =
        panel?.kind === "object"
            ? "Add evidence object"
            : panel?.kind === "remove"
              ? "Remove object"
              : "Verification rules";
    const description =
        panel?.kind === "object"
            ? tx("Choose the fields available as evidence for this object.")
            : panel?.kind === "remove"
              ? tx("Remove {{name}} and its verification rules from this connection?", { name: panel.object.name })
              : panel
                ? tx("Manage the verification rules for {{name}}.", { name: panel.object.name })
                : "";
    return (
        <>
            <section className="vq-database-policy-table">
                <div className="vq-database-policy-heading">
                    <strong>{tx("Evidence objects")}</strong>
                    <IconButton
                        ref={addObject}
                        data-add-evidence-object
                        aria-label={tx("Add evidence object")}
                        tooltip={tx("Add evidence object")}
                        tone="ghost"
                        disabled={objects.length >= 16}
                        onClick={() => setPanel({ kind: "object" })}
                    >
                        <AddIcon />
                    </IconButton>
                </div>
                {missingObject && <p role="alert">{tx("Add at least one evidence object.")}</p>}
                <PolicyTable title={tx("Evidence objects")} columns={objectColumns} empty="No evidence objects.">
                    {objects.map((obj) => (
                        <tr key={obj.name}>
                            {editing?.object === obj ? (
                                <ObjectEditor
                                    initial={obj}
                                    column={editing.column}
                                    policy={value}
                                    count={rulesFor(obj.name).length}
                                    cancel={() => finishEditing(obj.name)}
                                    save={(updated) => {
                                        onChange({
                                            objects: objects.map((entry) => (entry === obj ? updated : entry)),
                                            rules:
                                                updated.name === obj.name
                                                    ? rules
                                                    : rules.map((rule) =>
                                                          rule.object === obj.name
                                                              ? { ...rule, object: updated.name }
                                                              : rule,
                                                      ),
                                        });
                                        finishEditing(updated.name);
                                    }}
                                />
                            ) : (
                                <>
                                    {objectFields.map(({ name }) => {
                                        const text = obj[name];
                                        return (
                                            <EditableCell
                                                key={name}
                                                pinned={name === "name"}
                                                cellRef={focus.ref(obj.name, name)}
                                                edit={() => {
                                                    if (editing) return;
                                                    setEditing({ object: obj, column: name });
                                                    onEditingChange(true);
                                                }}
                                            >
                                                {Array.isArray(text) ? text.join(", ") : text}
                                            </EditableCell>
                                        );
                                    })}
                                    <td>
                                        <Button
                                            ref={obj === objects.at(-1) ? lastRules : undefined}
                                            tone="ghost"
                                            aria-label={tx("Verification rules for {{name}}", { name: obj.name })}
                                            onClick={() => setPanel({ kind: "rules", object: obj })}
                                        >
                                            {rulesFor(obj.name).length}
                                        </Button>
                                    </td>
                                    <DeleteAction
                                        label={`${tx("Remove object")} · ${obj.name}`}
                                        onClick={() => setPanel({ kind: "remove", object: obj })}
                                    />
                                </>
                            )}
                        </tr>
                    ))}
                </PolicyTable>
                <span className="vq-field-hint">
                    {tx(
                        "Double-click a cell to edit the object, or select its rule count to manage " +
                            "verification rules.",
                    )}
                </span>
            </section>
            <FormDialog
                open={!!panel}
                onOpenChange={(open) => {
                    if (!open) close();
                }}
                onAfterClose={() => {
                    // A saved or removed object can leave focus on the drawer instead of a usable control.
                    const button = addObject.current?.disabled ? lastRules.current : addObject.current;
                    const active = document.activeElement;
                    if (active === document.body || active === button?.closest('[role="dialog"]')) button?.focus();
                }}
                title={tx(title)}
                description={description}
                confirmation={panel?.kind === "remove"}
                size={panel?.kind === "remove" ? "medium" : "wide"}
            >
                {panel?.kind === "object" && (
                    <ObjectEditor
                        policy={value}
                        cancel={close}
                        save={(obj) => {
                            onChange({ ...value, objects: [...objects, obj] });
                            close();
                        }}
                    />
                )}
                {panel?.kind === "remove" && (
                    <div className="vq-workspace-form-actions">
                        <Button tone="secondary" onClick={close}>
                            {tx("Cancel")}
                        </Button>
                        <Button
                            tone="danger"
                            onClick={() => {
                                onChange({
                                    objects: objects.filter((o) => o !== panel.object),
                                    rules: rules.filter((r) => r.object !== panel.object.name),
                                });
                                close();
                            }}
                        >
                            {tx("Remove object")}
                        </Button>
                    </div>
                )}
                {panel?.kind === "rules" && (
                    <RuleTable
                        objects={objects}
                        object={panel.object}
                        rules={rules}
                        onChange={(next) => onChange({ ...value, rules: next })}
                    />
                )}
            </FormDialog>
        </>
    );
}
