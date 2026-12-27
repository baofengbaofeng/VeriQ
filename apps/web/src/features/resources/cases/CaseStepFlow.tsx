import { validateSchema, type StepV1 } from "@veriq/contracts";
import { DialogActions } from "@veriq/ui";
import { useId, useRef, useState, type ReactNode } from "react";
import {
    FormProvider,
    get,
    useFieldArray,
    useForm,
    useFormContext,
    useFormState,
    type Control,
    type FieldPath,
    type FieldValues,
} from "react-hook-form";
import { AddIcon, Button, IconButton } from "../../../components/Button";
import { DetailTable } from "../../../components/DetailTable";
import { FormDialog } from "../../../components/FormDialog";
import { Sheet } from "../../../components/Sheet";
import { tx } from "../../../i18n/locale";
import { EditorChoices, StepIndex } from "../editor-choices";
import { clean, invalidInlineJson } from "../editor-support";
import { type EditorValues, useSet, useValue } from "../fields";
import { OrderedResourceFlow, ResourceFlowCard } from "../OrderedResourceFlow";

import { StepFilePending } from "./StepFileField";

const fieldName = "content.document.steps";
const validationPath = fieldName as FieldPath<EditorValues>;
type StepForm = { step: { id: string; [key: string]: unknown }; content: EditorValues["content"] };
type EditTarget = { rowId?: string; step: StepV1 };
export type CaseFlowOptions = { readOnly: boolean; busy: boolean };

function StepEditor({
    initial,
    otherIds,
    flow,
    index,
    readOnly,
    busy,
    choiceSource,
    fields,
    close,
    apply,
}: {
    initial: StepV1;
    otherIds: Set<string>;
    flow: boolean;
    index: number;
    readOnly: boolean;
    busy: boolean;
    choiceSource: (step: StepV1) => string;
    fields: (path: string) => ReactNode;
    close: () => void;
    apply: (step: StepV1) => void;
}) {
    const { getValues } = useFormContext<EditorValues>();
    const form = useForm<StepForm>({
        defaultValues: { step: structuredClone(initial), content: getValues("content") },
    });
    const step = form.watch("step") as StepV1;
    const { dirtyFields } = form.formState;
    const [uploading, setUploading] = useState(false);
    const [error, setError] = useState("");
    return (
        <FormProvider {...form}>
            <form
                className="vq-case-step-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (readOnly || busy || uploading) return;
                    const invalidInput = invalidInlineJson(event.currentTarget);
                    if (invalidInput) {
                        invalidInput.focus();
                        return;
                    }
                    form.clearErrors();
                    const updated = clean(form.getValues("step"));
                    if (otherIds.has(updated.id)) {
                        form.setError("step.id", { type: "duplicate" }, { shouldFocus: true });
                        setError(tx(flow ? "Flow step duplicate key" : "Case step duplicate key"));
                        return;
                    }
                    const issues = validateSchema("StepV1", updated, true);
                    if (issues.length) {
                        const paths = new Set(
                            issues.map((issue) =>
                                [
                                    "step",
                                    ...issue.path
                                        .split("/")
                                        .slice(1)
                                        .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~")),
                                ].join("."),
                            ),
                        );
                        // Other action variants can flag valid fields as extra properties. Prefer visible edits.
                        const visible = Array.from(
                            event.currentTarget.querySelectorAll<HTMLElement>("[data-resource-field]"),
                        )
                            .map((target) => target.dataset.resourceField)
                            .filter((path): path is FieldPath<StepForm> => !!path && paths.has(path));
                        const edited = visible.filter((path) => get(dirtyFields, path));
                        if (typeof updated.id === "string" && !updated.id.trim() && paths.has("step.id")) {
                            form.setError("step.id", { type: "required" }, { shouldFocus: true });
                        } else {
                            for (const path of edited.length ? edited : visible)
                                form.setError(path, { type: "schema" });
                        }
                        setError(tx("Case step invalid"));
                        return;
                    }
                    apply(updated as StepV1);
                }}
            >
                <div className="vq-case-step-content">
                    <fieldset
                        className="vq-fields vq-case-step-fields"
                        disabled={readOnly || busy}
                        onChange={(event) => {
                            if (event.target instanceof HTMLInputElement && event.target.name === "step.id")
                                form.clearErrors("step.id");
                            setError("");
                        }}
                    >
                        <EditorChoices source={choiceSource(step)}>
                            <StepFilePending.Provider value={setUploading}>
                                <StepIndex.Provider value={index}>{fields("step")}</StepIndex.Provider>
                            </StepFilePending.Provider>
                        </EditorChoices>
                    </fieldset>
                </div>
                <div className="vq-case-step-footer">
                    {error && (
                        <p role="alert" className="vq-suite-invalid">
                            {error}
                        </p>
                    )}
                    <DialogActions>
                        <Button tone="secondary" onClick={close}>
                            {tx(readOnly ? "Close" : "Cancel")}
                        </Button>
                        {!readOnly && (
                            <Button type="submit" disabled={busy || uploading}>
                                {tx("Save")}
                            </Button>
                        )}
                    </DialogActions>
                </div>
            </form>
        </FormProvider>
    );
}

