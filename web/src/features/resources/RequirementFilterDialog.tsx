import { DialogActions } from "@veriq/ui";
import { useId, useState } from "react";
import { Button, Field } from "../../components";
import { FilterMultiSelect } from "../../components/CollectionFilterFields";
import { FormDialog } from "../../components/FormDialog";
import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
import { tx } from "../../i18n/locale";
import { workspaceApi } from "../workspaces/adapters";

export const parseLabels = { PENDING: "Pending parsing", PARSED: "Parsed", FAILED: "Parsing failed" } as const;
type ParseStatus = keyof typeof parseLabels;
type RequirementFilters = { statuses: ParseStatus[]; submitters: { id: string; label: string }[] };
export const emptyRequirementFilters: RequirementFilters = { statuses: [], submitters: [] };
const maxSubmitters = 100;

export function RequirementFilterDialog({
    workspaceId,
    signal,
    value,
    close,
    apply,
}: {
    workspaceId: string;
    signal?: AbortSignal;
    value: RequirementFilters;
    close: () => void;
    apply: (filters: RequirementFilters) => void;
}) {
    const id = useId();
    const [statuses, setStatuses] = useState(value.statuses);
    const [submitters, setSubmitters] = useState(value.submitters);
    const statusLabel = tx("Parsing status");
    const submitterLabel = tx("Requirement submitter");
    return (
        <FormDialog
            open
            onOpenChange={(open) => !open && close()}
            title={tx("Filter requirements")}
            description={tx("Select one or more parsing statuses or submitters to narrow the list.")}
            size="large"
        >
            <form
                className="vq-collection-filter-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    apply({ statuses, submitters });
                }}
            >
                <Field htmlFor={`${id}-status`} label={statusLabel}>
                    <FilterMultiSelect
                        id={`${id}-status`}
                        label={statusLabel}
                        value={statuses}
                        choices={(Object.keys(parseLabels) as ParseStatus[]).map((status) => [
                            status,
                            tx(parseLabels[status]),
                        ])}
                        onChange={setStatuses}
                        portal
                    />
                </Field>
                <Field htmlFor={`${id}-submitter`} label={submitterLabel}>
                    <PagedSearchCombobox
                        id={`${id}-submitter`}
                        value=""
                        fallbackLabel={submitters.length ? "" : tx("All")}
                        placeholder={tx("Search workspace members")}
                        toggleLabel={submitterLabel}
                        loadingLabel={tx("Loading VeriQ…")}
                        emptyLabel={tx("No matching workspace members")}
                        queryKey={["workspace", workspaceId, "requirement-filter-submitters"]}
                        read={(page, request) => workspaceApi.members(workspaceId, page, request)}
                        rowId={(member) => member.userId}
                        rowLabel={(member) => member.displayName || member.email}
                        rowColumns={(member) => [member.displayName, member.email]}
                        rowTooltip={(member) => member.userId}
                        isOptionDisabled={(member) =>
                            submitters.length >= maxSubmitters && !submitters.some(({ id }) => id === member.userId)
                        }
                        onChange={(id, member) => {
                            if (!member) return;
                            setSubmitters((current) =>
                                current.length >= maxSubmitters || current.some((item) => item.id === id)
                                    ? current
                                    : [...current, { id, label: member.displayName || member.email }],
                            );
                        }}
                        multiple={{
                            label: submitterLabel,
                            selected: submitters.map((member) => ({
                                ...member,
                                removeLabel: tx("Remove {{name}}", { name: member.label }),
                            })),
                            onRemove: (id) => setSubmitters((current) => current.filter((item) => item.id !== id)),
                        }}
                        signal={signal}
                        portal
                    />
                </Field>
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
