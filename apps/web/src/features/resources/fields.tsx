import { EditorChoiceSelect } from "./editor-choices";
import { useTemporaryTable, TemporaryTableStatus, type EditorChoiceField } from "../temporary-tables/temporary-table";
import { CollectionControls } from "../../components/collection-page";
import { VersionSelection } from "./version-selection";
/**
 * RHF field utilities for resource drafts: path read/write, version selection, list editing, and controlled JSON
 * values, with bounded path depth. Fetching inside controls is forbidden; field controls must not issue any
 * Workspace fetch internally.
 * Run ResourceDocumentV1 validation again at the Apply/save boundary; recursive JSON leaves do not use a bare
 * textarea.
 */

import { ResourceSelectField, ResourceSelectItem, ResourceSelect } from "./ResourceSelect";
import { tx, useAppLocale } from "../../i18n/locale";
import {
    createContext,
    useCallback,
    useContext,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
    type ReactNode,
} from "react";
import {
    Controller,
    useFieldArray,
    useFormContext,
    useFormState,
    useWatch,
    type FieldPath,
    type FieldValues,
    type Control,
} from "react-hook-form";
import { DndContext, useDraggable, useDroppable, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import type { DataFieldV2, JsonValue, ResourceKind, ResourceDocumentV1 } from "@veriq/contracts";
import { Checkbox, Button, Section } from "@veriq/ui";
import { useTranslation } from "react-i18next";
import icons from "../../styles/admin-icons.svg?no-inline";
import { AddIcon, IconButton } from "../../components/Button";
import { Field as FormField } from "../../components";
import { useEditorTranslationOptions } from "./i18n";
import { usePrimitiveRows } from "./datasets/row-identity";
import { datasetTypeLabel } from "./datasets/field-type";
/**
 * Root form value type for the editor, wrapping the resource draft document and UI helper fields for the useForm
 * generic. Helper fields are not submitted to DraftWrite. The part aligned with the server's Draft.content is
 * submitted via save; the rest stays local only.
 */
export type EditorValues = {
    content: { kind: ResourceKind; document: object };
};
/**
 * Optional scope for page references: CASE/FLOW/ASSERTION, constraining VersionField's selectable version
 * set. The assertion editor uses it to filter template references, avoiding cross-kind misbinding.
 */
export type PageReferenceScope = "CASE" | "FLOW" | "ASSERTION";
/**
 * JSON Schema-style basic type-name list for TypeMap/JsonValueControl dropdowns. Switching a type resets the default
 * value. Kept consistent with the type strings accepted by the contract validator.
 */
export const types = ["string", "number", "integer", "boolean", "object", "array", "null"];
/**
 * HTTP method enum shared by the case step apiRequest and network assertion query.method dropdowns. Consistent with
 * the contract's HTTP assertion enum. The order is fixed for snapshot tests and excludes non-business methods such
 * as TRACE.
 */
export const methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
/**
 * Reads the current value at the given path from RHF (generic T); field components subscribe only to local state, and
 * whether to avoid a whole-form re-render is decided by RHF. The name argument is a dot-separated path. The path must
 * fall within EditorValues; out-of-range paths return undefined.
 */
export function useValue<T>(name: string): T {
    return useWatch<EditorValues>({ name: name as FieldPath<EditorValues> }) as T;
}
/**
 * Returns a setter that writes a path value to RHF, letting List/Json controls update the draft on add/remove/edit.
 * Batch updates should merge into one setValue. It causes no side effects beyond automatically marking dirty; saving
 * is still triggered by the editor toolbar.
 */
export function useSet() {
    const { setValue } = useFormContext<EditorValues>();
    return (name: string, value: unknown) =>
        setValue(name as FieldPath<EditorValues>, value as never, {
            shouldDirty: true,
        });
}
export function DraftFieldTarget({
    name,
    group = false,
    children,
}: {
    name: string;
    group?: boolean;
    children: ReactNode;
}) {
    const fieldPath = name as FieldPath<EditorValues>;
    const { clearErrors, control, getFieldState } = useFormContext<EditorValues>();
    const state = useFormState({ control, name: fieldPath, exact: true, disabled: !group });
    const invalid = group && getFieldState(fieldPath, state).error?.type === "schema";
    return (
        <div
            className="vq-resource-draft-field"
            data-resource-field={name}
            data-resource-field-group={group || undefined}
            data-invalid={invalid || undefined}
            onFocusCapture={() => {
                if (getFieldState(fieldPath).error?.type === "schema") clearErrors(fieldPath);
            }}
        >
            {children}
        </div>
    );
}
// A paged selector cannot call a saved value undeclared until its scoped lookup completes.
export type OptionChecks = readonly {
    optionIds: readonly string[];
    checkState: (value: string) => "checking" | "unavailable" | undefined;
}[];
export const OptionCheckContext = createContext<OptionChecks>([]);

/**
 * Simple text/number fields for resource drafts, bound to an RHF path and a bilingual label, distinct from the native
 * Field in ui.tsx. Supports required and read-only display modes.
 * Validation information displays in place; no API requests are made.
 */
export function Field({
    name,
    label,
    options,
    optionLabel,
    number,
    limits,
    optional,
    hint,
    longHint,
    check,
    defaultChecked = false,
    disabled,
    password,
    choice,
    uppercase = false,
    showUnlistedValue = false,
}: {
    name: string;
    label: string;
    options?: readonly string[];
    optionLabel?: (option: string) => string;
    number?: boolean;
    limits?: { min: number; max?: number };
    optional?: boolean;
    hint?: string;
    longHint?: string;
    check?: boolean;
    defaultChecked?: boolean;
    disabled?: boolean;
    password?: boolean;
    choice?: EditorChoiceField;
    uppercase?: boolean;
    showUnlistedValue?: boolean;
}) {
    useAppLocale();
    const { control, clearErrors, getValues } = useFormContext<EditorValues>();
    const id = useId();
    const optionCheck = useContext(OptionCheckContext).find((item) => item.optionIds === options);
    function unlistedLabel(value: string) {
        const state = optionCheck?.checkState(value);
        if (state === "checking") return tx("Checking saved selection");
        if (state === "unavailable") return tx("Could not verify selection");
        return tx(" · 未在当前作用域声明 / Not declared in this scope");
    }
    if (check) {
        const labelId = `${id}-label`;
        const descriptionId = hint ? `${id}-hint` : undefined;
        return (
            <label htmlFor={id} className="vq-check">
                <span id={labelId}>{label}</span>
                <Controller
                    control={control}
                    name={name as FieldPath<EditorValues>}
                    render={({ field }) => (
                        <Checkbox
                            id={id}
                            aria-labelledby={labelId}
                            aria-describedby={descriptionId}
                            disabled={disabled}
                            name={field.name}
                            ref={field.ref}
                            checked={field.value === undefined ? defaultChecked : (field.value as unknown) === true}
                            onBlur={field.onBlur}
                            onChange={(e) => field.onChange(e.target.checked)}
                        />
                    )}
                />
                {hint && (
                    <small id={descriptionId} className="vq-field-hint">
                        {hint}
                    </small>
                )}
            </label>
        );
    }
    return (
        <Controller
            control={control}
            name={name as FieldPath<EditorValues>}
            render={({ field, fieldState }) => {
                // Controller can fall back to the initial value when a cleared optional field becomes undefined.
                const currentValue = getValues(field.name);
                return (
                    <DraftFieldTarget name={field.name}>
                        <FormField
                            label={label}
                            htmlFor={id}
                            required={!optional}
                            hint={hint}
                            longHint={longHint}
                            invalid={fieldState.invalid}
                        >
                            {choice ? (
                                <EditorChoiceSelect
                                    id={id}
                                    field={choice}
                                    label={label}
                                    value={typeof currentValue === "string" ? currentValue : ""}
                                    optional={optional}
                                    onChange={(value) => field.onChange(optional && !value ? undefined : value)}
                                />
                            ) : options ? (
                                <ResourceSelect
                                    id={id}
                                    required={!optional}
                                    disabled={!optional && options.length === 0 && !currentValue}
                                    placeholder={optional ? undefined : tx("选择 / Select")}
                                    value={typeof currentValue === "string" ? currentValue : ""}
                                    onValueChange={(selection) =>
                                        field.onChange(optional && !selection ? undefined : selection)
                                    }
                                >
                                    {optional && <ResourceSelectItem value="">—</ResourceSelectItem>}
                                    {showUnlistedValue &&
                                        typeof currentValue === "string" &&
                                        currentValue &&
                                        !options.includes(currentValue) && (
                                            <ResourceSelectItem value={currentValue} disabled>
                                                {currentValue} {unlistedLabel(currentValue)}
                                            </ResourceSelectItem>
                                        )}
                                    {options.map((o) => (
                                        <ResourceSelectItem key={o} value={o}>
                                            {optionLabel?.(o) ?? o}
                                        </ResourceSelectItem>
                                    ))}
                                </ResourceSelect>
                            ) : (
                                <input
                                    id={id}
                                    name={field.name}
                                    ref={field.ref}
                                    onBlur={field.onBlur}
                                    onInput={
                                        fieldState.invalid
                                            ? () => clearErrors(name as FieldPath<EditorValues>)
                                            : undefined
                                    }
                                    aria-required={!optional || undefined}
                                    type={password ? "password" : number ? "number" : "text"}
                                    {...limits}
                                    value={
                                        uppercase && typeof currentValue === "string"
                                            ? currentValue.toUpperCase()
                                            : typeof currentValue === "string" || typeof currentValue === "number"
                                              ? currentValue
                                              : ""
                                    }
                                    onChange={(e) =>
                                        field.onChange(
                                            e.target.value === "" && optional
                                                ? undefined
                                                : number
                                                  ? e.target.value === ""
                                                      ? undefined
                                                      : Number(e.target.value)
                                                  : uppercase
                                                    ? e.target.value.toUpperCase()
                                                    : e.target.value,
                                        )
                                    }
                                />
                            )}
                        </FormField>
                    </DraftFieldTarget>
                );
            }}
        />
    );
}
/**
 * Version dropdown option: id, display label, and optional content summary, used to filter fixed-reference fields.
 * The optional content provides dataset column-name hints rather than being submitted. It is mapped by the editor from
 * adapter.versions and is not directly equal to a Version DTO.
 */
export type VersionOption = {
    id: string;
    name: string;
    versionNo: number;
    kind: ResourceKind;
    content?: ResourceDocumentV1;
};
/**
 * Selects an immutable versionId within the allowed kind/scope and writes it to a draft reference field. An empty
 * value clears the fixed version reference from the draft, meaning unbound; after publishing, the reference does not
 * float automatically with new remote versions.
 */
export function VersionField({
    name,
    label,
    kind,
    optional,
    hint,
    showVersionId,
}: {
    name: string;
    label: string;
    kind: ResourceKind;
    versions: VersionOption[];
    optional?: boolean;
    hint?: string;
    showVersionId?: boolean;
}) {
    const { control, getValues } = useFormContext<EditorValues>();
    return (
        <Controller
            control={control}
            name={name as FieldPath<EditorValues>}
            render={({ field, fieldState }) => {
                const currentValue = getValues(field.name);
                return (
                    <DraftFieldTarget name={field.name}>
                        <VersionSelection
                            label={label}
                            kind={kind}
                            value={typeof currentValue === "string" ? currentValue : ""}
                            onChange={(value) => field.onChange(optional && !value ? undefined : value)}
                            required={!optional}
                            hint={hint ?? tx("Select a published version in this workspace.")}
                            invalid={fieldState.invalid}
                            showVersionId={showVersionId}
                        />
                    </DraftFieldTarget>
                );
            }}
        />
    );
}
function DragRow({
    id,
    children,
    register,
    picked,
    target,
    onKeyDown,
    cancel,
}: {
    id: string;
    children: ReactNode;
    register: (button: HTMLButtonElement | null) => void;
    picked: boolean;
    target: boolean;
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
    cancel: () => void;
}) {
    useAppLocale();
    const drag = useDraggable({ id }),
        drop = useDroppable({ id });
    const [focused, setFocused] = useState(false);
    useLayoutEffect(() => {
        const handle = drag.node.current;
        const section = handle?.closest("section");
        if ((!target && (!focused || picked)) || drag.isDragging || !handle || !section) return;
        // Nested fields can finish loading after the destination page restores focus.
        const observer = new ResizeObserver(() => {
            if (target || document.activeElement === handle) handle.scrollIntoView({ block: "nearest" });
        });
        observer.observe(section);
        return () => observer.disconnect();
    }, [focused, picked, target, drag.isDragging, drag.node]);
    return (
        <div ref={drop.setNodeRef} className={"vq-item" + (drop.isOver || target ? " vq-drop" : "")}>
            <Button
                tone="secondary"
                ref={(node) => {
                    drag.setNodeRef(node);
                    register(node);
                }}
                {...drag.attributes}
                {...drag.listeners}
                aria-pressed={picked || drag.attributes["aria-pressed"]}
                onKeyDown={drag.isDragging ? undefined : onKeyDown}
                onFocus={() => setFocused(true)}
                onBlur={() => {
                    setFocused(false);
                    if (picked) cancel();
                }}
                aria-label={tx("拖动排序 / Drag to reorder")}
                data-vq-icon-only=""
                style={
                    drag.transform
                        ? {
                              transform: `translate(${drag.transform.x}px, ${drag.transform.y}px)`,
                          }
                        : undefined
                }
            >
                ↕
            </Button>
            {children}
        </div>
    );
}
export function ResourceRowAction({
    label,
    icon,
    disabled,
    onClick,
}: {
    label: string;
    icon: "up" | "down" | "remove";
    disabled?: boolean;
    onClick: () => void;
}) {
    return (
        <Button
            className="vq-resource-row-action"
            tone={icon === "remove" ? "danger" : "secondary"}
            disabled={disabled}
            aria-label={label}
            tooltip={label}
            onClick={onClick}
        >
            {icon === "remove" ? (
                <svg aria-hidden="true" width="16" height="16">
                    <use href={`${icons}#trash`} />
                </svg>
            ) : (
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                    <path
                        d={icon === "up" ? "m6 14 6-6 6 6" : "m6 10 6 6 6-6"}
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                </svg>
            )}
        </Button>
    );
}
type PrepareRow = (append: (value: unknown) => void) => void;
export function ResourceListSection({
    title,
    action,
    children,
}: {
    title: string;
    action: ReactNode;
    children?: ReactNode;
}) {
    const heading = useId();
    return (
        <section className="vq-section" aria-labelledby={heading}>
            <div className="vq-resource-list-heading">
                <h3 id={heading}>{title}</h3>
                {action}
            </div>
            {children}
        </section>
    );
}
type ListProps = {
    ordered?: boolean;
    name: string;
    title: string;
    disableAdd?: boolean;
    addLabel?: string;
    children: (path: string, index: number, id: string) => ReactNode;
} & ({ initial: () => unknown; prepareAdd?: never } | { initial?: never; prepareAdd: PrepareRow });
/**
 * Generic array-field editor: move up/down, delete, add, with items drawn by a render callback. Adding calls the
 * factory provided by the caller, which is invoked when a new row is added.
 * Changes are written back through useSet; used for steps, assertions, string lists, and so on.
 */
export function List(props: ListProps) {
    useAppLocale();
    const value = useValue<unknown>(props.name),
        set = useSet(),
        { t } = useTranslation(undefined, useEditorTranslationOptions);
    const create: PrepareRow = props.prepareAdd ?? ((append) => append(props.initial()));
    if (!Array.isArray(value))
        return (
            <DraftFieldTarget name={props.name} group>
                <ResourceListSection
                    title={props.title}
                    action={
                        <Button
                            tone="secondary"
                            disabled={props.disableAdd}
                            onClick={() => create((value) => set(props.name, [value]))}
                        >
                            {props.addLabel ?? t("add") + " " + props.title}
                        </Button>
                    }
                />
            </DraftFieldTarget>
        );
    return (
        <DraftFieldTarget name={props.name} group>
            <FieldArrayList {...props} values={value} create={create} />
        </DraftFieldTarget>
    );
}
const formRowId = (row: { id: string }) => row.id;

function FieldArrayList({
    name,
    title,
    ordered = true,
    create,
    values,
    disableAdd,
    addLabel,
    children,
}: Pick<ListProps, "ordered" | "name" | "title" | "disableAdd" | "addLabel" | "children"> & {
    create: PrepareRow;
    values: unknown[];
}) {
    useAppLocale();
    const { control } = useFormContext<EditorValues>(),
        { t } = useTranslation(undefined, useEditorTranslationOptions);
    const array = useFieldArray({
        control: control as unknown as Control<FieldValues>,
        name,
        keyName: "_formId",
    });
    // The form list syncs only each row's stable identity, current position, and searchable business identifiers,
    // avoiding writes of action bodies or credentials into the temporary index.
    const indexed = useMemo(
        () =>
            array.fields.map((item, index) => {
                const value = values[index];
                const row = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
                const terms = [
                    String(index + 1),
                    row.id,
                    row.key,
                    row.name,
                    row.action,
                    row.kind,
                    row.type,
                    row.versionId,
                    row.roleKey,
                ].filter((term): term is string => typeof term === "string");
                return { id: item._formId, index, terms };
            }),
        [array.fields, values],
    );
    const table = useTemporaryTable(indexed, { kind: "FORM_ROWS", rowId: formRowId });
    const handles = useRef(new Map<string, HTMLButtonElement>());
    const pendingFocus = useRef<{ id: string; index: number; trigger: Element | null }>();
    useLayoutEffect(() => {
        const target = pendingFocus.current;
        if (!target || table.busy) return;
        pendingFocus.current = undefined;
        if (document.activeElement !== document.body && document.activeElement !== target.trigger) return;
        if (table.view.rows.some((row) => row.id === target.id && row.index === target.index)) {
            handles.current.get(target.id)?.focus();
        }
    }, [table.busy, table.view.rows]);
    const move = (from: number, to: number) => {
        const row = array.fields[from];
        if (!row || from === to || to < 0 || to >= array.fields.length) return;
        pendingFocus.current = { id: row._formId, index: to, trigger: document.activeElement };
        array.move(from, to);
        const destination = Math.floor(to / table.view.pageSize) + 1;
        if (!table.view.search && destination !== table.view.page) table.view.revealPage(destination);
    };
    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));
    // A queued arrow can precede the drag sensor's deferred listener. Resolve keyboard moves by
    // the visible row IDs, which also stay valid when nested fields resize during a move.
    const [keyboard, setKeyboard] = useState<{ from: string; to: string }>();
    const [announcement, announce] = useState("");
    const cancel = useCallback(() => {
        setKeyboard(undefined);
        announce(tx("Reordering cancelled"));
    }, []);
    const rows = table.view.rows;
    useLayoutEffect(() => {
        if (keyboard && (!rows.some((r) => r.id === keyboard.from) || !rows.some((r) => r.id === keyboard.to))) {
            cancel();
        }
    }, [keyboard, rows, cancel]);
    const keyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string, index: number) => {
        const key = event.key;
        const toggle = key === " " || key === "Enter";
        if (!keyboard && !toggle) return;
        if (!toggle && !["ArrowDown", "ArrowUp", "Escape", "Tab"].includes(key)) return;
        event.preventDefault();
        event.stopPropagation();
        if (toggle && event.repeat) return;
        if (!keyboard) {
            setKeyboard({ from: id, to: id });
            announce(tx("Moving row {{position}}", { position: index + 1 }));
            return;
        }
        if (key === "Escape" || id !== keyboard.from) return cancel();
        const current = rows.findIndex((row) => row.id === keyboard.to);
        if (current < 0) return cancel();
        if (toggle || key === "Tab") {
            setKeyboard(undefined);
            announce(tx("Reordering finished"));
            move(index, rows[current].index);
            return;
        }
        const next = rows[current + (key === "ArrowDown" ? 1 : -1)];
        if (!next) return;
        setKeyboard({ from: id, to: next.id });
        announce(tx("Over row {{position}}", { position: next.index + 1 }));
    };
    const addButton = (
        <Button
            tone="secondary"
            disabled={disableAdd}
            onClick={() =>
                create((value) => {
                    array.append(value as never);
                    table.view.revealLastPage();
                })
            }
        >
            {addLabel ?? t("add") + " " + title}
        </Button>
    );
    if (!ordered)
        return (
            <ResourceListSection title={title} action={addButton}>
                <CollectionControls label={title} view={table.view} busy={table.busy} />
                <TemporaryTableStatus state={table} />
                {table.view.rows.map(({ id, index }) => (
                    <div key={id} className="vq-item vq-unordered-element">
                        <div className="vq-actions">
                            <ResourceRowAction label={t("remove")} icon="remove" onClick={() => array.remove(index)} />
                        </div>
                        <div className="vq-fields">{children(`${name}.${index}`, index, id)}</div>
                    </div>
                ))}
            </ResourceListSection>
        );
    return (
        <ResourceListSection title={title} action={addButton}>
            <p>{tx("Use Move up and Move down to reorder rows with the keyboard.")}</p>
            <span role="status" className="vq-visually-hidden">
                {announcement}
            </span>
            <CollectionControls label={title} view={table.view} busy={table.busy} />
            <TemporaryTableStatus state={table} />
            <DndContext
                sensors={sensors}
                onDragStart={() => {
                    if (keyboard) cancel();
                }}
                accessibility={{
                    screenReaderInstructions: {
                        draggable: tx(
                            "Press Space to pick up a row, arrow keys to move, Space to drop, or Escape to cancel.",
                        ),
                    },
                    announcements: {
                        onDragStart: ({ active }) =>
                            tx("Moving row {{position}}", {
                                position: array.fields.findIndex((row) => row._formId === active.id) + 1,
                            }),
                        onDragOver: ({ over }) =>
                            over
                                ? tx("Over row {{position}}", {
                                      position: array.fields.findIndex((row) => row._formId === over.id) + 1,
                                  })
                                : tx("Outside the list"),
                        onDragEnd: () => tx("Reordering finished"),
                        onDragCancel: () => tx("Reordering cancelled"),
                    },
                }}
                onDragEnd={({ active, over }) => {
                    if (!over || over.id === active.id) return;
                    const from = array.fields.findIndex((x) => x._formId === active.id),
                        to = array.fields.findIndex((x) => x._formId === over.id);
                    if (from >= 0 && to >= 0) move(from, to);
                }}
            >
                {table.view.rows.map(({ id, index }) => (
                    <DragRow
                        key={id}
                        id={id}
                        picked={keyboard?.from === id}
                        target={keyboard?.to === id}
                        onKeyDown={(event) => keyDown(event, id, index)}
                        cancel={cancel}
                        register={(button) => {
                            if (button) handles.current.set(id, button);
                            else handles.current.delete(id);
                        }}
                    >
                        <div className="vq-actions">
                            <span>{index + 1}</span>
                            <ResourceRowAction
                                icon="up"
                                disabled={!index}
                                label={tx("Move row {{position}} up", { position: index + 1 })}
                                onClick={() => move(index, index - 1)}
                            />
                            <ResourceRowAction
                                icon="down"
                                disabled={index === array.fields.length - 1}
                                label={tx("Move row {{position}} down", {
                                    position: index + 1,
                                })}
                                onClick={() => move(index, index + 1)}
                            />
                            <ResourceRowAction label={t("remove")} icon="remove" onClick={() => array.remove(index)} />
                        </div>
                        <div className="vq-fields">{children(`${name}.${index}`, index, id)}</div>
                    </DragRow>
                ))}
            </DndContext>
        </ResourceListSection>
    );
}
function jsonValueType(value: JsonValue) {
    return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

function defaultValue(type: string): JsonValue {
    return type === "string"
        ? ""
        : type === "boolean"
          ? false
          : type === "object" || type === "json"
            ? {}
            : type === "array"
              ? []
              : type === "null"
                ? null
                : 0;
}

export function JsonTypeSelect({
    label,
    value,
    onChange,
    hideLabel,
    hint,
    nestedJson = false,
    compactLabel,
}: {
    label: string;
    value: JsonValue;
    onChange: (next: JsonValue) => void;
    hideLabel?: boolean;
    hint?: string;
    nestedJson?: boolean;
    compactLabel?: string;
}) {
    const type = jsonValueType(value);
    const options = nestedJson
        ? ["string", "number", "boolean", "null", "json"]
        : types.filter((item) => item !== "integer");
    return (
        <ResourceSelectField
            label={
                compactLabel === undefined
                    ? tx("{{label}} · 类型 / Type", { label })
                    : tx("{{value0}} 类型 / Type", { value0: compactLabel })
            }
            aria-label={tx("{{value0}} 类型 / Type", { value0: label })}
            hideLabel={hideLabel}
            hint={hint}
            value={nestedJson && (type === "object" || type === "array") ? "json" : type}
            onValueChange={(selection) => onChange(defaultValue(selection))}
        >
            {options.map((type) => (
                <ResourceSelectItem value={type} key={type}>
                    {type === "json" ? "JSON" : hideLabel || compactLabel !== undefined ? datasetTypeLabel(type) : type}
                </ResourceSelectItem>
            ))}
        </ResourceSelectField>
    );
}

/**
 * The number control keeps the raw edit text while focused, letting a lone minus sign or an unfinished exponent stay
 * in the native input, and updates the business value only on blur.
 * Empty input, non-finite numbers, and values that violate an integer declaration all revert to the original value,
 * never writing an unfinished edit as zero or empty.
 */
function DeclaredNumberInput({
    label,
    value,
    integer,
    hideLabel,
    hint,
    onChange,
}: {
    label: string;
    value: number;
    integer: boolean;
    hideLabel?: boolean;
    hint?: string;
    onChange: (value: number) => void;
}) {
    const [draft, setDraft] = useState<string>();
    const hintId = useId();
    return (
        <label>
            {hideLabel ? <span className="vq-visually-hidden">{label}</span> : label}
            <input
                aria-label={label}
                type="number"
                aria-describedby={hint ? hintId : undefined}
                step={integer ? 1 : "any"}
                value={draft ?? value}
                onChange={(e) => setDraft(e.currentTarget.value)}
                onBlur={(e) => {
                    const next = e.currentTarget.valueAsNumber;
                    setDraft(undefined);
                    if (Number.isFinite(next) && (!integer || Number.isInteger(next)) && next !== value) onChange(next);
                }}
            />
            {hint && (
                <small id={hintId} className="vq-field-hint">
                    {hint}
                </small>
            )}
        </label>
    );
}

/**
 * Edits a JSON leaf by type (with bounded expansion of object/array), treating business data as non-executable; the
 * null type is selectable separately.
 * The declared type applies only to the current node, and the caller first checks that the value matches it; child
 * nodes continue to use the generic selector, and switching type explicitly resets to the default value.
 */
export function JsonValueControl({
    hint,
    value,
    onChange,
    label,
    allowBinding = false,
    bindings,
    renderString,
    renderBoolean,
    renderArray,
    renderObject,
    declaredType,
    hideLabel = false,
    hideType = false,
    compact = false,
    member,
}: {
    value: JsonValue;
    onChange: (value: JsonValue) => void;
    label: string;
    allowBinding?: boolean;
    bindings?: boolean;
    renderString?: (label: string, value: string, change: (next: string) => void) => ReactNode;
    renderBoolean?: (label: string, value: boolean, change: (next: boolean) => void) => ReactNode;
    renderArray?: (label: string, value: JsonValue[], change: (next: JsonValue[]) => void) => ReactNode;
    renderObject?: (
        label: string,
        value: Record<string, JsonValue>,
        change: (next: Record<string, JsonValue>) => void,
    ) => ReactNode;
    declaredType?: DataFieldV2["type"];
    hideLabel?: boolean;
    hideType?: boolean;
    compact?: boolean;
    member?: string;
    hint?: string;
}) {
    useAppLocale();
    const bindingHintId = useId();
    const [key, setKey] = useState("");
    if (declaredType === "number" || declaredType === "integer") {
        return (
            <div className="vq-value">
                <DeclaredNumberInput
                    label={label}
                    value={value as number}
                    integer={declaredType === "integer"}
                    hint={hint}
                    hideLabel={hideLabel}
                    onChange={onChange}
                />
            </div>
        );
    }
    const type = declaredType ?? jsonValueType(value);
    const objectValue = value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
    const addField = type === "object" && !renderObject && (
        <div className={compact ? "vq-json-add" : "vq-actions"}>
            <label>
                {tx("字段名 / Field name")}
                <input
                    aria-label={tx("{{value0}} 字段名 / Field name", { value0: label })}
                    placeholder={compact ? tx("Binding name hint") : undefined}
                    value={key}
                    onChange={(e) => setKey(e.target.value)}
                />
            </label>
            <JsonAction
                compact={compact}
                label={tx("添加字段 / Add field")}
                disabled={
                    !key || Object.hasOwn(objectValue, key) || ["__proto__", "constructor", "prototype"].includes(key)
                }
                onClick={() => {
                    onChange({ ...objectValue, [key]: "" });
                    setKey("");
                }}
            />
        </div>
    );
    const caption = hideLabel ? (
        <span className="vq-visually-hidden">{label}</span>
    ) : compact ? (
        tx("字段值 / Field value")
    ) : (
        label
    );
    return (
        <div className={compact ? "vq-value vq-compact-json" : "vq-value"}>
            {!declaredType && !hideType && (
                <JsonTypeSelect
                    compactLabel={compact ? (member ?? label) : undefined}
                    label={label}
                    value={value}
                    onChange={onChange}
                    hideLabel={hideLabel}
                    hint={hint}
                />
            )}
            {type === "string" &&
                (renderString ? (
                    renderString(label, value as string, onChange)
                ) : (
                    <>
                        <label>
                            {caption}
                            <input
                                aria-label={label}
                                aria-describedby={allowBinding ? bindingHintId : undefined}
                                value={value as string}
                                onChange={(e) => onChange(e.target.value)}
                            />
                            {allowBinding && (
                                <small id={bindingHintId} className="vq-field-hint">
                                    {tx("支持完整占位符并保留类型 / Whole placeholders retain value types.")}
                                </small>
                            )}
                        </label>
                        {allowBinding && bindings && (
                            <EditorChoiceSelect
                                field="bindings"
                                label={tx("{{value0}} 插入绑定 / Insert binding", { value0: label })}
                                value=""
                                optional
                                onChange={(selection) => {
                                    if (selection) onChange(selection);
                                }}
                            />
                        )}
                    </>
                ))}
            {type === "number" && (
                <label>
                    {caption}
                    <input
                        aria-label={label}
                        type="number"
                        value={value as number}
                        onChange={(e) => onChange(Number(e.target.value))}
                    />
                </label>
            )}
            {type === "boolean" &&
                (renderBoolean ? (
                    renderBoolean(label, value as boolean, onChange)
                ) : compact ? (
                    <ResourceSelectField
                        label={caption}
                        aria-label={label}
                        value={String(value)}
                        onValueChange={(next) => onChange(next === "true")}
                    >
                        <ResourceSelectItem value="true">True</ResourceSelectItem>
                        <ResourceSelectItem value="false">False</ResourceSelectItem>
                    </ResourceSelectField>
                ) : (
                    <label className="vq-check">
                        {caption}
                        <Checkbox
                            aria-label={label}
                            checked={value as boolean}
                            onChange={(e) => onChange(e.target.checked)}
                        />
                    </label>
                ))}
            {Array.isArray(value) &&
                (renderArray ? (
                    renderArray(label, value, onChange)
                ) : (
                    <JsonArrayControl
                        compact={compact}
                        value={value}
                        label={label}
                        onChange={onChange}
                        allowBinding={allowBinding}
                        bindings={bindings}
                        renderString={renderString}
                        renderBoolean={renderBoolean}
                    />
                ))}
            {type === "object" &&
                value !== null &&
                !Array.isArray(value) &&
                (renderObject ? (
                    renderObject(label, objectValue, onChange)
                ) : (
                    <>
                        {compact && addField}
                        {Object.entries(objectValue).map(([k, v]) => {
                            const memberLabel = `${label}.${k}`;
                            const change = (next: JsonValue) => onChange({ ...objectValue, [k]: next });
                            return (
                                <div className={compact ? "vq-json-member" : "vq-json-property"} key={k}>
                                    <JsonValueControl
                                        value={v}
                                        compact={compact}
                                        member={k}
                                        label={memberLabel}
                                        allowBinding={allowBinding}
                                        bindings={bindings}
                                        renderString={renderString}
                                        renderBoolean={renderBoolean}
                                        renderArray={renderArray}
                                        onChange={change}
                                    />
                                    <JsonAction
                                        compact={compact}
                                        remove
                                        label={tx("删除 / Remove ") + k}
                                        onClick={() =>
                                            onChange(
                                                Object.fromEntries(
                                                    Object.entries(objectValue).filter(([name]) => name !== k),
                                                ),
                                            )
                                        }
                                    />
                                </div>
                            );
                        })}
                        {!compact && addField}
                    </>
                ))}
        </div>
    );
}
function JsonAction({
    compact,
    remove,
    label,
    disabled,
    onClick,
}: {
    compact: boolean;
    remove?: boolean;
    label: string;
    disabled?: boolean;
    onClick: () => void;
}) {
    if (!compact)
        return (
            <Button tone={remove ? "danger" : "secondary"} disabled={disabled} onClick={onClick}>
                {label}
            </Button>
        );
    return (
        <IconButton
            tone={remove ? "danger" : "ghost"}
            aria-label={label}
            tooltip={label}
            disabled={disabled}
            onClick={onClick}
        >
            {remove ? (
                <svg aria-hidden="true" width="16" height="16">
                    <use href={`${icons}#trash`} />
                </svg>
            ) : (
                <AddIcon />
            )}
        </IconButton>
    );
}

function JsonArrayControl({
    compact,
    value,
    onChange,
    label,
    allowBinding,
    bindings,
    renderString,
    renderBoolean,
}: {
    compact: boolean;
    value: JsonValue[];
    onChange: (value: JsonValue) => void;
    label: string;
    allowBinding: boolean;
    bindings?: boolean;
    renderString?: (label: string, value: string, change: (next: string) => void) => ReactNode;
    renderBoolean?: (label: string, value: boolean, change: (next: boolean) => void) => ReactNode;
}) {
    useAppLocale();
    const rows = usePrimitiveRows(value.length);
    const addValue = (
        <JsonAction
            compact={compact}
            label={tx("添加值 / Add value")}
            onClick={() => {
                rows.append();
                onChange([...value, ""]);
            }}
        />
    );
    // Array children are created and destroyed with the type branch; when the parent array deletes a row, surviving
    // subtrees are kept by their private keys. The index only determines the current business write position and
    // must not become the React identity at any array level.
    return (
        <>
            {compact && addValue}
            {value.map((item, index) => (
                <div key={rows.keys[index]} className={compact ? "vq-json-member" : undefined}>
                    <JsonValueControl
                        compact={compact}
                        member={`[${index}]`}
                        value={item}
                        label={`${label}[${index}]`}
                        allowBinding={allowBinding}
                        bindings={bindings}
                        renderString={renderString}
                        renderBoolean={renderBoolean}
                        onChange={(next) =>
                            onChange(value.map((entry, position) => (position === index ? next : entry)))
                        }
                    />
                    <JsonAction
                        compact={compact}
                        remove
                        label={tx("删除 / Remove ") + index}
                        onClick={() => {
                            rows.remove(index);
                            onChange(value.filter((_, position) => position !== index));
                        }}
                    />
                </div>
            ))}
            {!compact && addValue}
        </>
    );
}
/**
 * Single-path JSON editing entry that internally uses JsonValueControl, reused by fields such as assertion expected.
 * The label and error display nearby.
 * No eval during input; contract validation runs only at Apply/save.
 */
export function JsonField({
    compact,
    hint,
    name,
    label,
    allowBinding = false,
    bindings,
}: {
    compact?: boolean;
    hint?: string;
    name: string;
    label: string;
    allowBinding?: boolean;
    bindings?: boolean;
}) {
    useAppLocale();
    const { control } = useFormContext<EditorValues>();
    return (
        <Controller
            control={control}
            name={name as FieldPath<EditorValues>}
            render={({ field }) => (
                <DraftFieldTarget name={field.name} group>
                    <JsonValueControl
                        compact={compact}
                        hint={hint}
                        label={label}
                        value={(field.value === undefined ? {} : field.value) as JsonValue}
                        onChange={field.onChange}
                        allowBinding={allowBinding}
                        bindings={bindings}
                    />
                </DraftFieldTarget>
            )}
        />
    );
}
/**
 * String-array editing (including identity IDs), offering add/remove and reordering and writing to a given RHF path.
 * Whether duplicates are allowed is decided, and fully constrained, by the caller.
 * Whether empty strings are allowed is decided by the business Schema; the control preserves input verbatim and does
 * not automatically trim, deduplicate, or wrap it in a UI-marked object.
 */
export function StringList({
    name,
    label,
    choices,
    describedBy,
}: {
    name: string;
    label: string;
    choices?: string[];
    describedBy?: string;
}) {
    useAppLocale();
    const value = useValue<string[] | undefined>(name) ?? [],
        set = useSet();
    return (
        <DraftFieldTarget name={name} group>
            <fieldset>
                <legend>{label}</legend>
                {choices ? (
                    choices.map((choice) => (
                        <label key={choice} className="vq-check">
                            <Checkbox
                                checked={value.includes(choice)}
                                onChange={(e) =>
                                    set(
                                        name,
                                        e.target.checked
                                            ? [...value, choice]
                                            : value.filter((entry) => entry !== choice),
                                    )
                                }
                            />
                            {choice}
                        </label>
                    ))
                ) : (
                    <FreeStringRows describedBy={describedBy} name={name} label={label} value={value} />
                )}
            </fieldset>
        </DraftFieldTarget>
    );
}
function FreeStringRows({
    name,
    label,
    value,
    describedBy,
}: {
    name: string;
    label: string;
    value: string[];
    describedBy?: string;
}) {
    useAppLocale();
    const rows = usePrimitiveRows(value.length),
        set = useSet();
    const indexed = useMemo(
        () => value.map((entry, index) => ({ id: rows.keys[index], index, terms: [entry] })),
        [value, rows.keys],
    );
    const table = useTemporaryTable(indexed, { kind: "FORM_ROWS", rowId: formRowId });
    // Each row still has its own accessible name, while the fieldset legend names the whole string set; row markers
    // and text are separate, duplicates or empty values are not merged, and deleting an earlier row does not rebuild
    // subsequent nodes still being edited.
    return (
        <>
            <CollectionControls label={label} view={table.view} busy={table.busy} />
            <TemporaryTableStatus state={table} />
            {table.view.rows.map(({ id, index }) => (
                <div className="vq-actions" key={id}>
                    <input
                        aria-label={`${label} ${index + 1}`}
                        aria-describedby={describedBy}
                        value={value[index] ?? ""}
                        onChange={(e) =>
                            set(
                                name,
                                value.map((item, position) => (position === index ? e.target.value : item)),
                            )
                        }
                    />
                    <Button
                        tone="danger"
                        onClick={() => {
                            rows.remove(index);
                            set(
                                name,
                                value.filter((_, position) => position !== index),
                            );
                        }}
                    >
                        {tx("删除 / Remove")}
                    </Button>
                </div>
            ))}
            <Button
                tone="secondary"
                onClick={() => {
                    rows.append();
                    set(name, [...value, ""]);
                    table.view.revealLastPage();
                }}
            >
                {tx("添加 / Add ")}
                {label}
            </Button>
        </>
    );
}
/**
 * string->type mapping editor for Record structures such as flow parameter declarations. Deleting a key leaves no
 * empty entry, and no empty placeholder may remain after a key is deleted.
 * Conflicting key names overwrite; the Workspace API is not called.
 */
export function TypeMap({
    name,
    label,
    children,
}: {
    name: string;
    label: string;
    children?: (fields: readonly { id: string; type: string }[]) => ReactNode;
}) {
    useAppLocale();
    const value = useValue<Record<string, string> | undefined>(name) ?? {},
        set = useSet(),
        [key, keySet] = useState("");
    const indexed = useMemo(
        () => Object.entries(value).map(([id, type]) => ({ id, type, terms: [id, type] })),
        [value],
    );
    const table = useTemporaryTable(indexed, { kind: "FORM_ROWS", rowId: formRowId });
    return (
        <>
            <Section title={label}>
                <CollectionControls label={label} view={table.view} busy={table.busy} />
                <TemporaryTableStatus state={table} />
                {table.view.rows.map(({ id: k, type: v }) => (
                    <div key={k} className="vq-actions">
                        <span>{k}</span>
                        <ResourceSelect
                            aria-label={`${label}.${k}`}
                            value={v}
                            onValueChange={(selection) => set(name, { ...value, [k]: selection })}
                        >
                            {types.map((x) => (
                                <ResourceSelectItem value={x} key={x}>
                                    {x}
                                </ResourceSelectItem>
                            ))}
                        </ResourceSelect>
                        <Button
                            tone="danger"
                            onClick={() =>
                                set(name, Object.fromEntries(Object.entries(value).filter(([n]) => n !== k)))
                            }
                        >
                            {tx("删除 / Remove")}
                        </Button>
                    </div>
                ))}
                <div className="vq-actions">
                    <label>
                        {tx("名称 / Name")}
                        <input value={key} onChange={(e) => keySet(e.target.value)} />
                    </label>
                    <Button
                        tone="secondary"
                        disabled={!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || Object.hasOwn(value, key)}
                        onClick={() => {
                            set(name, { ...value, [key]: "string" });
                            table.view.revealLastPage();
                            keySet("");
                        }}
                    >
                        {tx("添加 / Add ")}
                        {label}
                    </Button>
                </div>
            </Section>
            {children?.(table.view.rows)}
        </>
    );
}
