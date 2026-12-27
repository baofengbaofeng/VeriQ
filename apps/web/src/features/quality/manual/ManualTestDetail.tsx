import { StatusTag } from "../../../components/StatusTag";
import { DialogActions } from "@veriq/ui";
import { useId, useState, type FormEvent, type RefObject } from "react";
import { Link } from "react-router-dom";
import { Button, Field, Select, SelectItem, Textarea } from "../../../components";
import { IconButton } from "../../../components/Button";
import { DetailTable } from "../../../components/DetailTable";
import { FormDialog } from "../../../components/FormDialog";
import { useAction } from "../../../components/ui";
import { tx, useAppLocale } from "../../../i18n/locale";
import { useTableTimestamp } from "../../../i18n/display-time-zone";
import { ConfirmDialog } from "../../../i18n/locale-ui";
import { ApiError } from "../../../transport/api";
import icons from "../../../styles/admin-icons.svg?no-inline";
import {
    manualOutcomes,
    manualStates,
    type ManualOutcome,
    type ManualState,
    type ManualStep,
    type ManualTest,
    type ManualTestsApi,
} from "./manual-api";

export function ManualStateBadge({ state }: { state: ManualState }) {
    const [label, tone] = manualStates[state];
    return <StatusTag tone={tone}>{tx(label)}</StatusTag>;
}

export function ManualTestDetail({
    record,
    api,
    signal,
    execute,
    assign,
    retestTrigger,
    defectPath,
    workspaceId,
    onUpdate,
    refresh,
    onBusyChange,
}: {
    record: ManualTest;
    api: ManualTestsApi;
    signal: AbortSignal;
    execute: boolean;
    assign?: () => void;
    retestTrigger: RefObject<HTMLButtonElement>;
    defectPath?: string;
    workspaceId: string;
    onUpdate: (record: ManualTest) => void;
    refresh: () => Promise<unknown>;
    onBusyChange: (busy: boolean) => void;
}) {
    useAppLocale();
    const timestamp = useTableTimestamp();
    const action = useAction();
    const [editing, setEditing] = useState<number>();
    const step = record.steps.find(({ number }) => number === editing);
    const previousTestId = record.retestOfId;
    const retestLink = previousTestId
        ? `?${new URLSearchParams({ workspaceId, manualExecutionId: previousTestId })}`
        : "";
    const inProgress = record.state === "PENDING" || record.state === "IN_PROGRESS";
    const ready =
        record.steps.every(({ outcome }) => Boolean(outcome)) ||
        record.steps.some(({ outcome }) => outcome === "BLOCKED");

    async function save(
        operation: () => Promise<ManualTest>,
        message: string,
        trigger: HTMLElement | null,
        onDismiss?: () => void,
    ) {
        if (!execute || !inProgress || action.busy || signal.aborted) return;
        onBusyChange(true);
        try {
            await action.submit(
                async (complete) => {
                    try {
                        const next = await operation();
                        signal.throwIfAborted();
                        onUpdate(next);
                        complete(tx(message), onDismiss);
                    } catch (error) {
                        if (error instanceof ApiError && error.status === 409 && !signal.aborted) void refresh();
                        throw error;
                    }
                },
                { signal, waitingFrom: trigger, dismissible: false },
            );
        } finally {
            if (!signal.aborted) onBusyChange(false);
        }
    }

    return (
        <div className="vq-manual-detail">
            <DetailTable
                label={tx("Manual test details")}
                fields={[
                    { label: tx("Manual test ID"), identifier: true, value: record.id },
                    { label: tx("Status"), value: <ManualStateBadge state={record.state} /> },
                    {
                        label: tx("Manual test assignee"),
                        value: record.assigneeName?.trim() || tx("Linked name unavailable"),
                    },
                    {
                        label: tx("Assigned at"),
                        value: <time dateTime={record.createdAt}>{timestamp(record.createdAt)}</time>,
                    },
                    ...(record.documentId
                        ? [{ label: tx("Requirement revision"), identifier: true, value: record.documentId }]
                        : []),
                    ...(record.caseVersionId
                        ? [{ label: tx("Published case version"), identifier: true, value: record.caseVersionId }]
                        : []),
                    ...(previousTestId
                        ? [
                              {
                                  label: tx("Retest of"),
                                  value: (
                                      <Link
                                          className="vq-manual-original-link"
                                          data-vq-identifier
                                          to={retestLink}
                                          preventScrollReset
                                      >
                                          {previousTestId}
                                      </Link>
                                  ),
                              },
                          ]
                        : []),
                ]}
            />
            <ol className="vq-manual-steps" aria-label={tx("Test steps")}>
                {record.steps.map((item) => (
                    <li key={item.number} className="vq-manual-step">
                        <div className="vq-manual-step-heading">
                            <h3>{tx("Step {{number}}", { number: item.number })}</h3>
                            <div className="vq-manual-step-actions">
                                {item.outcome ? <ManualStateBadge state={item.outcome} /> : tx("Unrecorded result")}
                                {execute && inProgress && (
                                    <IconButton
                                        tone="ghost"
                                        aria-label={tx(item.outcome ? "Edit result" : "Record result")}
                                        tooltip={tx(item.outcome ? "Edit result" : "Record result")}
                                        onClick={() => setEditing(item.number)}
                                        disabled={action.busy}
                                    >
                                        <svg aria-hidden="true" width="16" height="16">
                                            <use href={`${icons}#edit`} />
                                        </svg>
                                    </IconButton>
                                )}
                            </div>
                        </div>
                        <dl className="vq-manual-step-text">
                            <dt>{tx("Step instruction")}</dt>
                            <dd>{item.instruction}</dd>
                            <dt>{tx("Step expected result")}</dt>
                            <dd>{item.expected}</dd>
                            {item.observation && (
                                <>
                                    <dt>{tx("Observation")}</dt>
                                    <dd>{item.observation}</dd>
                                </>
                            )}
                        </dl>
                    </li>
                ))}
            </ol>
            {execute && inProgress && (
                <DialogActions>
                    <ConfirmDialog
                        title="Complete this manual test?"
                        trigger="Complete test"
                        confirmLabel={tx("Complete test")}
                        disabled={!ready || action.busy}
                        confirmAfterClose
                        onConfirm={(trigger) =>
                            void save(
                                () => api.complete(record.id, { revision: record.revision }, signal),
                                "Manual test completed.",
                                trigger,
                            )
                        }
                    >
                        {tx("The saved step results determine the final result. Completed tests are read-only.")}
                    </ConfirmDialog>
                </DialogActions>
            )}
            {(assign || defectPath) && (
                <DialogActions>
                    {defectPath && (
                        <Link className="vq-btn vq-btn-secondary" to={defectPath}>
                            {tx("Report defect")}
                        </Link>
                    )}
                    {assign && (
                        <Button ref={retestTrigger} onClick={assign}>
                            {tx("Assign retest")}
                        </Button>
                    )}
                </DialogActions>
            )}
            {execute && inProgress && step && (
                <ManualStepDialog
                    key={step.number}
                    step={step}
                    busy={action.busy}
                    close={() => setEditing(undefined)}
                    save={(outcome, observation, trigger) =>
                        void save(
                            () =>
                                api.saveStep(
                                    record.id,
                                    step.number,
                                    { revision: record.revision, outcome, observation },
                                    signal,
                                ),
                            "Step result saved.",
                            trigger,
                            () => setEditing(undefined),
                        )
                    }
                />
            )}
        </div>
    );
}

