import { DialogActions } from "@veriq/ui";
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Button, Field, Input } from "../../../components";
import { ErrorState } from "../../../components/ErrorState";
import { SearchCombobox } from "../../../components/SearchCombobox";
import { usePagedOptions } from "../../../components/PagedSearchCombobox";
import { nonBlankTextPattern } from "../../../components/inline-form-validation";
import type { useAction } from "../../../components/ui";
import { tx } from "../../../i18n/locale";
import { workspaceApi } from "../../workspaces/adapters";
import { ManualSourceChoices } from "./ManualSourceChoices";
import { ManualStepBoard } from "./ManualStepBoard";
import type { ManualTest, ManualTestAssignment, ManualTestsApi } from "./manual-api";

const self = "current-employee";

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
                loadingMore={members.loadingMore}
                less={members.less}
                onMore={members.loadMore}
                onLess={members.loadLess}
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

export function ManualAssignmentForm({
    action,
    heading,
    api,
    workspaceId,
    signal,
    canSelfAssign,
    linkedDocument,
    retest,
    close,
    saved,
}: {
    action: ReturnType<typeof useAction>;
    heading: string;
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
    const titleField = useRef<HTMLInputElement>(null);
    useLayoutEffect(() => {
        if (retest) titleField.current?.focus();
    }, [retest]);
    const [assignee, setAssignee] = useState({ id: canSelfAssign ? self : "", label: undefined as string | undefined });
    const [stepIds, setStepIds] = useState<string[]>(() => [crypto.randomUUID()]);
    const [documentChoice, setDocumentChoice] = useState(linkedDocument ?? "");
    const [caseVersionChoice, setCaseVersionChoice] = useState("");
    const [invalid, setInvalid] = useState(new Set<string>());
    const replay = useRef<{ key: string; id: string }>();

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (action.busy || signal.aborted) return;
        const form = event.currentTarget;
        const fields = new FormData(form);
        const missing = new Set<string>();
        const val = (name: string) => {
            const value = String(fields.get(name) ?? "").trim();
            if (!value) missing.add(name);
            return value;
        };
        const title = val("title");
        const documentId = retest ? retest.documentId : documentChoice;
        const caseVersionId = retest ? retest.caseVersionId : caseVersionChoice;
        const steps = retest
            ? retest.steps.map(({ instruction, expected }) => ({ instruction, expected }))
            : stepIds.map((step) => ({ instruction: val(`${step}-instruction`), expected: val(`${step}-expected`) }));
        if (!assignee.id) missing.add("assignee");
        if (missing.size || steps.length === 0) {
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
                    ref={titleField}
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
                    <ManualSourceChoices
                        id={id}
                        workspaceId={workspaceId}
                        signal={signal}
                        documentId={documentChoice}
                        caseVersionId={caseVersionChoice}
                        disabled={action.busy}
                        setDocumentId={setDocumentChoice}
                        setCaseVersionId={setCaseVersionChoice}
                    />
                    <ManualStepBoard
                        formId={id}
                        steps={stepIds}
                        disabled={action.busy}
                        invalid={invalid}
                        clearError={clear}
                        onChange={setStepIds}
                    />
                </>
            )}
            <DialogActions>
                <Button tone="secondary" onClick={close} disabled={action.busy}>
                    {tx("Cancel")}
                </Button>
                <Button type="submit" disabled={action.busy || (!retest && stepIds.length === 0)}>
                    {heading}
                </Button>
            </DialogActions>
        </form>
    );
}
