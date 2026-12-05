import { DialogActions } from "@veriq/ui";
import { useId, useRef, useState, type FormEvent } from "react";
import { Button, Field, Input, Textarea } from "../../../components";
import { ErrorState } from "../../../components/ErrorState";
import { FormDialog } from "../../../components/FormDialog";
import { SearchCombobox } from "../../../components/SearchCombobox";
import { usePagedOptions } from "../../../components/PagedSearchCombobox";
import { nonBlankTextPattern } from "../../../components/inline-form-validation";
import { useAction } from "../../../components/ui";
import { tx } from "../../../i18n/locale";
import { workspaceApi } from "../../workspaces/adapters";
import { manualTestIdPattern, type ManualTest, type ManualTestAssignment, type ManualTestsApi } from "./manual-api";

const self = "current-employee";
const maxSteps = 100;

function AssigneeField({
    workspaceId,
    signal,
    value,
    label,
    onChange,
    canSelfAssign,
    disabled,
    invalid,
}: {
    workspaceId: string;
    signal: AbortSignal;
    value: string;
    label?: string;
    onChange: (id: string, label?: string) => void;
    canSelfAssign: boolean;
    disabled: boolean;
    invalid: boolean;
}) {
    const id = useId();
    const [open, setOpen] = useState(false);
    const members = usePagedOptions({
        queryKey: ["workspace", workspaceId, "manual-assignees"],
        read: (params, request) =>
            workspaceApi.members(workspaceId, { ...params, active: true, userDisabled: false }, request),
        rowId: (member) => member.userId,
        signal,
        enabled: open,
        pageSize: 25,
    });
    const rows = members.rows;
    const available = [
        ...(canSelfAssign && !members.term ? [{ id: self, label: tx("Assign to me") }] : []),
        ...rows.map((member) => ({ id: member.userId, label: member.displayName || member.email })),
    ];
    return (
        <Field
            htmlFor={id}
            label={tx("Manual test assignee")}
            hint={tx("Choose who will perform this test.")}
            required
            invalid={invalid}
        >
            <SearchCombobox
                id={id}
                value={value}
                label={value === self ? tx("Assign to me") : (label ?? "")}
                options={members.searching ? [] : available}
                search={members.search}
                onSearch={members.setSearch}
                onOpenChange={setOpen}
                onReset={members.reset}
                onChange={(next) => onChange(next, available.find((item) => item.id === next)?.label)}
                more={members.more}
                onMore={members.loadMore}
                busy={members.busy}
                error={members.error}
                errorContent={members.error && <ErrorState error={members.error} retry={members.retry} />}
                emptyLabel={tx("No matching active members.")}
                placeholder={tx("Search active members")}
                toggleLabel={tx("Manual test assignee")}
                loadingLabel={tx("Loading active members…")}
                disabled={disabled}
                required
                portal
            />
        </Field>
    );
}

