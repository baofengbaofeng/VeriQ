/**
 * A new data row maintains temporary field values in a right-side push drawer; confirmation parses and validates by
 * field definitions, while cancellation leaves the draft unchanged.
 */
import { Checkbox, DialogActions } from "@veriq/ui";
import { useId, useState } from "react";
import { accepts, validateSchema, valueType, type DataFieldV2, type DataRowV2, type JsonValue } from "@veriq/contracts";
import { Button } from "../../../components/Button";
import { Field } from "../../../components/Field";
import { Sheet } from "../../../components/Sheet";
import { tx } from "../../../i18n/locale";
import { ParentNodeCombobox } from "../catalog/ParentNodeCombobox";
import { DatasetBooleanSelect } from "./DatasetBooleanSelect";

const valueHints = {
    string: "Dataset string hint",
    number: "Dataset number hint",
    integer: "Dataset integer hint",
    boolean: "Dataset boolean hint",
    object: "Dataset object hint",
    array: "Dataset array hint",
} satisfies Record<DataFieldV2["type"], string>;

type ValueInput = { enabled: boolean; text: string; nullValue: boolean };
function decode(field: DataFieldV2, input: ValueInput): JsonValue {
    if (input.nullValue && field.nullable) return null;
    const value =
        field.type === "string"
            ? input.text
            : field.type === "boolean"
              ? input.text === "true"
              : field.type === "number" || field.type === "integer"
                ? input.text.trim()
                    ? Number(input.text)
                    : NaN
                : (JSON.parse(input.text) as JsonValue);
    if (!accepts(field.type, valueType(value)) || validateSchema("JsonValue", value).length)
        throw new Error("INVALID_VALUE");
    return value;
}

