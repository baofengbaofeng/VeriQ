import { useId, useState } from "react";
import { DialogActions } from "@veriq/ui";
import { Button, Field } from "../../components";
import { FilterDateRange, FilterMultiSelect } from "../../components/CollectionFilterFields";
import type { CollectionPeriod } from "../../components/collection-periods";
import { FormDialog } from "../../components/FormDialog";
import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
import {
    getSystemAuditOptions,
    getWorkspaceAuditOptions,
    type GetWorkspaceAuditOutcome,
    GetSystemAuditSource,
    GetWorkspaceAuditSource,
} from "../../generated/control-client";
import { tx } from "../../i18n/locale";
import type { PageQuery } from "../../lib/page-query";

const sourceLabels: Record<GetSystemAuditSource, string> = {
    domain: "Business operation",
    ui: "Browser interface",
    desktop: "Desktop local",
};
export const auditSources = Object.values(GetSystemAuditSource).map((code) => [code, sourceLabels[code]] as const);

export function isWorkspaceSource(source: GetSystemAuditSource): source is GetWorkspaceAuditSource {
    return Object.hasOwn(GetWorkspaceAuditSource, source);
}

export const auditOutcomes = [
    ["success", "Succeeded"],
    ["failure", "Failed"],
    ["denied", "Denied"],
    ["aborted", "Aborted"],
    ["pending", "Delivery pending"],
    ["unknown", "Delivery unconfirmed"],
] as const;

type OptionField = "workspace" | "actor";
export type AuditFilters = {
    workspaceId: string;
    actorIds: string[];
    startDate: string;
    endDate: string;
    sources: GetSystemAuditSource[];
    outcomes: GetWorkspaceAuditOutcome[];
    preset?: { period: CollectionPeriod; observedAt: string };
};
export const emptyAuditFilters: AuditFilters = {
    workspaceId: "",
    actorIds: [],
    startDate: "",
    endDate: "",
    sources: [],
    outcomes: [],
};