export function CaseStepFlow({
    options,
    flow,
    checkpoint,
    fields,
    createStep,
    source,
}: {
    options: CaseFlowOptions;
    flow: boolean;
    checkpoint: ReactNode;
    fields: (path: string, pageKeys: string[]) => ReactNode;
    createStep: () => StepV1;
    source: (steps: StepV1[]) => string;
}) {
    const { readOnly, busy } = options;
    const set = useSet();
    const locked = readOnly || busy;
    const { control, clearErrors, getFieldState } = useFormContext<EditorValues>();
    const state = useFormState({ control, name: validationPath, exact: true });
    const invalid = !!getFieldState(validationPath, state).error;
    const steps = useValue<StepV1[] | undefined>(fieldName) ?? [];
    const array = useFieldArray({
        control: control as unknown as Control<FieldValues>,
        name: fieldName,
        keyName: "_formId",
    });
    const ids = array.fields.map((row) => row._formId);
    const [editor, setEditor] = useState<EditTarget>();
    const [removeId, setRemoveId] = useState<string>();
    const addStepButton = useRef<HTMLButtonElement>(null);
    const editIndex = editor?.rowId ? ids.indexOf(editor.rowId) : steps.length;
    const removeIndex = removeId ? ids.indexOf(removeId) : -1;
    const instructions = useId();
    const label = tx("步骤 / Steps");
    function move(from: number, to: number) {
        if (locked || from < 0 || to < 0 || to >= steps.length || from === to) return;
        array.move(from, to);
        clearErrors(validationPath);
    }
    const closeEditor = () => setEditor(undefined);
    const handleEditorOpenChange = (open: boolean) => {
        if (!open) closeEditor();
    };
    const editorForm = editor && editIndex >= 0 && (
        <StepEditor
            flow={flow}
            initial={editor.step}
            index={editIndex}
            readOnly={readOnly}
            busy={busy}
            otherIds={new Set(steps.filter((_, i) => i !== editIndex).map((s) => s.id))}
            fields={(path) => {
                const pageKeys = steps
                    .slice(0, editIndex)
                    .flatMap((step) =>
                        (step.observers ?? []).flatMap((observer) =>
                            "kind" in observer &&
                            observer.kind === "newPage" &&
                            typeof observer.pageKey === "string" &&
                            observer.pageKey
                                ? [observer.pageKey]
                                : [],
                        ),
                    );
                return fields(path, [...new Set(pageKeys)]);
            }}
            choiceSource={(step) => {
                const next = [...steps];
                next[editIndex] = step;
                return source(next);
            }}
            close={closeEditor}
            apply={(step) => {
                if (locked) return;
                if (editor.rowId) set(`${fieldName}.${editIndex}`, step);
                else array.append(step, { shouldFocus: false });
                clearErrors(validationPath);
                closeEditor();
            }}
        />
    );
    return (
        <section
            className="vq-suite-cases vq-case-steps"
            aria-label={label}
            data-resource-field={fieldName}
            data-resource-field-group="true"
            data-invalid={invalid || undefined}
        >
            <div className="vq-suite-toolbar">
                <h2>
                    {label} <span className="vq-suite-count">· {steps.length}</span>
                </h2>
                <div className="vq-suite-actions vq-case-step-actions">
                    {checkpoint && (
                        <fieldset className="vq-case-checkpoint" disabled={locked}>
                            {checkpoint}
                        </fieldset>
                    )}
                    {!readOnly && (
                        <IconButton
                            ref={addStepButton}
                            tone="ghost"
                            aria-label={tx("Add case step")}
                            tooltip={tx("Add case step")}
                            disabled={busy}
                            onClick={() => setEditor({ step: createStep() })}
                        >
                            <AddIcon />
                        </IconButton>
                    )}
                </div>
            </div>
            <span className="vq-visually-hidden" id={instructions}>
                {tx("Reorder case steps with arrow keys")}
            </span>
            {invalid && (
                <small role="alert" className="vq-suite-invalid">
                    {tx("Case step invalid")}
                </small>
            )}
            {steps.length ? (
                <OrderedResourceFlow ids={ids} label={label} onMove={move}>
                    {(card) => {
                        const step = steps[card.index];
                        if (!step) return null;
                        const name = step.id;
                        const edit = () => setEditor({ rowId: card.id, step });
                        return (
                            <ResourceFlowCard
                                key={card.id}
                                {...card}
                                readOnly={readOnly}
                                unavailable={locked}
                                instructions={instructions}
                                dragLabel={tx("Move case step", { name })}
                                editLabel={tx("Edit case step", { name })}
                                removeLabel={tx("Remove case step", { name })}
                                move={(to) => move(card.index, to)}
                                edit={edit}
                                remove={() => setRemoveId(card.id)}
                            >
                                <DetailTable
                                    label={name}
                                    fields={[
                                        { label: tx("步骤 ID / Step ID"), identifier: true, value: name },
                                        { label: tx("动作 / Action"), value: tx("Case action " + step.action) },
                                        ...("target" in step
                                            ? [{ label: tx("Case step target"), value: step.target }]
                                            : step.action === "goto"
                                              ? [{ label: tx("Case step path"), value: step.path }]
                                              : []),
                                        {
                                            label: tx("Case step assertions"),
                                            value:
                                                (step.beforeAssertions?.length ?? 0) +
                                                (step.afterAssertions?.length ?? 0),
                                        },
                                    ]}
                                />
                                {readOnly && (
                                    <Button tone="ghost" onClick={edit}>
                                        {tx("Details")}
                                    </Button>
                                )}
                            </ResourceFlowCard>
                        );
                    }}
                </OrderedResourceFlow>
            ) : (
                <p className="vq-suite-empty">{tx("No case steps")}</p>
            )}
            {readOnly ? (
                <FormDialog
                    open={!!editorForm}
                    onOpenChange={handleEditorOpenChange}
                    title={tx("Case step details")}
                    description={tx("Review the action and checks configured for this step.")}
                    size="large"
                >
                    {editorForm}
                </FormDialog>
            ) : (
                <Sheet
                    open={!!editorForm}
                    onOpenChange={handleEditorOpenChange}
                    title={tx("Case step editor")}
                    fallbackFocus={addStepButton}
                    resizable
                >
                    {editorForm}
                </Sheet>
            )}
            <FormDialog
                confirmation
                open={!readOnly && removeIndex >= 0}
                onOpenChange={(open) => {
                    if (!open) setRemoveId(undefined);
                }}
                title={tx("Case step removal")}
                onAfterClose={() => {
                    if (document.activeElement === document.body) addStepButton.current?.focus();
                }}
                description={tx(flow ? "Confirm flow step removal" : "Confirm case step removal", {
                    name: steps[removeIndex]?.id,
                })}
            >
                <DialogActions>
                    <Button tone="secondary" onClick={() => setRemoveId(undefined)}>
                        {tx("Cancel")}
                    </Button>
                    <Button
                        tone="danger"
                        disabled={locked}
                        onClick={() => {
                            if (locked || removeIndex < 0) return;
                            array.remove(removeIndex);
                            clearErrors(validationPath);
                            setRemoveId(undefined);
                        }}
                    >
                        {tx("Remove")}
                    </Button>
                </DialogActions>
            </FormDialog>
        </section>
    );
}