function ManualStepDialog({
    step,
    busy,
    close,
    save,
}: {
    step: ManualStep;
    busy: boolean;
    close: () => void;
    save: (outcome: ManualOutcome, observation: string, trigger: HTMLElement) => void;
}) {
    const id = useId();
    const [outcome, setOutcome] = useState<ManualOutcome | "">(step.outcome ?? "");
    const [invalid, setInvalid] = useState(false);
    const needsObservation = outcome === "FAILED" || outcome === "BLOCKED";
    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const form = event.currentTarget;
        const observation = String(new FormData(form).get("observation") ?? "").trim();
        if (!outcome) return;
        if (needsObservation && !observation) {
            form.querySelector<HTMLTextAreaElement>('textarea[name="observation"]')?.focus();
            setInvalid(true);
            return;
        }
        const trigger = event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
        save(outcome, observation, trigger instanceof HTMLElement ? trigger : form);
    }

    return (
        <FormDialog
            open
            onOpenChange={(open) => !open && close()}
            title={tx("Step {{number}}", { number: step.number })}
            description={tx("Record the result of this step and what you observed.")}
            busy={busy}
        >
            <form className="vq-manual-form" onSubmit={submit}>
                <Field
                    htmlFor={`${id}-outcome`}
                    label={tx("Step result")}
                    hint={tx("Choose the observed result.")}
                    required
                >
                    <Select
                        id={`${id}-outcome`}
                        value={outcome}
                        appearance="default-dropdown"
                        escapeClosesSelectOnly
                        onValueChange={(value) => {
                            setInvalid(false);
                            setOutcome(value as ManualOutcome);
                        }}
                        required
                    >
                        {manualOutcomes.map((value) => (
                            <SelectItem key={value} value={value}>
                                {tx(manualStates[value][0])}
                            </SelectItem>
                        ))}
                    </Select>
                </Field>
                <Field
                    htmlFor={`${id}-observation`}
                    label={tx("Observation")}
                    hint={tx(
                        needsObservation
                            ? "Explain why the step failed or was blocked."
                            : "Record what happened during this step.",
                    )}
                    required={needsObservation}
                    invalid={invalid}
                >
                    <Textarea
                        id={`${id}-observation`}
                        name="observation"
                        defaultValue={step.observation ?? ""}
                        rows={4}
                        maxLength={8000}
                        onFocus={() => setInvalid(false)}
                        onChange={() => setInvalid(false)}
                        required={needsObservation}
                    />
                </Field>
                <DialogActions>
                    <Button tone="secondary" onClick={close} disabled={busy}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit" disabled={busy}>
                        {tx("Save result")}
                    </Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}
