import { UuidText } from "@veriq/ui";
import { useId, useRef, useState, type ReactNode } from "react";
import { OrderedResourceFlow, ResourceFlowCard } from "../OrderedResourceFlow";
import {
    useFieldArray,
    useFormContext,
    useFormState,
    type Control,
    type FieldPath,
    type FieldValues,
} from "react-hook-form";
import { DialogActions } from "@veriq/ui";
import { Button } from "../../../components/Button";
import { DetailTable } from "../../../components/DetailTable";
import { FormDialog } from "../../../components/FormDialog";
import { Tooltip } from "../../../components/Tooltip";
import { tx, useAppLocale } from "../../../i18n/locale";
import type { ResourceAdapter, ResourceVersionDetail } from "../adapters";
import { useSet, useValue, type EditorValues } from "../fields";
import { SuiteCaseDialog, suiteCasePlaceholder, useSuitePinnedVersion, type SuiteCase } from "./SuiteCaseDialog";
import "./suite-cases.css";

const fieldName = "content.document.cases";
const validationPath = fieldName as FieldPath<EditorValues>;
const noCases: SuiteCase[] = [];
function VersionHint({ id, children, className }: { id: string; children: ReactNode; className?: string }) {
    return (
        <Tooltip content={<code>{id}</code>}>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard access to the exact version UUID. */}
            <span tabIndex={0} className={className}>
                {children}
            </span>
        </Tooltip>
    );
}

function pinnedVersionCells(id: string, version: ResourceVersionDetail | undefined) {
    if (id === suiteCasePlaceholder || !id) return { value: tx("Suite case version not set") };
    if (!version)
        return {
            value: (
                <VersionHint id={id}>
                    <UuidText withTooltip={false}>{id}</UuidText>
                </VersionHint>
            ),
        };
    return {
        value: version.resourceName,
        trailing: (
            <VersionHint id={id} className="vq-suite-version-number">
                v{version.versionNo}
            </VersionHint>
        ),
    };
}

function SuiteCaseNode({
    id,
    nextId,
    wraps,
    entry,
    index,
    readOnly,
    unavailable,
    instructions,
    edit,
    remove,
    move,
}: {
    id: string;
    nextId?: string;
    wraps: boolean;
    entry: SuiteCase;
    index: number;
    readOnly: boolean;
    unavailable: boolean;
    instructions: string;
    edit: () => void;
    remove: () => void;
    move: (to: number) => void;
}) {
    const { data: caseVersion } = useSuitePinnedVersion(entry.versionId);
    const { data: datasetVersion } = useSuitePinnedVersion(entry.datasetVersionId ?? "");
    const position = index + 1;
    return (
        <ResourceFlowCard
            {...{ id, nextId, wraps, index, readOnly, unavailable, instructions, edit, remove, move }}
            dragLabel={tx("Drag suite case at {{position}}", { position })}
            editLabel={tx("Edit suite case at {{position}}", { position })}
            removeLabel={tx("Remove suite case at {{position}}", { position })}
        >
            <DetailTable
                label={tx("Suite case {{position}}", { position })}
                trailingColumn
                fields={[
                    {
                        label: tx("Suite case resource"),
                        ...pinnedVersionCells(entry.versionId, caseVersion),
                    },
                    {
                        label: tx("Suite dataset resource"),
                        ...(entry.datasetVersionId
                            ? pinnedVersionCells(entry.datasetVersionId, datasetVersion)
                            : { value: tx("No suite dataset") }),
                    },
                    { label: tx("角色 / Roles"), value: entry.roleKeys?.join(", ") },
                    { label: tx("浏览器 / Browsers"), value: entry.browsers?.join(", ") },
                ]}
            />
        </ResourceFlowCard>
    );
}