export function DatasetRowDrawer({
    open,
    fields,
    tree,
    order: initialOrder,
    shared,
    duplicate,
    confirm: apply,
    close: dismiss,
    afterClose,
}: {
    open: boolean;
    fields: readonly [string, DataFieldV2][];
    tree: boolean;
    order: number;
    shared: Parameters<typeof ParentNodeCombobox>[0]["shared"];
    duplicate(key: string): boolean;
    confirm(row: DataRowV2): boolean;
    close(): void;
    afterClose(): void;
}) {
    const id = useId();
    const [key, setKey] = useState(() => `row_${crypto.randomUUID()}`);
    const [parentKey, setParentKey] = useState<string | null>(null);
    const [order, setOrder] = useState(String(initialOrder));
    const [unavailable, setUnavailable] = useState(false);
    const [invalidKey, setInvalidKey] = useState(false);
    const [invalidOrder, setInvalidOrder] = useState(false);
    const [invalidValues, setInvalidValues] = useState<ReadonlySet<string>>(() => new Set());
    const [inputs, setInputs] = useState<Record<string, ValueInput>>(() =>
        Object.fromEntries(
            fields.map(([name, field]) => [
                name,
                {
                    enabled: field.required,
                    nullValue: false,
                    text:
                        field.type === "string"
                            ? ""
                            : field.type === "boolean"
                              ? "false"
                              : field.type === "object"
                                ? "{}"
                                : field.type === "array"
                                  ? "[]"
                                  : "0",
                },
            ]),
        ),
    );
    const entries: [string, JsonValue][] = [];
    const invalid = new Set<string>();
    for (const [name, field] of fields) {
        const input = inputs[name];
        if (!input?.enabled) continue;
        try {
            entries.push([name, decode(field, input)]);
        } catch {
            invalid.add(name);
        }
    }
    const values = Object.fromEntries(entries);
    const orderValid = !!order.trim() && !validateSchema("JsonValue", Number(order)).length;
    const issue = duplicate(key)
        ? tx("Duplicate dataset row key")
        : unavailable
          ? tx("Dataset row unavailable")
          : undefined;
    const patch = (name: string, change: Partial<ValueInput>) =>
        setInputs((current) => {
            const previous = current[name];
            return previous ? { ...current, [name]: { ...previous, ...change } } : current;
        });
    return (
        <Sheet
            open={open}
            resizable
            onOpenChange={(open) => {
                if (!open) dismiss();
            }}
            title={tx("Add row")}
            onAfterClose={afterClose}
        >
            <form
                className="vq-workspace-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const badKey = !!validateSchema("Key", key).length;
                    const badOrder = tree && !orderValid;
                    setInvalidKey(badKey);
                    setInvalidOrder(badOrder);
                    setInvalidValues(invalid);
                    if (issue || badKey || badOrder || invalid.size) {
                        const first =
                            issue || badKey
                                ? "key"
                                : badOrder
                                  ? "order"
                                  : `value-${fields.findIndex(([name]) => invalid.has(name))}`;
                        const control = event.currentTarget.elements.namedItem(`${id}-${first}`);
                        if (control instanceof HTMLElement) control.focus();
                        return;
                    }
                    const row = tree ? { key, values, parentKey, order: Number(order) } : { key, values };
                    if (!apply(row)) setUnavailable(true);
                }}
            >
                <Field
                    label={tx("数据行 Key / Row key")}
                    hint={tx("Dataset row key hint")}
                    required
                    htmlFor={`${id}-key`}
                    invalid={invalidKey}
                >
                    <input
                        id={`${id}-key`}
                        value={key}
                        required
                        maxLength={160}
                        onChange={(event) => {
                            setInvalidKey(false);
                            setKey(event.target.value);
                            setUnavailable(false);
                        }}
                    />
                </Field>
                {tree && (
                    <>
                        <Field label={tx("Parent node")} hint={tx("Dataset parent hint")} htmlFor={`${id}-parent`}>
                            <ParentNodeCombobox
                                id={`${id}-parent`}
                                value={parentKey}
                                shared={shared}
                                disabled={false}
                                onChange={setParentKey}
                            />
                        </Field>
                        <Field
                            label={tx("Sibling order")}
                            hint={tx("Dataset order hint")}
                            required
                            htmlFor={`${id}-order`}
                            invalid={invalidOrder}
                        >
                            <input
                                id={`${id}-order`}
                                type="number"
                                step="any"
                                value={order}
                                required
                                onChange={(event) => {
                                    setInvalidOrder(false);
                                    setOrder(event.target.value);
                                }}
                            />
                        </Field>
                    </>
                )}
                {fields.map(([name, field], index) => {
                    const input = inputs[name];
                    if (!input) return null;
                    const fieldId = `${id}-value-${index}`;
                    const disabled = !input.enabled || input.nullValue;
                    const clearInvalid = () =>
                        setInvalidValues((current) => {
                            const remaining = new Set(current);
                            remaining.delete(name);
                            return remaining;
                        });
                    return (
                        <div key={name}>
                            <Field
                                label={name}
                                hint={tx(valueHints[field.type])}
                                required={field.required}
                                htmlFor={fieldId}
                                invalid={!disabled && invalidValues.has(name)}
                            >
                                {field.type === "boolean" ? (
                                    <DatasetBooleanSelect
                                        id={fieldId}
                                        label={name}
                                        value={input.text === "true"}
                                        disabled={disabled}
                                        onChange={(value) => patch(name, { text: String(value) })}
                                    />
                                ) : field.type === "string" || field.type === "object" || field.type === "array" ? (
                                    <textarea
                                        id={fieldId}
                                        rows={field.type === "string" ? 2 : 3}
                                        value={input.text}
                                        disabled={disabled}
                                        onChange={(event) => {
                                            if (invalidValues.has(name)) clearInvalid();
                                            patch(name, { text: event.target.value });
                                        }}
                                    />
                                ) : (
                                    <input
                                        id={fieldId}
                                        type="number"
                                        step={field.type === "integer" ? 1 : "any"}
                                        value={input.text}
                                        disabled={disabled}
                                        onChange={(event) => {
                                            if (invalidValues.has(name)) clearInvalid();
                                            patch(name, { text: event.target.value });
                                        }}
                                    />
                                )}
                            </Field>
                            {(!field.required || field.nullable) && (
                                <div className="vq-dataset-field-options vq-dataset-row-flags">
                                    {!field.required && (
                                        <div>
                                            <label className="vq-check">
                                                <Checkbox
                                                    aria-describedby={`${fieldId}-include`}
                                                    checked={input.enabled}
                                                    onChange={(event) => patch(name, { enabled: event.target.checked })}
                                                />
                                                {tx("Include value")}
                                            </label>
                                            <span className="vq-field-hint" id={`${fieldId}-include`}>
                                                {tx("Dataset include hint")}
                                            </span>
                                        </div>
                                    )}
                                    {field.nullable && (
                                        <div>
                                            <label className="vq-check">
                                                <Checkbox
                                                    aria-describedby={`${fieldId}-null`}
                                                    disabled={!input.enabled}
                                                    checked={input.nullValue}
                                                    onChange={(event) =>
                                                        patch(name, { nullValue: event.target.checked })
                                                    }
                                                />
                                                {tx("Set to null")}
                                            </label>
                                            <span className="vq-field-hint" id={`${fieldId}-null`}>
                                                {tx("Dataset null hint")}
                                            </span>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    );
                })}
                {issue && <p role="alert">{issue}</p>}
                <DialogActions>
                    <Button tone="secondary" onClick={dismiss}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit" disabled={!!issue}>
                        {tx("Add row")}
                    </Button>
                </DialogActions>
            </form>
        </Sheet>
    );
}
