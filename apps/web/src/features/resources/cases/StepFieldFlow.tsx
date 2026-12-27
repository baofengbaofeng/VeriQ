import { validateSchema } from "@veriq/contracts";
import { DialogActions } from "@veriq/ui";
import { useId, useRef, useState, type ReactNode } from "react";
import {
    FormProvider,
    useFieldArray,
    useForm,
    useFormContext,
    type Control,
    type FieldPath,
    type FieldValues,
} from "react-hook-form";
import { AddIcon, Button, IconButton } from "../../../components/Button";
import { FormDialog } from "../../../components/FormDialog";
import { tx } from "../../../i18n/locale";
import { OrderedResourceFlow, ResourceFlowCard } from "../OrderedResourceFlow";
import { clean, invalidInlineJson } from "../editor-support";
import { DraftFieldTarget, useSet, useValue, type EditorValues } from "../fields";

type RowSchema = "EnvironmentRoleV1" | "AssertionV1" | "ObserverV1" | "ExtractionV1";
type ItemForm = { item: object; content: EditorValues["content"] };

export function StepFieldEditor<Item extends object>({
    item,
    readOnly,
    schema,
    fields,
    apply,
    close,
}: {
    item: Item;
    readOnly: boolean;
    schema: RowSchema;
    fields: (path: string) => ReactNode;
    apply: (item: Item) => void;
    close: () => void;
}) {
    const { getValues } = useFormContext<EditorValues>();
    const form = useForm<ItemForm>({
        defaultValues: { item: structuredClone(item), content: getValues("content") },
    });
    const [invalid, setInvalid] = useState(false);
    return (
        <FormProvider {...form}>
            <form
                className="vq-case-step-item-form"
                onChange={() => setInvalid(false)}
                onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (readOnly) return;
                    const invalidInput = invalidInlineJson(event.currentTarget);
                    if (invalidInput) {
                        invalidInput.focus();
                        return;
                    }
                    form.clearErrors();
                    const next = clean(form.getValues("item"));
                    const issues = validateSchema(schema, next, true);
                    if (issues.length) {
                        // A missing identifier can cause other schema variants to reject valid action fields.
                        const missingId =
                            "id" in next &&
                            typeof next.id === "string" &&
                            !next.id.trim() &&
                            issues.some(({ path }) => path === "/id");
                        for (const { path } of issues) {
                            if (missingId && path !== "/id") continue;
                            const fieldPath = path.slice(1).replaceAll("/", ".");
                            if (fieldPath)
                                form.setError(
                                    `item.${fieldPath}` as FieldPath<ItemForm>,
                                    { type: missingId ? "required" : "schema" },
                                    { shouldFocus: missingId },
                                );
                        }
                        setInvalid(true);
                        return;
                    }
                    apply(next as Item);
                }}
            >
                <fieldset disabled={readOnly} className="vq-case-basics vq-case-step-item-fields">
                    {fields("item")}
                </fieldset>
                {invalid && (
                    <p role="alert" className="vq-suite-invalid">
                        {tx("Case step item invalid")}
                    </p>
                )}
                <DialogActions>
                    <Button tone="secondary" onClick={close}>
                        {tx(readOnly ? "Close" : "Cancel")}
                    </Button>
                    {!readOnly && <Button type="submit">{tx("Save")}</Button>}
                </DialogActions>
            </form>
        </FormProvider>
    );
}

