import { useId, useState, type FocusEventHandler } from "react";
import { type JsonValue, validateSchema } from "@veriq/contracts";
import { Button, Checkbox, DialogActions } from "@veriq/ui";
import { Field as FormField, IconButton } from "../../components";
import icons from "../../styles/admin-icons.svg?no-inline";
import { FormDialog } from "../../components/FormDialog";
import { SourceEditor } from "../../components/SourceEditor";
import { parseInputJson } from "../../components/inline-form-validation";
import { tx } from "../../i18n/locale";
import { availableFixtureName, CaseDeclarationTable, InlineJsonInput } from "./BindingFields";
import { ResourceSelectField, ResourceSelectItem } from "./ResourceSelect";
import { Field, ResourceListSection, types, useSet, useValue } from "./fields";
import { datasetTypeLabel } from "./datasets/field-type";
import { formJson } from "./datasets/dataset-import";
import { invalidInlineJson, pretty } from "./editor-support";

type Schema = Record<string, JsonValue>;
const scalarTypes = types.filter((type) => type !== "object" && type !== "array");
const record = (value: JsonValue | undefined): value is Schema =>
    !!value && typeof value === "object" && !Array.isArray(value);

// A schema member describes a value. The editor's json option never becomes a schema type.
function Definition({
    label,
    value,
    change,
    arrayItem,
    hint,
}: {
    arrayItem?: boolean;
    hint?: string;
    label: string;
    value: JsonValue | undefined;
    change: (value: JsonValue | undefined) => void;
}) {
    const scalar =
        record(value) &&
        typeof value.type === "string" &&
        scalarTypes.includes(value.type) &&
        Object.keys(value).length === 1
            ? value.type
            : undefined;
    const [editingJson, setEditingJson] = useState(false);
    const type = value === undefined ? "" : editingJson ? "json" : (scalar ?? "json");
    return (
        <div className="vq-schema-definition">
            <ResourceSelectField
                label={label}
                hideLabel={!arrayItem}
                hint={hint}
                value={type}
                onValueChange={(next) => {
                    setEditingJson(next === "json");
                    change(!next ? undefined : next === "json" ? {} : { type: next });
                }}
            >
                {arrayItem && <ResourceSelectItem value="">—</ResourceSelectItem>}
                {[...scalarTypes, "json"].map((option) => (
                    <ResourceSelectItem value={option} key={option}>
                        {option === "json" ? "JSON" : datasetTypeLabel(option)}
                    </ResourceSelectItem>
                ))}
            </ResourceSelectField>
            {type === "json" && (
                <InlineJsonInput
                    schema={Array.isArray(value) ? "JsonValue" : "JsonSchema"}
                    label={arrayItem ? "JSON Schema" : label + " · JSON"}
                    showLabel={arrayItem}
                    value={value ?? {}}
                    onChange={(next) => {
                        setEditingJson(true);
                        change(next);
                    }}
                />
            )}
        </div>
    );
}

function PropertyName({
    name,
    label,
    onBlur,
}: {
    name: string;
    label: string;
    onBlur: FocusEventHandler<HTMLInputElement>;
}) {
    const id = useId();
    return (
        <FormField hideLabel htmlFor={id} label={label}>
            <input id={id} defaultValue={name} onBlur={onBlur} />
        </FormField>
    );
}

