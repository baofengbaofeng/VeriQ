import { DialogActions } from "@veriq/ui";
import { useId, useState } from "react";
import { Button, Field } from "../../../components";
import { FilterDateRange, FilterMultiSelect } from "../../../components/CollectionFilterFields";
import { FormDialog } from "../../../components/FormDialog";
import { PagedSearchCombobox } from "../../../components/PagedSearchCombobox";
import { tx } from "../../../i18n/locale";
import { workspaceApi, type Member } from "../../workspaces/adapters";
import { manualStates, type ManualFilters, type ManualState } from "./manual-api";

export const emptyManualFilters: ManualFilters = { assignees: [], states: [], from: "", to: "" };
const maxAssignees = 100;

function assigneeLabel(member: Member) {
    return member.displayName || member.email;
}

export function ManualFilterDialog({
    workspaceId,
    signal,
    value,
    close,
    apply,
}: {
    workspaceId: string;
    signal: AbortSignal;
    value: ManualFilters;
    close: () => void;
    apply: (value: ManualFilters) => void;
}) {
    const id = useId();
    const [draft, setDraft] = useState(value);
    const [invalid, setInvalid] = useState(false);
    const assigneeField = tx("Manual test assignee");
    return (
        <FormDialog
            open
            onOpenChange={(open) => !open && close()}
            title={tx("Filter manual tests")}
            description={tx("Filter manual tests by assignee, status or date.")}
            size="large"
        >
            <form
                className="vq-collection-filter-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (draft.from && draft.to && draft.from > draft.to) {
                        setInvalid(true);
                        return;
                    }
                    apply(draft);
                }}
            >
                <Field htmlFor={`${id}-assignee`} label={assigneeField}>
                    <PagedSearchCombobox
                        id={`${id}-assignee`}
                        value=""
                        fallbackLabel={draft.assignees.length ? "" : tx("All")}
                        placeholder={tx("Search workspace members")}
                        toggleLabel={assigneeField}
                        loadingLabel={tx("Loading VeriQ…")}
                        emptyLabel={tx("No matching workspace members")}
                        queryKey={["workspace", workspaceId, "manual-test-filter-assignees"]}
                        read={(page, request) => workspaceApi.members(workspaceId, page, request)}
                        readSelected={async (userId, request) =>
                            (await workspaceApi.members(workspaceId, { userId, size: 1 }, request)).items[0]
                        }
                        rowId={(row) => row.userId}
                        rowLabel={assigneeLabel}
                        isOptionDisabled={(row) =>
                            draft.assignees.length >= maxAssignees &&
                            !draft.assignees.some(({ id }) => id === row.userId)
                        }
                        onChange={(id, row) => {
                            if (!row) return;
                            setDraft((current) => {
                                if (
                                    current.assignees.length >= maxAssignees ||
                                    current.assignees.some((item) => item.id === id)
                                ) {
                                    return current;
                                }
                                return {
                                    ...current,
                                    assignees: [...current.assignees, { id, label: assigneeLabel(row) }],
                                };
                            });
                        }}
                        multiple={{
                            label: assigneeField,
                            selected: draft.assignees.map((assignee) => ({
                                ...assignee,
                                removeLabel: tx("Remove {{name}}", { name: assignee.label }),
                            })),
                            onRemove: (id) =>
                                setDraft((current) => ({
                                    ...current,
                                    assignees: current.assignees.filter((item) => item.id !== id),
                                })),
                        }}
                        signal={signal}
                        portal
                    />
                </Field>
                <Field htmlFor={`${id}-state`} label={tx("Status")}>
                    <FilterMultiSelect
                        id={`${id}-state`}
                        label={tx("Status")}
                        value={draft.states}
                        choices={(Object.keys(manualStates) as ManualState[]).map((state) => [
                            state,
                            tx(manualStates[state][0]),
                        ])}
                        onChange={(states) => setDraft((current) => ({ ...current, states }))}
                    />
                </Field>
                <FilterDateRange
                    label={tx("Manual test date range (UTC)")}
                    startDate={draft.from}
                    endDate={draft.to}
                    invalid={invalid}
                    onStartChange={(from) => {
                        setInvalid(false);
                        setDraft((current) => ({ ...current, from }));
                    }}
                    onEndChange={(to) => {
                        setInvalid(false);
                        setDraft((current) => ({ ...current, to }));
                    }}
                />
                <DialogActions>
                    <Button tone="secondary" onClick={close}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit">{tx("Apply filters")}</Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}