export function StepFieldFlow<Item extends object>({
    name,
    standalone,
    title,
    hint,
    schema,
    create,
    fields,
    itemName,
    summary,
}: {
    name: string;
    standalone?: { readOnly: boolean; busy: boolean };
    title: string;
    hint?: ReactNode;
    schema: RowSchema;
    create: () => Item;
    fields: (path: string) => ReactNode;
    itemName: (item: Item) => string;
    summary: (item: Item) => ReactNode;
}) {
    const { control } = useFormContext<EditorValues>();
    const set = useSet();
    const readOnly = !!standalone?.readOnly;
    const locked = readOnly || !!standalone?.busy;
    const items = useValue<Item[] | undefined>(name) ?? [];
    const array = useFieldArray({ control: control as unknown as Control<FieldValues>, name, keyName: "_formId" });
    const ids = array.fields.map((row) => row._formId);
    const heading = useId();
    const addButton = useRef<HTMLButtonElement>(null);
    const instructions = useId();
    const [editor, setEditor] = useState<{ id?: string; item: Item }>();
    const [removeId, setRemoveId] = useState<string>();
    const editIndex = editor?.id ? ids.indexOf(editor.id) : items.length;
    const removeIndex = removeId ? ids.indexOf(removeId) : -1;
    const closeEditor = () => setEditor(undefined);

    const openCreate = () => setEditor({ item: create() });
    function move(from: number, to: number) {
        if (!locked && from >= 0 && to >= 0 && to < items.length && from !== to) array.move(from, to);
    }

    return (
        <DraftFieldTarget name={name} group>
            <section
                className={
                    standalone
                        ? "vq-section vq-case-step-item-flow vq-template-flow"
                        : "vq-section vq-case-step-item-flow"
                }
                aria-labelledby={heading}
            >
                <div className="vq-resource-list-heading">
                    <h3 id={heading}>
                        {title}
                        {standalone && <span className="vq-suite-count"> · {items.length}</span>}
                    </h3>
                    {!readOnly &&
                        (standalone ? (
                            <IconButton
                                ref={addButton}
                                disabled={locked}
                                tone="ghost"
                                aria-label={tx("Case step item create")}
                                tooltip={tx("Case step item create named", { name: title })}
                                onClick={openCreate}
                            >
                                <AddIcon />
                            </IconButton>
                        ) : (
                            <Button ref={addButton} disabled={locked} tone="secondary" onClick={openCreate}>
                                <AddIcon />
                                {tx("Case step item create")}
                            </Button>
                        ))}
                </div>
                {hint}
                <span className="vq-visually-hidden" id={instructions}>
                    {tx("Case step item reorder")}
                </span>
                {ids.length > 0 && (
                    <OrderedResourceFlow vertical={!standalone} ids={ids} label={title} onMove={move}>
                        {(card) => {
                            const item = items[card.index];
                            if (!item) return null;
                            const label = itemName(item);
                            return (
                                <ResourceFlowCard
                                    key={card.id}
                                    {...card}
                                    readOnly={readOnly}
                                    unavailable={locked}
                                    instructions={instructions}
                                    dragLabel={tx("Case step item move", { name: label })}
                                    editLabel={tx("Case step item edit", { name: label })}
                                    removeLabel={tx("Case step item remove", { name: label })}
                                    move={(to) => move(card.index, to)}
                                    edit={() => setEditor({ id: card.id, item })}
                                    remove={() => setRemoveId(card.id)}
                                >
                                    {summary(item)}
                                    {readOnly && (
                                        <Button tone="ghost" onClick={() => setEditor({ id: card.id, item })}>
                                            {tx("Details")}
                                        </Button>
                                    )}
                                </ResourceFlowCard>
                            );
                        }}
                    </OrderedResourceFlow>
                )}
            </section>
            <FormDialog
                open={!!editor && editIndex >= 0}
                onOpenChange={(open) => {
                    if (!open) closeEditor();
                }}
                title={
                    readOnly
                        ? tx("Assertion details")
                        : tx(editor?.id ? "Case step item edit" : "Case step item create named", { name: title })
                }
                description={tx(
                    standalone ? "Template assertion hint" : "Configure this item for the selected test step.",
                )}
                size="wide"
            >
                {editor && editIndex >= 0 && (
                    <StepFieldEditor
                        readOnly={locked}
                        item={editor.item}
                        schema={schema}
                        fields={fields}
                        close={closeEditor}
                        apply={(item) => {
                            if (editor.id) set(`${name}.${editIndex}`, item);
                            else array.append(item as never, { shouldFocus: false });
                            closeEditor();
                        }}
                    />
                )}
            </FormDialog>
            <FormDialog
                confirmation
                open={!locked && removeIndex >= 0}
                onOpenChange={(open) => {
                    if (!open) setRemoveId(undefined);
                }}
                title={tx("Case step item remove title")}
                onAfterClose={() => {
                    // Removing a focused node can move focus to its enclosing drawer.
                    const button = addButton.current;
                    const active = document.activeElement;
                    if (active === document.body || active === button?.closest('[role="dialog"]')) button?.focus();
                }}
                description={
                    removeIndex >= 0
                        ? tx(standalone ? "Template assertion removal" : "Case step item removal", {
                              name: itemName(items[removeIndex]),
                          })
                        : undefined
                }
            >
                <DialogActions>
                    <Button tone="secondary" onClick={() => setRemoveId(undefined)}>
                        {tx("Cancel")}
                    </Button>
                    <Button
                        tone="danger"
                        onClick={() => {
                            if (locked || removeIndex < 0) return;
                            array.remove(removeIndex);
                            setRemoveId(undefined);
                        }}
                    >
                        {tx("Remove")}
                    </Button>
                </DialogActions>
            </FormDialog>
        </DraftFieldTarget>
    );
}