export function AuditFilterDialog({
    identity,
    workspaceId,
    workspaceName,
    value,
    signal,
    onApply,
    onClose,
    onClearDates,
}: {
    identity: string;
    workspaceId?: string;
    workspaceName?: string;
    value: AuditFilters;
    signal?: AbortSignal;
    onApply: (value: AuditFilters) => void;
    onClose: () => void;
    onClearDates: () => void;
}) {
    const [draft, setDraft] = useState(value);
    const [invalidDates, setInvalidDates] = useState(false);
    const id = useId();
    function options(field: OptionField) {
        const selectedWorkspace = field === "actor" ? draft.workspaceId || undefined : undefined;
        function read(page: PageQuery, signal: AbortSignal) {
            return workspaceId
                ? getWorkspaceAuditOptions(workspaceId, { ...page, field }, { signal })
                : getSystemAuditOptions({ ...page, field, workspaceId: selectedWorkspace }, { signal });
        }
        return {
            queryKey: ["audit-options", identity, workspaceId, selectedWorkspace, field],
            read,
            readSelected: async (identifier: string, signal: AbortSignal) =>
                (await read({ q: identifier, size: 1 }, signal)).items.find((row) => row.id === identifier),
            signal,
            rowId: (row: { id: string }) => row.id,
            rowLabel: (row: { id: string; name: string | null }) => row.name || row.id,
            emptyOption: { label: tx("All"), when: "unfiltered" as const },
            loadingLabel: tx("Loading VeriQ…"),
            emptyLabel: tx("No matching audit options"),
        };
    }
    const workspaceOptions = options("workspace");
    const availableSources = workspaceId || draft.workspaceId ? GetWorkspaceAuditSource : GetSystemAuditSource;
    function changeDate(field: "startDate" | "endDate", date: string) {
        setDraft((current) => ({ ...current, [field]: date, preset: undefined }));
        setInvalidDates(false);
    }

    return (
        <FormDialog
            open
            onOpenChange={(open) => !open && onClose()}
            title={tx("Filter audit records")}
            description={tx("Choose which audit records to include in the chart and table.")}
            size="large"
        >
            <form
                className="vq-collection-filter-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (!draft.preset && draft.startDate && draft.endDate && draft.startDate >= draft.endDate) {
                        setInvalidDates(true);
                        return;
                    }
                    onApply(draft);
                }}
            >
                <div className="vq-collection-filter-row">
                    <Field label={tx("Audit workspace")} htmlFor={`${id}-workspace`}>
                        <PagedSearchCombobox
                            {...workspaceOptions}
                            id={`${id}-workspace`}
                            value={workspaceId ?? draft.workspaceId}
                            disabled={Boolean(workspaceId)}
                            enabled={!workspaceId}
                            readSelected={workspaceName ? undefined : workspaceOptions.readSelected}
                            fallbackLabel={workspaceName || workspaceId || draft.workspaceId || tx("All")}
                            placeholder={tx("Search Workspaces")}
                            toggleLabel={tx("Select Workspace")}
                            onChange={(workspaceId) =>
                                setDraft((current) =>
                                    current.workspaceId === workspaceId
                                        ? current
                                        : {
                                              ...current,
                                              workspaceId,
                                              actorIds: [],
                                              sources: workspaceId
                                                  ? current.sources.filter(isWorkspaceSource)
                                                  : current.sources,
                                          },
                                )
                            }
                        />
                    </Field>
                    <Field label={tx("Audit actor")} htmlFor={`${id}-actor`}>
                        <PagedSearchCombobox
                            {...options("actor")}
                            key={draft.workspaceId}
                            id={`${id}-actor`}
                            value=""
                            fallbackLabel={draft.actorIds.length ? "" : tx("All")}
                            placeholder={tx("Search audit actors")}
                            toggleLabel={tx("Select audit actor")}
                            emptyOption={undefined}
                            isOptionDisabled={(row) => draft.actorIds.length >= 100 && !draft.actorIds.includes(row.id)}
                            onChange={(actorId) =>
                                setDraft((current) => ({
                                    ...current,
                                    actorIds: [...current.actorIds, actorId],
                                }))
                            }
                            multiple={{
                                label: tx("Audit actor"),
                                selected: draft.actorIds.map((id) => ({
                                    id,
                                    label: id,
                                    removeLabel: tx("Remove {{name}}", { name: id }),
                                })),
                                onRemove: (actorId) =>
                                    setDraft((current) => ({
                                        ...current,
                                        actorIds: current.actorIds.filter((id) => id !== actorId),
                                    })),
                            }}
                        />
                    </Field>
                </div>
                <FilterDateRange
                    label={tx("Audit date range")}
                    startDate={draft.startDate}
                    endDate={draft.endDate}
                    onStartChange={(date) => changeDate("startDate", date)}
                    onEndChange={(date) => changeDate("endDate", date)}
                    invalid={invalidDates}
                    onFocus={() => setInvalidDates(false)}
                />
                <span className="vq-audit-date-feedback" role={invalidDates ? "alert" : undefined}>
                    {invalidDates && tx("Start date must be before the end date")}
                </span>
                <div className="vq-collection-filter-row">
                    <Field label={tx("Source")} htmlFor={`${id}-source`}>
                        <FilterMultiSelect
                            id={`${id}-source`}
                            label={tx("Source")}
                            value={draft.sources}
                            choices={Object.values(availableSources).map((code) => [code, tx(sourceLabels[code])])}
                            onChange={(sources) => setDraft((current) => ({ ...current, sources }))}
                        />
                    </Field>
                    <Field label={tx("Outcome")} htmlFor={`${id}-outcome`}>
                        <FilterMultiSelect
                            id={`${id}-outcome`}
                            label={tx("Outcome")}
                            value={draft.outcomes}
                            choices={auditOutcomes.map(([code, label]) => [code, tx(label)])}
                            onChange={(outcomes) => setDraft((current) => ({ ...current, outcomes }))}
                        />
                    </Field>
                </div>
                <DialogActions>
                    {(draft.startDate || draft.endDate) && (
                        <Button
                            tone="ghost"
                            onClick={() => {
                                setDraft((current) => ({ ...current, startDate: "", endDate: "", preset: undefined }));
                                setInvalidDates(false);
                                onClearDates();
                            }}
                        >
                            {tx("Clear dates")}
                        </Button>
                    )}
                    <Button tone="secondary" onClick={onClose}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit">{tx("Apply filters")}</Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}
