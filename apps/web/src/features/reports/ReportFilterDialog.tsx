import { parseAbsolute, parseDateTime, toCalendarDateTime, toZoned } from "@internationalized/date";
import { DialogActions } from "@veriq/ui";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Field, Input, Select, SelectItem } from "../../components";
import { FilterMultiSelect } from "../../components/CollectionFilterFields";
import { FormDialog } from "../../components/FormDialog";
import { useDisplayTimeZone } from "../../i18n/display-time-zone";
import { tx } from "../../i18n/locale";
import type { RunReport } from "./adapters";
import { reportI18n } from "./i18n";

type Run = RunReport["run"];
export type ReportFilters = {
    archived?: boolean;
    sources: Run["source"][];
    states: Run["state"][];
    outcomes: (NonNullable<Run["outcome"]> | "PENDING")[];
    from: string;
    to: string;
};

const sources: ReportFilters["sources"] = ["MANAGED_CLOUD", "CONNECTED_LOCAL", "OFFLINE_IMPORT"];
const states: ReportFilters["states"] = ["QUEUED", "RUNNING", "CANCEL_REQUESTED", "FINISHED"];
const outcomes: ReportFilters["outcomes"] = [
    "PENDING",
    "PASSED",
    "FAILED",
    "ERROR",
    "UNSTABLE",
    "CANCELLED",
    "INCOMPLETE",
    "SKIPPED",
];
export const emptyReportFilters: ReportFilters = { sources: [], states: [], outcomes: [], from: "", to: "" };

export function reportFilterQuery({ sources, states, outcomes, from, to, archived }: ReportFilters) {
    return {
        ...(archived !== undefined && { archived }),
        ...(sources.length && { sources: sources.join(",") }),
        ...(states.length && { states: states.join(",") }),
        ...(outcomes.length && { outcomes: outcomes.join(",") }),
        ...(from && { from }),
        ...(to && { to }),
    };
}

function localTime(instant: string, timeZone: string) {
    return instant ? toCalendarDateTime(parseAbsolute(instant, timeZone)).toString() : "";
}

function reportInstant(input: string, timeZone: string, applied: string) {
    if (!input) return "";
    try {
        const wall = parseDateTime(input);
        // An unchanged bound may be the second occurrence of a repeated hour after switching display zones.
        if (applied && wall.compare(toCalendarDateTime(parseAbsolute(applied, timeZone))) === 0) return applied;
        const zoned = toZoned(wall, timeZone);
        // A spring-forward gap has no matching instant. Keep the draft editable instead of shifting the bound.
        if (wall.compare(toCalendarDateTime(zoned)) !== 0) return null;
        const instant = zoned.toDate();
        return instant.getUTCFullYear() >= 1 && instant.getUTCFullYear() <= 9999 ? instant.toISOString() : null;
    } catch {
        return null;
    }
}

export function ReportFilterDialog({
    includeArchive,
    value,
    onApply,
    onClose,
}: {
    includeArchive: boolean;
    value: ReportFilters;
    onApply: (filters: ReportFilters) => void;
    onClose: () => void;
}) {
    const { t } = useTranslation("reports", { i18n: reportI18n });
    const timeZone = useDisplayTimeZone();
    const id = useId();
    const [draft, setDraft] = useState(() => ({
        ...value,
        from: localTime(value.from, timeZone),
        to: localTime(value.to, timeZone),
    }));
    const [invalid, setInvalid] = useState({ from: false, to: false });
    function set<Key extends keyof ReportFilters>(key: Key, value: ReportFilters[Key]) {
        setDraft((current) => ({ ...current, [key]: value }));
    }

    return (
        <FormDialog
            open
            onOpenChange={(open) => !open && onClose()}
            title={t("filterReports")}
            description={tx("Choose the sources, outcomes and dates to include in the report list.")}
            size="large"
        >
            <form
                className="vq-collection-filter-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    const from = reportInstant(draft.from, timeZone, value.from);
                    const to = reportInstant(draft.to, timeZone, value.to);
                    const reversed = Boolean(from && to && from >= to);
                    if (from === null || to === null || reversed) {
                        setInvalid({ from: from === null || reversed, to: to === null || reversed });
                        return;
                    }
                    onApply({ ...draft, from, to });
                }}
            >
                {includeArchive && (
                    <Field label={t("archiveStatus")} htmlFor={`${id}-archive`}>
                        <Select
                            id={`${id}-archive`}
                            value={String(draft.archived ?? "all")}
                            onValueChange={(value) => set("archived", value === "all" ? undefined : value === "true")}
                        >
                            <SelectItem value="all">{t("allRuns")}</SelectItem>
                            <SelectItem value="true">{t("archivedRuns")}</SelectItem>
                            <SelectItem value="false">{t("unarchivedRuns")}</SelectItem>
                        </Select>
                    </Field>
                )}
                <Field label={t("runSource")} htmlFor={`${id}-sources`}>
                    <FilterMultiSelect
                        id={`${id}-sources`}
                        label={t("runSource")}
                        value={draft.sources}
                        choices={sources.map((source) => [source, tx(`Run source: ${source}`)])}
                        onChange={(values) => set("sources", values)}
                    />
                </Field>
                <div className="vq-collection-filter-row">
                    <Field label={tx("Status")} htmlFor={`${id}-states`}>
                        <FilterMultiSelect
                            id={`${id}-states`}
                            label={tx("Status")}
                            value={draft.states}
                            choices={states.map((state) => [state, tx(`Run state: ${state}`)])}
                            onChange={(values) => set("states", values)}
                        />
                    </Field>
                    <Field label={t("runOutcome")} htmlFor={`${id}-outcomes`}>
                        <FilterMultiSelect
                            id={`${id}-outcomes`}
                            label={t("runOutcome")}
                            value={draft.outcomes}
                            choices={outcomes.map((outcome) => [
                                outcome,
                                outcome === "PENDING" ? tx("Pending") : tx(`Run outcome: ${outcome}`),
                            ])}
                            onChange={(values) => set("outcomes", values)}
                        />
                    </Field>
                </div>
                <fieldset className="vq-audit-dates">
                    <legend>{`${tx("Created")} (${timeZone})`}</legend>
                    <div className="vq-collection-filter-row">
                        {(["from", "to"] as const).map((field) => (
                            <Field
                                key={field}
                                label={t(field === "from" ? "startTime" : "endTime")}
                                htmlFor={`${id}-${field}`}
                                invalid={invalid[field]}
                            >
                                <Input
                                    id={`${id}-${field}`}
                                    type="datetime-local"
                                    value={draft[field]}
                                    onFocus={() => setInvalid({ from: false, to: false })}
                                    onInvalid={() => setInvalid((current) => ({ ...current, [field]: true }))}
                                    onChange={(event) => {
                                        set(field, event.currentTarget.value);
                                        setInvalid({ from: false, to: false });
                                    }}
                                />
                            </Field>
                        ))}
                    </div>
                </fieldset>
                <DialogActions>
                    <Button tone="secondary" onClick={onClose}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit">{tx("Apply filters")}</Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}