export function ManualAssignmentDialog({
    api,
    workspaceId,
    signal,
    canSelfAssign,
    linkedDocument,
    retest,
    close,
    saved,
}: {
    api: ManualTestsApi;
    workspaceId: string;
    signal: AbortSignal;
    canSelfAssign: boolean;
    linkedDocument?: string;
    retest?: ManualTest;
    close: () => void;
    saved: (test: ManualTest) => void;
}) {
    const id = useId();
    const action = useAction();
    const [assignee, setAssignee] = useState({ id: canSelfAssign ? self : "", label: undefined as string | undefined });
    const [stepIds, setStepIds] = useState(() => [crypto.randomUUID()]);
    const [invalid, setInvalid] = useState(new Set<string>());
    const replay = useRef<{ key: string; id: string }>();
    const heading = retest ? "Assign retest" : "Assign manual test";

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (action.busy || signal.aborted) return;
        const form = event.currentTarget;
        const fields = new FormData(form);
        const missing = new Set<string>();
        const val = (name: string, required = true) => {
            const value = String(fields.get(name) ?? "").trim();
            if (required && !value) missing.add(name);
            return value;
        };
        const title = val("title");
        const documentId = retest?.documentId ?? val("documentId", false);
        const caseVersionId = retest?.caseVersionId ?? val("caseVersionId", false);
        const steps = retest
            ? retest.steps.map(({ instruction, expected }) => ({ instruction, expected }))
            : stepIds.map((step) => ({ instruction: val(`${step}-instruction`), expected: val(`${step}-expected`) }));
        if (!assignee.id) missing.add("assignee");
        if (missing.size) {
            setInvalid(missing);
            return;
        }
        const data: ManualTestAssignment = {
            title,
            steps,
            assigneeId: assignee.id === self ? undefined : assignee.id,
            documentId: documentId || undefined,
            caseVersionId: caseVersionId || undefined,
            retestOfId: retest?.id,
        };
        const key = JSON.stringify(data);
        if (replay.current?.key !== key) replay.current = { key, id: crypto.randomUUID() };
        const requestId = replay.current.id;
        const submitter = event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
        await action.submit(
            async (complete) => {
                const record = await api.assign({ requestId, ...data }, signal);
                signal.throwIfAborted();
                complete(tx("Manual test assigned."), () => saved(record));
            },
            { signal, waitingFrom: submitter instanceof HTMLElement ? submitter : form, dismissible: false },
        );
    }

    function clear(name: string) {
        if (!invalid.has(name)) return;
        setInvalid((current) => {
            const next = new Set(current);
            next.delete(name);
            return next;
        });
    }

    return (
        <FormDialog open onOpenChange={(open) => !open && close()} title={tx(heading)} busy={action.busy}>
            <form className="vq-manual-form" onSubmit={(event) => void submit(event)}>
                <Field
                    label={tx("Manual test title")}
                    htmlFor={`${id}-title`}
                    hint={tx("Enter a title for the manual test.")}
                    invalid={invalid.has("title")}
                    required
                >
                    <Input
                        id={`${id}-title`}
                        name="title"
                        pattern={nonBlankTextPattern(200)}
                        maxLength={200}
                        defaultValue={retest?.title}
                        onFocus={() => clear("title")}
                        required
                    />
                </Field>
                <AssigneeField
                    workspaceId={workspaceId}
                    signal={signal}
                    value={assignee.id}
                    label={assignee.label}
                    onChange={(id, label) => {
                        clear("assignee");
                        setAssignee({ id, label });
                    }}
                    canSelfAssign={canSelfAssign}
                    disabled={action.busy}
                    invalid={invalid.has("assignee")}
                />
                {retest ? (
                    <p>{tx("This retest uses the original test steps and linked sources.")}</p>
                ) : (
                    <>
                        <Field
                            label={tx("Requirement revision ID")}
                            htmlFor={`${id}-document`}
                            hint={tx("Enter the ID of an imported requirement revision.")}
                        >
                            <Input
                                id={`${id}-document`}
                                name="documentId"
                                pattern={manualTestIdPattern}
                                maxLength={36}
                                defaultValue={linkedDocument}
                            />
                        </Field>
                        <Field
                            label={tx("Published case version ID")}
                            htmlFor={`${id}-case-version`}
                            hint={tx("Enter the ID of a published case version.")}
                        >
                            <Input
                                id={`${id}-case-version`}
                                name="caseVersionId"
                                pattern={manualTestIdPattern}
                                maxLength={36}
                            />
                        </Field>
                        <section className="vq-manual-steps" aria-label={tx("Test steps")}>
                            {stepIds.map((step, index) => (
                                <fieldset className="vq-manual-step" key={step}>
                                    <legend>{tx("Step {{number}}", { number: index + 1 })}</legend>
                                    {(["instruction", "expected"] as const).map((field) => {
                                        const name = `${step}-${field}`;
                                        return (
                                            <Field
                                                key={name}
                                                label={tx(
                                                    field === "instruction"
                                                        ? "Step instruction"
                                                        : "Step expected result",
                                                )}
                                                htmlFor={`${id}-${name}`}
                                                hint={tx(
                                                    field === "instruction"
                                                        ? "Describe the action to perform."
                                                        : "Describe the expected behavior.",
                                                )}
                                                invalid={invalid.has(name)}
                                                required
                                            >
                                                <Textarea
                                                    id={`${id}-${name}`}
                                                    name={name}
                                                    rows={2}
                                                    maxLength={2000}
                                                    onFocus={() => clear(name)}
                                                    required
                                                />
                                            </Field>
                                        );
                                    })}
                                    {stepIds.length > 1 && (
                                        <Button
                                            tone="ghost"
                                            onClick={() =>
                                                setStepIds((current) => current.filter((item) => item !== step))
                                            }
                                        >
                                            {tx("Remove step {{number}}", { number: index + 1 })}
                                        </Button>
                                    )}
                                </fieldset>
                            ))}
                        </section>
                        <Button
                            tone="secondary"
                            onClick={() => {
                                const next = crypto.randomUUID();
                                setStepIds((current) => [...current, next]);
                                requestAnimationFrame(() =>
                                    document.getElementById(`${id}-${next}-instruction`)?.focus(),
                                );
                            }}
                            disabled={stepIds.length >= maxSteps}
                        >
                            {tx("Add step")}
                        </Button>
                    </>
                )}
                <DialogActions>
                    <Button tone="secondary" onClick={close} disabled={action.busy}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit" disabled={action.busy}>
                        {tx(heading)}
                    </Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}