export function FixtureSchema({ path, label, locked }: { path: string; label: string; locked: boolean }) {
    const schema = useValue<Schema>(path) ?? {};
    const set = useSet();
    const [source, setSource] = useState<string>();
    const [invalid, setInvalid] = useState(false);
    const [name, setName] = useState("");
    const [definition, setDefinition] = useState<JsonValue>({ type: "string" });
    const [generation, reset] = useState(0);
    const [rowKeys, setRowKeys] = useState(() => new Map<string, string>());
    const [addGeneration, resetAdd] = useState(0);
    const [mandatory, setMandatory] = useState(false);
    const id = useId();
    const properties = record(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const valid = availableFixtureName(properties, name);
    const object = schema.type === "object" || (schema.type === undefined && !!schema.properties);
    const requiredLabel = tx("必需 / Required");
    const propertyLabel = tx("字段名 / Property");
    const typeLabel = tx("字段类型 / Field type");
    const schemaAction = locked ? tx("View fixture schema") : tx("Edit fixture schema");
    function apply() {
        if (locked || source === undefined) return;
        const parsed = parseInputJson(source);
        try {
            if (!validateSchema("JsonSchema", parsed).length) {
                set(path, formJson(parsed));
                reset((previous) => previous + 1);
                setSource(undefined);
                return;
            }
        } catch (error) {
            if (!(error instanceof RangeError)) throw error;
        }
        setInvalid(true);
    }
    return (
        <ResourceListSection
            title={label}
            action={
                <IconButton
                    aria-label={schemaAction}
                    tooltip={schemaAction}
                    onClick={(event) => {
                        const invalid = invalidInlineJson(event.currentTarget.closest(".vq-section"));
                        if (invalid) {
                            invalid.focus();
                            return;
                        }
                        setInvalid(false);
                        setSource(pretty(schema));
                    }}
                >
                    <svg aria-hidden="true" width="16" height="16">
                        <use href={`${icons}#${locked ? "view" : "braces"}`} />
                    </svg>
                </IconButton>
            }
        >
            <div className="vq-schema-tools">
                <Field
                    name={path + ".type"}
                    label={tx("根类型 / Root type")}
                    options={types}
                    optionLabel={datasetTypeLabel}
                    hint={tx("Schema root hint")}
                    optional
                />
                {object && typeof schema.additionalProperties !== "object" && (
                    <Field
                        name={path + ".additionalProperties"}
                        label={tx("允许附加字段 / Allow extra properties")}
                        check
                        hint={tx("Schema extra hint")}
                        defaultChecked
                    />
                )}
                {schema.type === "array" && (
                    <Definition
                        key={generation}
                        arrayItem
                        label={tx("Array items")}
                        hint={tx("Schema type hint")}
                        value={schema.items}
                        change={(items) => set(path, { ...schema, items })}
                    />
                )}
            </div>
            {object && (
                <CaseDeclarationTable
                    title={label}
                    entries={properties}
                    rowKey={(key) => rowKeys.get(key) ?? key}
                    nameLabel={propertyLabel}
                    valueLabel={typeLabel}
                    emptyLabel={tx("No schema properties")}
                    removeLabel={tx("删除 / Remove")}
                    typeColumn={{
                        label: requiredLabel,
                        render: (key) => (
                            <Checkbox
                                aria-describedby={id + "-required"}
                                aria-label={requiredLabel + " · " + key}
                                checked={required.includes(key)}
                                onChange={(e) =>
                                    set(path, {
                                        ...schema,
                                        required: e.target.checked
                                            ? [...required, key]
                                            : required.filter((item) => item !== key),
                                    })
                                }
                            />
                        ),
                        input: (
                            <div className="vq-field vq-schema-required">
                                <Checkbox
                                    aria-describedby={id + "-required"}
                                    aria-label={requiredLabel + " · " + label}
                                    checked={mandatory}
                                    onChange={(e) => setMandatory(e.target.checked)}
                                />
                                <small id={id + "-required"} className="vq-field-hint">
                                    {tx("Schema required hint")}
                                </small>
                            </div>
                        ),
                    }}
                    renderName={(key) => (
                        <PropertyName
                            label={tx("{{value0}} property {{value1}}", { value0: label, value1: key })}
                            name={key}
                            onBlur={(event) => {
                                const input = event.currentTarget;
                                const next = input.value;
                                if (!availableFixtureName(properties, next) || invalidInlineJson(input.closest("tr"))) {
                                    input.value = key;
                                    return;
                                }
                                // Keep the clicked control mounted across blur. Swap keys so the old name can be reused.
                                setRowKeys((keys) =>
                                    new Map(keys).set(next, keys.get(key) ?? key).set(key, keys.get(next) ?? next),
                                );
                                set(path, {
                                    ...schema,
                                    properties: Object.fromEntries(
                                        Object.entries(properties).map(([name, value]) => [
                                            name === key ? next : name,
                                            value,
                                        ]),
                                    ),
                                    ...(Array.isArray(schema.required)
                                        ? { required: required.map((item) => (item === key ? next : item)) }
                                        : {}),
                                });
                            }}
                        />
                    )}
                    renderValue={(key, value) => (
                        <Definition
                            key={generation}
                            label={label + " · " + key + " · " + typeLabel}
                            value={value}
                            change={(next) => set(path, { ...schema, properties: { ...properties, [key]: next } })}
                        />
                    )}
                    onRemove={(key) => {
                        const { [key]: _removed, ...remaining } = properties;
                        set(path, {
                            ...schema,
                            properties: remaining,
                            required: required.filter((item) => item !== key),
                        });
                    }}
                    add={{
                        name: (
                            <FormField
                                htmlFor={id}
                                label={label + " · " + propertyLabel}
                                hint={tx(name && !valid ? "Schema name unavailable" : "Schema property hint")}
                                hideLabel
                                invalid={!!name && !valid}
                            >
                                <input
                                    id={id}
                                    value={name}
                                    placeholder={propertyLabel}
                                    onChange={(event) => setName(event.target.value)}
                                />
                            </FormField>
                        ),
                        value: (
                            <Definition
                                key={addGeneration}
                                hint={tx("Schema type hint")}
                                label={label + " · " + typeLabel}
                                value={definition}
                                change={(next) => setDefinition(next ?? {})}
                            />
                        ),
                        label: tx("添加 Schema 字段 / Add schema property") + " · " + label,
                        disabled: !valid,
                        onClick: () => {
                            set(path, {
                                ...schema,
                                properties: { ...properties, [name]: definition },
                                ...(mandatory && !required.includes(name) ? { required: [...required, name] } : {}),
                            });
                            resetAdd((previous) => previous + 1);
                            setName("");
                            setDefinition({ type: "string" });
                            setMandatory(false);
                        },
                    }}
                />
            )}
            <FormDialog
                open={source !== undefined}
                onOpenChange={(open) => {
                    if (!open) setSource(undefined);
                }}
                title={label}
                description={tx("Schema source hint")}
                size="wide"
            >
                {source !== undefined && (
                    <SourceEditor
                        label={label}
                        automaticTabNavigation
                        value={source}
                        readOnly={locked}
                        onChange={(value) => {
                            setSource(value);
                            setInvalid(false);
                        }}
                        aria-invalid={invalid}
                    />
                )}
                {invalid && (
                    <p role="alert" className="vq-suite-invalid">
                        {tx("Schema object required")}
                    </p>
                )}
                <DialogActions>
                    <Button tone="secondary" onClick={() => setSource(undefined)}>
                        {tx("Cancel")}
                    </Button>
                    <Button disabled={locked} onClick={apply}>
                        {tx("Apply schema")}
                    </Button>
                </DialogActions>
            </FormDialog>
        </ResourceListSection>
    );
}