export function SuiteCases({
    adapter,
    readOnly,
    busy,
}: {
    adapter: ResourceAdapter;
    readOnly: boolean;
    busy: boolean;
}) {
    useAppLocale();
    const entries = useValue<SuiteCase[] | undefined>(fieldName) ?? noCases;
    const { control, getFieldState, clearErrors } = useFormContext<EditorValues>();
    const errorState = useFormState({ control, name: validationPath, exact: true });
    const setValue = useSet();
    const array = useFieldArray({
        control: control as unknown as Control<FieldValues>,
        name: fieldName,
        keyName: "_formId",
    });
    const instructions = useId();
    const addTrigger = useRef<HTMLButtonElement>(null);
    const [editor, setEditor] = useState<{ id?: string; entry: SuiteCase; adding: boolean }>();
    const [editorOpen, setEditorOpen] = useState(false);
    const [removal, setRemoval] = useState<{ id: string; versionId: string }>();
    const { data: removalVersion } = useSuitePinnedVersion(removal?.versionId ?? "");
    const [movedTo, setMovedTo] = useState<number>();
    const label = tx("套件用例 / Suite cases");
    const unavailable = readOnly || busy;
    const emptyTemplate = entries.length === 1 && entries[0].versionId === suiteCasePlaceholder;
    const shown = emptyTemplate ? noCases : entries;
    const invalid = getFieldState(validationPath, errorState).error?.type === "schema";
    const indexOf = (id: string | number) => array.fields.findIndex((row) => row._formId === id);

    function move(from: number, to: number) {
        if (unavailable || from < 0 || to < 0 || to >= entries.length || from === to) return;
        array.move(from, to);
        clearErrors(validationPath);
        setMovedTo(to + 1);
    }

    return (
        <section
            className="vq-suite-cases vq-suite-draft-flow"
            aria-label={label}
            data-resource-field={fieldName}
            data-resource-field-group="true"
            data-invalid={invalid || undefined}
            onFocusCapture={() => {
                if (invalid) clearErrors(validationPath);
            }}
        >
            <div className="vq-suite-toolbar">
                <h2>
                    {label} <span className="vq-suite-count">· {shown.length}</span>
                </h2>
                {!readOnly && (
                    <div className="vq-suite-actions">
                        <Button
                            ref={addTrigger}
                            tone="secondary"
                            disabled={busy}
                            onClick={() => {
                                setEditor({
                                    id: emptyTemplate ? array.fields[0]?._formId : undefined,
                                    entry: emptyTemplate
                                        ? entries[0]
                                        : { versionId: suiteCasePlaceholder, browsers: ["chromium"] },
                                    adding: true,
                                });
                                setEditorOpen(true);
                            }}
                        >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                <path
                                    d="M8 3v10M3 8h10"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                />
                            </svg>
                            {tx("Add suite case")}
                        </Button>
                    </div>
                )}
            </div>
            {invalid && (
                <small className="vq-suite-invalid" role="alert">
                    {tx("Check the suite cases before saving.")}
                </small>
            )}
            {!readOnly && (
                <>
                    <span className="vq-visually-hidden" id={instructions}>
                        {tx("Use the up and down arrow keys to reorder this case.")}
                    </span>
                    <span className="vq-visually-hidden" role="status">
                        {movedTo !== undefined && tx("Case moved to position {{position}}", { position: movedTo })}
                    </span>
                </>
            )}
            {shown.length ? (
                <OrderedResourceFlow ids={array.fields.map((field) => field._formId)} label={label} onMove={move}>
                    {({ id: _formId, index, nextId, wraps }) => {
                        const entry = shown[index];
                        if (!entry) return null;
                        return (
                            <SuiteCaseNode
                                key={_formId}
                                id={_formId}
                                nextId={nextId}
                                wraps={wraps}
                                entry={entry}
                                index={index}
                                readOnly={readOnly}
                                unavailable={unavailable}
                                instructions={instructions}
                                move={(to) => move(index, to)}
                                edit={() => {
                                    setEditor({ id: _formId, entry, adding: false });
                                    setEditorOpen(true);
                                }}
                                remove={() => setRemoval({ id: _formId, versionId: entry.versionId })}
                            />
                        );
                    }}
                </OrderedResourceFlow>
            ) : (
                <p className="vq-suite-empty">{tx("No suite cases")}</p>
            )}
            <FormDialog
                confirmation
                open={!!removal && !readOnly}
                onOpenChange={(open) => {
                    if (!open) setRemoval(undefined);
                }}
                title={tx("Remove suite case")}
                description={
                    removal &&
                    tx("Remove case “{{caseName}}” from the suite draft?", {
                        caseName: removalVersion
                            ? `${removalVersion.resourceName} v${removalVersion.versionNo}`
                            : removal.versionId.slice(-12),
                    })
                }
                onAfterClose={() => {
                    if (document.activeElement === document.body) addTrigger.current?.focus({ preventScroll: true });
                }}
            >
                <DialogActions>
                    <Button tone="secondary" size="regular" onClick={() => setRemoval(undefined)}>
                        {tx("Cancel")}
                    </Button>
                    <Button
                        tone="danger"
                        size="regular"
                        disabled={unavailable || !removal}
                        onClick={() => {
                            if (unavailable || !removal) return;
                            const index = indexOf(removal.id);
                            if (index >= 0) {
                                array.remove(index);
                                clearErrors(validationPath);
                            }
                            setRemoval(undefined);
                        }}
                    >
                        {tx("Confirm suite case removal")}
                    </Button>
                </DialogActions>
            </FormDialog>
            {editor && !readOnly && (
                <SuiteCaseDialog
                    adapter={adapter}
                    initial={editor.entry}
                    adding={editor.adding}
                    open={editorOpen}
                    setOpen={setEditorOpen}
                    afterClose={() => setEditor(undefined)}
                    apply={(entry) => {
                        if (unavailable) return;
                        if (editor.id) {
                            const index = indexOf(editor.id);
                            if (index < 0) return;
                            setValue(`${fieldName}.${index}`, entry);
                        } else {
                            array.append(entry as never);
                        }
                        clearErrors(validationPath);
                        setEditorOpen(false);
                    }}
                />
            )}
        </section>
    );
}
